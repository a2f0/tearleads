//! Iterative `tearleads-core`-backed verification of `DocumentLinkSetManifest`
//! chains (`documentManifest` + `documentManifestHistory`) enforcing full
//! `DocumentAccessEventBody` shape, `blobRewraps` scope, `containerManifestHash`
//! binding, and signer write authorization on every cited container path.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_core::keying::container::access::Cited;
use tearleads_core::keying::document::access::{
    DocumentLinkSetManifestInput, ReceivedManifest, verify_document_link_set_manifest,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode, read_artifacts};

use super::super::document_sync_types::WriterKeyIdentity;
use super::super::{SyncError, artifact_from_json, artifact_undefined, hex_lower};
use super::ack_verify::req_str;
use super::author::GroupPrincipalPolicyRef;
use super::projection_replay::{
    VerificationMemo, VerifiedContainerNode, path_entry_json, verify_container_bundle_memoized,
};
use super::projection_verify::{MAX_HISTORY_CHAIN_STEPS, verify_signed_access_bundle_event};
use super::wire_types::MAX_CONTAINER_PATH_LENGTH;

/// Iteratively verifies `head_bundle` and every predecessor in `doc_history_by_hash`
/// from genesis to head via `tearleads-core`'s [`verify_document_link_set_manifest`],
/// resolving every cited container manifest from `memo` / `ctr_bundles_by_hash`.
#[allow(clippy::too_many_arguments)]
pub(super) fn verify_document_manifest_chain_with_core(
    head_bundle: &Value,
    expected_document_id: &str,
    expected_org_id: &str,
    doc_history_by_hash: &BTreeMap<String, &Value>,
    ctr_bundles_by_hash: &BTreeMap<String, &Value>,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<(), SyncError> {
    let chain = collect_document_chain_genesis_first(head_bundle, doc_history_by_hash)?;
    let mut prev_manifest: Option<Value> = None;

    for bundle in chain {
        let (raw_event, raw_body, raw_manifest, claimed_hash, claimed_state, event_hash) =
            verify_signed_access_bundle_event(bundle, "document", signer_public_keys)?;
        let signer_user_id = req_str(raw_event, "signerUserId", "document event")?;
        let target_mh = req_str(raw_body, "containerManifestHash", "document event body")?;
        let dep_hashes = read_dependency_hashes(raw_event)?;

        ensure_cited_containers_verified(
            &dep_hashes,
            target_mh,
            ctr_bundles_by_hash,
            signer_public_keys,
            group_policies,
            memo,
        )?;
        let (dep_paths, target_path) = resolve_event_container_paths(
            &dep_hashes,
            target_mh,
            signer_user_id,
            group_policies,
            memo,
        )?;

        let derived_state = invoke_core_document_verifier(
            raw_body,
            &json!({
                "event": { "eventHash": event_hash, "event": raw_event },
                "previousManifest": prev_manifest.clone().unwrap_or(Value::Null),
                "targetContainerPath": target_path,
                "historical": true,
                "principalPolicies": Value::Null,
            }),
            prev_manifest
                .as_ref()
                .map(|_| build_authorizing_paths_evidence(&dep_paths)),
            claimed_hash,
            raw_manifest,
            expected_document_id,
            expected_org_id,
        )?;
        if derived_state != *claimed_state {
            return Err(SyncError::Crypto(
                "served document bundle state disagrees with tearleads-core derived state"
                    .to_owned(),
            ));
        }
        prev_manifest = Some(json!({
            "manifestHash": claimed_hash,
            "state": derived_state,
        }));
    }
    Ok(())
}

fn collect_document_chain_genesis_first<'a>(
    head_bundle: &'a Value,
    doc_history_by_hash: &BTreeMap<String, &'a Value>,
) -> Result<Vec<&'a Value>, SyncError> {
    let mut chain = Vec::new();
    let mut seen = BTreeSet::new();
    let mut current = head_bundle;
    loop {
        let mh = req_str(current, "manifestHash", "document bundle")?;
        if !seen.insert(mh.to_owned()) || chain.len() >= MAX_HISTORY_CHAIN_STEPS {
            return Err(SyncError::Crypto(
                "document manifest history chain cycle or depth limit exceeded".to_owned(),
            ));
        }
        chain.push(current);
        let prev_hash = current
            .get("event")
            .and_then(|e| e.get("event"))
            .and_then(|e| e.get("previousManifestHash"))
            .and_then(Value::as_str);
        match prev_hash {
            None => break,
            Some(prev_mh) => {
                current = doc_history_by_hash.get(prev_mh).copied().ok_or_else(|| {
                    SyncError::Crypto(format!(
                        "document manifest history missing predecessor {prev_mh}"
                    ))
                })?;
            }
        }
    }
    chain.reverse();
    Ok(chain)
}

fn read_dependency_hashes(raw_event: &Value) -> Result<Vec<String>, SyncError> {
    let arr = raw_event
        .get("dependencyManifestHashes")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol("document event missing dependencyManifestHashes".to_owned())
        })?;
    let mut out = Vec::with_capacity(arr.len());
    for v in arr {
        let h = v.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::Protocol("document dependencyManifestHashes entry must be string".to_owned())
        })?;
        out.push(h.to_owned());
    }
    Ok(out)
}

fn ensure_cited_containers_verified(
    dep_hashes: &[String],
    target_mh: &str,
    ctr_bundles_by_hash: &BTreeMap<String, &Value>,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<(), SyncError> {
    for hash in dep_hashes
        .iter()
        .map(String::as_str)
        .chain(std::iter::once(target_mh))
    {
        if memo.contains_key(hash) {
            continue;
        }
        if !ctr_bundles_by_hash.contains_key(hash) {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!("document event cites unavailable container manifest {hash}"),
            )));
        }
        let _ = verify_container_bundle_memoized(
            hash,
            ctr_bundles_by_hash,
            signer_public_keys,
            group_policies,
            memo,
        )?;
    }
    Ok(())
}

fn resolve_event_container_paths(
    dep_hashes: &[String],
    target_mh: &str,
    signer_user_id: &str,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
    memo: &VerificationMemo,
) -> Result<(Vec<Vec<Value>>, Vec<Value>), SyncError> {
    let mut cited: BTreeMap<&str, &VerifiedContainerNode> = BTreeMap::new();
    for hash in dep_hashes {
        let node = memo.get(hash.as_str()).ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!("document event cites unavailable container manifest {hash}"),
            ))
        })?;
        if cited.insert(node.container_id.as_str(), node).is_some() {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::DuplicateEntry,
                "document event cites two heads of one container",
            )));
        }
    }

    let mut dep_paths = Vec::with_capacity(cited.len());
    let mut target_path: Option<Vec<Value>> = None;
    for &leaf in cited.values() {
        let mut reversed = Vec::new();
        let mut seen = BTreeSet::new();
        let mut cursor = Some(leaf.container_id.as_str());
        while let Some(cid) = cursor {
            if !seen.insert(cid) || reversed.len() >= MAX_CONTAINER_PATH_LENGTH {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::ObjectMismatch,
                    "document event cited container path is cyclic or too deep",
                )));
            }
            let node = cited.get(cid).copied().ok_or_else(|| {
                SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::MissingDependency,
                    format!("document event does not cite ancestor {cid}"),
                ))
            })?;
            if node.organization_id != leaf.organization_id {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::ObjectMismatch,
                    "document event cited container path crosses organizations",
                )));
            }
            reversed.push(path_entry_json(node, signer_user_id, group_policies));
            cursor = node.parent_id.as_deref();
        }
        reversed.reverse();
        if leaf.manifest_hash == target_mh {
            target_path = Some(reversed.clone());
        }
        dep_paths.push(reversed);
    }

    let target = target_path.ok_or_else(|| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            "document event target containerManifestHash missing from dependency paths",
        ))
    })?;
    Ok((dep_paths, target))
}

fn build_authorizing_paths_evidence(dep_paths: &[Vec<Value>]) -> Value {
    let mut containers: Vec<Value> = Vec::new();
    let mut index_by_hash: BTreeMap<String, usize> = BTreeMap::new();
    let mut chains: Vec<Value> = Vec::new();
    let mut pairs: Vec<Value> = Vec::new();
    for (chain_idx, path) in dep_paths.iter().enumerate() {
        let mut chain_indices = Vec::with_capacity(path.len());
        for entry in path {
            let mh = entry
                .get("manifestHash")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let pos = if let Some(&idx) = index_by_hash.get(mh) {
                idx
            } else {
                let idx = containers.len();
                containers.push(entry.clone());
                let _ = index_by_hash.insert(mh.to_owned(), idx);
                idx
            };
            chain_indices.push(json!(pos));
        }
        chains.push(Value::Array(chain_indices));
        pairs.push(json!(chain_idx));
        pairs.push(json!(path.len()));
    }
    json!({
        "containers": containers,
        "chains": chains,
        "authorizingContainerPaths": pairs,
        "principalPolicies": Value::Null,
    })
}

fn invoke_core_document_verifier(
    raw_body: &Value,
    evidence_json: &Value,
    paths_json: Option<Value>,
    expected_hash: &str,
    raw_manifest: &Value,
    expected_document_id: &str,
    expected_org_id: &str,
) -> Result<Value, SyncError> {
    let body_art = artifact_from_json(raw_body)?;
    let evi_art = artifact_from_json(evidence_json)?;
    let paths_art = match paths_json {
        Some(p) => artifact_from_json(&p)?,
        None => artifact_undefined(),
    };
    let path_hashes_art = artifact_undefined();
    let manifest_art = artifact_from_json(raw_manifest)?;

    let (state_str, doc_id, org_id, verified_hash) = read_artifacts(
        [
            (Some(&body_art), "body"),
            (Some(&evi_art), "evidence"),
            (Some(&paths_art), "paths"),
            (Some(&path_hashes_art), "pathHashes"),
            (Some(&manifest_art), "manifest"),
        ],
        |[body, evidence, paths, path_hashes, manifest]| {
            let verified = verify_document_link_set_manifest(&DocumentLinkSetManifestInput {
                body,
                evidence,
                paths,
                path_hashes,
                expected_manifest_hash: Cited::Text(expected_hash),
                manifest: ReceivedManifest::Whole(manifest),
                checkpoint: None,
            })?;
            let st = &verified.derived.state;
            let state_str = st.draft().guard("state")?.to_canonical_string();
            Ok((
                state_str,
                st.document_id.as_str().to_owned(),
                st.organization_id.as_str().to_owned(),
                hex_lower(&verified.manifest_hash),
            ))
        },
    )??;
    if doc_id != expected_document_id || org_id != expected_org_id || verified_hash != expected_hash
    {
        return Err(SyncError::Crypto(
            "verified document manifest identity or hash mismatch".to_owned(),
        ));
    }
    serde_json::from_str(&state_str)
        .map_err(|err| SyncError::Protocol(format!("failed to parse verified doc state: {err}")))
}
