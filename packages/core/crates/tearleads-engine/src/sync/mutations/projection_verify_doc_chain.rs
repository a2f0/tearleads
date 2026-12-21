//! Iterative `tearleads-core`-backed verification of `DocumentLinkSetManifest`
//! chains (`documentManifest` + `documentManifestHistory`) enforcing full
//! `DocumentAccessEventBody` shape, `blobRewraps` scope, `containerManifestHash`
//! binding, lineage-floor monotonicity, and signer write authorization on every
//! cited container path.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_core::keying::container::access::Cited;
use tearleads_core::keying::document::access::{
    DocumentLinkSetManifestInput, ReceivedManifest, verify_document_link_set_manifest,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode, read_artifacts};

use super::super::cited_paths::{
    CitedPathFloors, build_authorizing_paths_evidence, collect_container_event_dependencies,
    collect_document_chain_since, reconstruct_cited_container_paths, record_document_chain_floors,
    select_target_container_path,
};
use super::super::{SyncError, artifact_from_json, artifact_undefined, hex_lower};
use super::ack_verify::req_str;
use super::author::{
    GroupPrincipalPolicyRef, build_referenced_principal_policies_json,
    derive_document_link_set_manifest_from_state,
};
use super::projection_replay::{
    VerificationMemo, path_entry_json, verify_container_bundle_memoized,
};
use super::projection_verify::verify_signed_access_bundle_event;

/// Iteratively verifies `head_bundle` and every predecessor in `doc_history`
/// from genesis to head via `tearleads-core`'s [`verify_document_link_set_manifest`],
/// resolving every cited container manifest from `memo` / `ctr_bundles_by_hash`
/// and enforcing container lineage floors across the chain.
///
/// With `since`, the hash of a manifest that this device has verified before, the
/// chain starts there instead of at its genesis.
#[allow(clippy::too_many_arguments)]
pub(super) fn verify_document_manifest_chain_with_core(
    head_bundle: &Value,
    expected_document_id: &str,
    expected_org_id: &str,
    doc_history: &[Value],
    ctr_bundles_by_hash: &tearleads_core::canonical::StringMap<&Value>,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
    since: Option<&str>,
) -> Result<BTreeSet<String>, SyncError> {
    let chain = collect_document_chain_since(head_bundle, doc_history, since)?;
    let policies_json = build_referenced_principal_policies_json(group_policies);
    let container_event_deps = collect_container_event_dependencies(ctr_bundles_by_hash);
    let mut floor_by_container_id: BTreeMap<String, Value> = BTreeMap::new();
    let mut verified_hashes = BTreeSet::new();
    let mut prev_manifest: Option<Value> = None;

    for bundle in chain {
        let (raw_event, raw_body, raw_manifest, claimed_hash, claimed_state, event_hash) =
            verify_signed_access_bundle_event(bundle, "document", signer_public_keys)?;
        let target_mh = req_str(raw_body, "containerManifestHash", "document event body")?;
        let dep_hashes = read_dependency_hashes(raw_event)?;

        ensure_cited_containers_verified(
            "document event",
            dep_hashes.iter().map(String::as_str).chain([target_mh]),
            ctr_bundles_by_hash,
            signer_public_keys,
            group_policies,
            memo,
        )?;
        let (dep_paths, target_path) = resolve_event_container_paths(
            &dep_hashes,
            target_mh,
            memo,
            &floor_by_container_id,
            &container_event_deps,
        )?;

        let derived_state = if since == Some(claimed_hash) {
            read_verified_state(claimed_hash, claimed_state, &event_hash)?
        } else {
            invoke_core_document_verifier(
                raw_body,
                &json!({
                    "event": { "eventHash": event_hash, "event": raw_event },
                    "previousManifest": prev_manifest.clone().unwrap_or(Value::Null),
                    "targetContainerPath": target_path,
                    "historical": true,
                    "principalPolicies": policies_json,
                }),
                prev_manifest
                    .as_ref()
                    .map(|_| build_authorizing_paths_evidence(&dep_paths, Some(&policies_json))),
                claimed_hash,
                raw_manifest,
                expected_document_id,
                expected_org_id,
            )?
        };
        if derived_state != *claimed_state {
            return Err(SyncError::Crypto(
                "served document bundle state disagrees with tearleads-core derived state"
                    .to_owned(),
            ));
        }
        record_document_chain_floors(&dep_paths, &mut floor_by_container_id);
        let _ = verified_hashes.insert(claimed_hash.to_owned());
        prev_manifest = Some(json!({
            "manifestHash": claimed_hash,
            "state": derived_state,
        }));
    }
    Ok(verified_hashes)
}

/// The state of a manifest that this device has verified before under `hash`, which
/// commits to the state and, through it, to the event.
fn read_verified_state(hash: &str, state: &Value, event_hash: &str) -> Result<Value, SyncError> {
    let derived = derive_document_link_set_manifest_from_state(state)?;
    if derived.manifest_hash != hash
        || derived.state.get("eventHash").and_then(Value::as_str) != Some(event_hash)
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "served document state is not the one that was verified",
        )));
    }
    Ok(derived.state)
}

fn read_dependency_hashes(raw_event: &Value) -> Result<Vec<String>, SyncError> {
    let arr = raw_event
        .get("dependencyManifestHashes")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("document event missing dependencyManifestHashes"))?;
    let mut out = Vec::with_capacity(arr.len());
    for v in arr {
        let h = v.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::protocol("document dependencyManifestHashes entry must be string")
        })?;
        out.push(h.to_owned());
    }
    Ok(out)
}

/// Verifies every container manifest that `citer` cites and that no path before it did.
pub(super) fn ensure_cited_containers_verified<'h>(
    citer: &str,
    cited_hashes: impl IntoIterator<Item = &'h str>,
    ctr_bundles_by_hash: &tearleads_core::canonical::StringMap<&Value>,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<(), SyncError> {
    for hash in cited_hashes {
        if memo.contains_key(hash) {
            continue;
        }
        if !ctr_bundles_by_hash.contains_key(hash) {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!("{citer} cites unavailable container manifest {hash}"),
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
    memo: &VerificationMemo,
    floor_by_container_id: &BTreeMap<String, Value>,
    container_event_deps: &tearleads_core::canonical::StringMap<Vec<String>>,
) -> Result<(Vec<Vec<Value>>, Vec<Value>), SyncError> {
    let path_entries = tearleads_core::canonical::StringMap::from_pairs(
        memo.iter()
            .map(|(mh, node)| (mh.clone(), path_entry_json(node))),
    );
    let entries_by_hash = tearleads_core::canonical::StringMap::from_pairs(
        path_entries.iter().map(|(mh, entry)| (mh.clone(), entry)),
    );
    let dep_refs: Vec<&str> = dep_hashes.iter().map(String::as_str).collect();
    let floors = CitedPathFloors {
        floor_manifest_hashes: &[],
        floor_by_container_id: Some(floor_by_container_id),
        container_event_dependencies: Some(container_event_deps),
    };
    let dep_paths = reconstruct_cited_container_paths(&dep_refs, &entries_by_hash, &floors)?;
    let target = select_target_container_path(&dep_paths, target_mh)?;
    Ok((dep_paths, target))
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
        return Err(SyncError::crypto(
            "verified document manifest identity or hash mismatch",
        ));
    }
    serde_json::from_str(&state_str)
        .map_err(|err| SyncError::Protocol(format!("failed to parse verified doc state: {err}")))
}
