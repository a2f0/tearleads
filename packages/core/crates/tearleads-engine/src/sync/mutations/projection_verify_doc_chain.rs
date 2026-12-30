//! Iterative `tearleads-core`-backed verification of `DocumentLinkSetManifest`
//! chains (`documentManifest` + `documentManifestHistory`) enforcing full
//! `DocumentAccessEventBody` shape, `blobRewraps` scope, `containerManifestHash`
//! binding, lineage-floor monotonicity, and signer write authorization on every
//! cited container path.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};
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
use super::super::step_projection_checkpoints::{linked_folder_leaf_id, linked_folder_paths};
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
use super::projection_verify_doc_key::linked_folders;
use crate::sync::crawl::cited_paths_floors::assert_container_heads_descend_from_floors;

/// Iteratively verifies `head_bundle` and every predecessor in `doc_history`
/// from genesis to head via `tearleads-core`'s [`verify_document_link_set_manifest`],
/// resolving every cited container manifest from `memo` / `ctr_bundles_by_hash`
/// and enforcing container lineage floors across the chain.
///
/// With `since`, the hash of a manifest that this device has verified before, the
/// chain starts there instead of at its genesis.
///
/// Returns the verified hashes, and for each container the newest state that the
/// chain cites.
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
) -> Result<(StringSet, BTreeMap<String, Value>), SyncError> {
    let chain = collect_document_chain_since(head_bundle, doc_history, since)?;
    let policies_json = build_referenced_principal_policies_json(group_policies);
    let container_event_deps = collect_container_event_dependencies(ctr_bundles_by_hash);
    let mut floor_by_container_id: BTreeMap<String, Value> = BTreeMap::new();
    let mut verified_hashes = StringSet::new();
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
                &crate::json_obj! {
                    "event": crate::json_obj! { "eventHash": event_hash, "event": raw_event },
                    "previousManifest": prev_manifest.clone().unwrap_or(Value::Null),
                    "targetContainerPath": target_path,
                    "historical": true,
                    "principalPolicies": &policies_json,
                },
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
            return Err(SyncError::Keying(
                tearleads_core::keying::KeyingRefusal::verification(
                    tearleads_core::keying::KeyingVerificationCode::HashMismatch,
                    "served document bundle state disagrees with tearleads-core derived state",
                ),
            ));
        }
        record_document_chain_floors(&dep_paths, &mut floor_by_container_id);
        let _ = verified_hashes.insert(claimed_hash.to_owned());
        prev_manifest = Some(crate::json_obj! {
            "manifestHash": claimed_hash,
            "state": derived_state,
        });
    }
    Ok((verified_hashes, floor_by_container_id))
}

/// Refuses a folder that the server adds to those of the verified `document`, in
/// either list. It would get no key, but its state would be recorded.
pub(super) fn assert_served_folders_are_linked(
    doc_projection: &Value,
    document: &Value,
) -> Result<(), SyncError> {
    let linked = linked_folders(document)?;
    for folder in linked_folder_paths(doc_projection) {
        if !linked_folder_leaf_id(folder).is_some_and(|id| linked.contains(&id)) {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::ObjectMismatch,
                "document projection names a container that the document is not linked to",
            )));
        }
    }
    Ok(())
}

/// Refuses `documentKekTargets` that cite a different link-set manifest hash than
/// the verified `document`.
pub(super) fn assert_document_head_matches_targets(
    doc_projection: &Value,
    document: &Value,
) -> Result<(), SyncError> {
    let verified_head_mh = req_str(document, "manifestHash", "documentManifest")?;
    if let Some(kek_targets) = doc_projection
        .get("documentKekTargets")
        .filter(|v| !v.is_null())
    {
        let cited_mh = req_str(kek_targets, "linkSetManifestHash", "documentKekTargets")?;
        if cited_mh != verified_head_mh {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                "documentKekTargets linkSetManifestHash disagrees with verified documentManifest",
            )));
        }
    }
    Ok(())
}

/// Refuses a folder that is served at an older state than one the document's own
/// history or current key bundle cites. Such a state is validly signed, and may
/// still name someone who has lost access since.
pub(super) fn assert_folders_follow_document_history(
    served_hash_by_container_id: &StringMap<String>,
    cited_by_container_id: &BTreeMap<String, Value>,
    bundle_floor_hashes: &[String],
    folders_by_hash: &StringMap<Value>,
) -> Result<(), SyncError> {
    let entries =
        StringMap::from_pairs(folders_by_hash.iter().map(|(hash, it)| (hash.clone(), it)));
    let mut served = StringMap::new();
    for (container_id, hash) in served_hash_by_container_id {
        let folder = entries.get(hash).copied().ok_or_else(|| {
            SyncError::Protocol(format!("served container {container_id} was not verified"))
        })?;
        let _ = served.insert(container_id.clone(), folder);
    }
    assert_container_heads_descend_from_floors(
        &served,
        &entries,
        &CitedPathFloors {
            floor_manifest_hashes: bundle_floor_hashes,
            floor_by_container_id: Some(cited_by_container_id),
            ..CitedPathFloors::default()
        },
    )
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
