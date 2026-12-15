//! Verified [`DocumentWriteAuthorizationEvidence`] and container-path
//! builders for [`super::executor::DefaultSyncLaneExecutor`], covering current
//! projections, historical pulled updates (`syncResponseAuthorization.ts`
//! parity), and document purge proofs.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::keying::container::grants::{ContainerPath, container_path_access};
use tearleads_core::keying::enums::ContainerAccessLevel;
use tearleads_core::keying::principal::policy::PrincipalPolicyDirectory;
use tearleads_core::keying::read_artifacts;

use super::cited_paths::{
    CitedPathFloors, collect_container_event_dependencies, collect_document_manifest_floor_hashes,
    container_path_entry_from_bundle, index_verified_projection_manifests,
    intern_container_path_entry, pack_container_paths, reconstruct_cited_container_paths,
};
use super::crypto_dek_wrap::compute_document_content_key_target_hash;
use super::document_stale_heal_support::req_field;
use super::document_sync_types::{DocumentSyncUpdateWire, DocumentWriteAuthorizationEvidence};
use super::mutations::author::{GroupPrincipalPolicyRef, build_referenced_principal_policies_json};
use super::{SyncError, artifact_from_json, artifact_undefined};

/// Builds `DocumentWriteAuthorizationEvidence` for the current verified
/// `doc_projection` head (used for attachment hydration & current-head updates).
pub(super) fn build_current_document_authorization(
    doc_projection: &Value,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Result<DocumentWriteAuthorizationEvidence, SyncError> {
    let doc_manifest = doc_projection
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentManifest"))?;
    let kek_targets = doc_projection
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentKekTargets"))?;
    let manifest_hash = req_field(doc_manifest, "manifestHash", "documentManifest")?;
    let state = doc_manifest
        .get("state")
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    let auth_paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("doc projection missing authorizingContainerPaths"))?;
    let mut containers = Vec::new();
    let mut index_by_hash: BTreeMap<String, usize> = BTreeMap::new();
    let mut chains = Vec::with_capacity(auth_paths.len());
    let mut flat_paths = Vec::with_capacity(auth_paths.len() * 2);
    for auth_path in auth_paths {
        let path_arr = auth_path
            .get("path")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| {
                SyncError::protocol("authorizingContainerPaths entry missing non-empty path")
            })?;
        let mut chain = Vec::with_capacity(path_arr.len());
        for node in path_arr {
            let idx = intern_container_path_entry(node, &mut containers, &mut index_by_hash)?;
            chain.push(idx);
        }
        let chain_idx = chains.len();
        let len = chain.len();
        chains.push(chain);
        flat_paths.push(chain_idx);
        flat_paths.push(len);
    }
    let (doc_by_hash, ctr_by_hash) = index_verified_projection_manifests(doc_projection);
    for bundle in ctr_by_hash.values() {
        let _ = intern_container_path_entry(bundle, &mut containers, &mut index_by_hash)?;
    }
    let floor_manifest_hashes = collect_document_manifest_floor_hashes(doc_manifest, &doc_by_hash)?;
    let container_event_dependencies = collect_container_event_dependencies(&ctr_by_hash);
    let principal_policies = build_optional_policies(group_policies);
    Ok(DocumentWriteAuthorizationEvidence {
        document_manifest: json!({
            "manifestHash": manifest_hash,
            "state": state,
        }),
        document_kek_targets: kek_targets.clone(),
        containers,
        chains,
        authorizing_container_paths: flat_paths,
        principal_policies,
        historical: false,
        floor_manifest_hashes,
        container_event_dependencies,
    })
}

/// Builds verified `DocumentWriteAuthorizationEvidence` anchored to a specific
/// `document_manifest_hash` (either the current head or a verified historical
/// manifest carried inside `doc_projection`), with `historical: true`
/// (`authorizationMembership: "referenced"` parity for attachment binding &
/// write-header verification, including detached grace-period recovery).
pub(super) fn build_attachment_document_authorization(
    doc_projection: &Value,
    document_manifest_hash: &str,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Result<DocumentWriteAuthorizationEvidence, SyncError> {
    let mut base = build_current_document_authorization(doc_projection, group_policies)?;
    base.historical = true;
    if base
        .document_manifest
        .get("manifestHash")
        .and_then(Value::as_str)
        == Some(document_manifest_hash)
    {
        return Ok(base);
    }
    let (doc_by_hash, _ctr_by_hash) = index_verified_projection_manifests(doc_projection);
    let doc_bundle = doc_by_hash
        .get(document_manifest_hash)
        .copied()
        .ok_or_else(|| {
            SyncError::Crypto(format!(
                "attachment binding cites unverified document manifest {document_manifest_hash}"
            ))
        })?;
    let state = doc_bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("historical document manifest missing state"))?;
    base.document_manifest = json!({
        "manifestHash": document_manifest_hash,
        "state": state,
    });
    base.floor_manifest_hashes = collect_document_manifest_floor_hashes(doc_bundle, &doc_by_hash)?;
    Ok(base)
}

/// Builds verified current and historical write authorizations for pulled updates.
///
/// # Errors
/// Returns [`SyncError`] on malformed projection or unverified manifest/target hash.
pub fn build_document_write_authorizations_for_updates(
    doc_projection: &Value,
    historical_bundles: &[Value],
    updates: &[DocumentSyncUpdateWire],
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Result<tearleads_core::canonical::StringMap<DocumentWriteAuthorizationEvidence>, SyncError> {
    let mut map = tearleads_core::canonical::StringMap::new();
    let current = build_current_document_authorization(doc_projection, group_policies)?;
    let current_manifest_hash = req_field(
        &current.document_manifest,
        "manifestHash",
        "documentManifest",
    )?;
    let current_target_hash = req_field(
        &current.document_kek_targets,
        "documentKeyTargetHash",
        "documentKekTargets",
    )?;
    let _ = map.insert(
        format!("{current_manifest_hash}\0{current_target_hash}"),
        current,
    );

    let (doc_by_hash, ctr_by_hash) = index_verified_projection_manifests(doc_projection);
    let mut bundle_by_epoch: Vec<(u32, &Value)> = Vec::new();
    if let Some(cur_b) = doc_projection.get("contentKeyBundle")
        && let Some(ep) = cur_b
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
    {
        bundle_by_epoch.push((ep, cur_b));
    }
    for b in historical_bundles {
        if let Some(ep) = b
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
        {
            if let Some(slot) = bundle_by_epoch.iter_mut().find(|(e, _)| *e == ep) {
                slot.1 = b;
            } else {
                bundle_by_epoch.push((ep, b));
            }
        }
    }

    let document_id = req_field(doc_projection, "documentId", "doc projection")?;
    let principal_policies = build_optional_policies(group_policies);
    for update in updates {
        let access_hash = req_field(&update.write_header, "accessManifestHash", "writeHeader")?;
        let target_hash = req_field(&update.write_header, "targetHash", "writeHeader")?;
        let key = format!("{access_hash}\0{target_hash}");
        if map.contains_key(&key) {
            if update.authorization_targets.is_some() {
                verify_update_target_hash(update, target_hash, doc_projection, &bundle_by_epoch)?;
            }
            continue;
        }
        let evi = build_historical_update_authorization(
            update,
            document_id,
            access_hash,
            target_hash,
            doc_projection,
            &doc_by_hash,
            &ctr_by_hash,
            &bundle_by_epoch,
            principal_policies.as_ref(),
        )?;
        let _ = map.insert(key, evi);
    }
    Ok(map)
}

#[allow(clippy::too_many_arguments)]
fn build_historical_update_authorization(
    update: &DocumentSyncUpdateWire,
    document_id: &str,
    access_hash: &str,
    target_hash: &str,
    doc_projection: &Value,
    doc_by_hash: &tearleads_core::canonical::StringMap<&Value>,
    ctr_by_hash: &tearleads_core::canonical::StringMap<&Value>,
    bundle_by_epoch: &[(u32, &Value)],
    principal_policies: Option<&Value>,
) -> Result<DocumentWriteAuthorizationEvidence, SyncError> {
    let doc_bundle = doc_by_hash.get(access_hash).copied().ok_or_else(|| {
        SyncError::Crypto(format!(
            "pulled update {} cites unverified document manifest {access_hash}",
            update.id
        ))
    })?;
    let doc_state = doc_bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("document manifest missing state"))?;
    let sorted_targets =
        verify_update_target_hash(update, target_hash, doc_projection, bundle_by_epoch)?;
    let deps = update
        .write_header
        .get("dependencyManifestHashes")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("writeHeader missing dependencyManifestHashes"))?;
    let floor_manifest_hashes = collect_document_manifest_floor_hashes(doc_bundle, doc_by_hash)?;
    let container_event_dependencies = collect_container_event_dependencies(ctr_by_hash);
    let (mut containers, chains, flat_paths) = reconstruct_dependency_paths_evidence(
        deps,
        ctr_by_hash,
        &floor_manifest_hashes,
        &container_event_dependencies,
    )?;
    let mut index_by_hash = tearleads_core::canonical::collect_btree_map(
        containers.iter().enumerate().filter_map(|(idx, entry)| {
            entry
                .get("manifestHash")
                .and_then(Value::as_str)
                .map(|mh| (mh.to_owned(), idx))
        }),
    );
    for bundle in ctr_by_hash.values() {
        let _ = intern_container_path_entry(bundle, &mut containers, &mut index_by_hash)?;
    }
    let linked_mh: Vec<Value> = sorted_targets
        .iter()
        .filter_map(|t| t.get("containerManifestHash").cloned())
        .collect();
    let linked_ke: Vec<Value> = sorted_targets
        .iter()
        .filter_map(|t| t.get("containerKeyEpochId").cloned())
        .collect();
    Ok(DocumentWriteAuthorizationEvidence {
        document_manifest: json!({
            "manifestHash": access_hash,
            "state": doc_state,
        }),
        document_kek_targets: json!({
            "documentId": document_id,
            "linkSetManifestHash": access_hash,
            "documentKeyTargetHash": target_hash,
            "linkedContainerManifestHashes": linked_mh,
            "linkedContainerKeyEpochIds": linked_ke,
            "targets": sorted_targets,
        }),
        containers,
        chains,
        authorizing_container_paths: flat_paths,
        principal_policies: principal_policies.cloned(),
        historical: true,
        floor_manifest_hashes,
        container_event_dependencies,
    })
}

/// Extracts a verified container path array (`[{ manifestHash, state, principals }]`)
/// from a verified `ContainerWriterProjection` or `DocumentWriterProjection`
/// for `verify_and_commit_document_purge_proof`.
pub(crate) fn extract_verified_container_path_json(projection: &Value) -> Result<Value, SyncError> {
    let path_arr = if let Some(p) = projection.get("path").and_then(Value::as_array) {
        p
    } else if let Some(p) = projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|first| first.get("path"))
        .and_then(Value::as_array)
    {
        p
    } else {
        return Err(SyncError::protocol(
            "projection missing verified container path",
        ));
    };
    let mut entries = Vec::with_capacity(path_arr.len());
    for bundle in path_arr {
        entries.push(container_path_entry_from_bundle(bundle)?);
    }
    Ok(Value::Array(entries))
}

/// Resolves the caller's verified effective access level along `ctr_proj` via
/// `tearleads-core`'s canonical `container_path_access` resolver (identical to
/// `@tearleads/crypto` / TS SDK), checking both direct user grants and
/// referenced group principal policies and requiring at least `write`.
pub(super) fn resolve_verified_container_write_access_level(
    ctr_proj: &Value,
    user_id: &str,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Result<&'static str, SyncError> {
    let path_ev = extract_verified_container_path_json(ctr_proj)?;
    let path_art = artifact_from_json(&path_ev)?;
    let user_art = artifact_from_json(&Value::String(user_id.to_owned()))?;
    let pol_art = build_optional_policies(group_policies)
        .as_ref()
        .map(artifact_from_json)
        .transpose()?;
    let pol_absent = artifact_undefined();
    let level = read_artifacts(
        [
            (Some(&path_art), "path"),
            (Some(&user_art), "user_id"),
            (
                Some(pol_art.as_ref().unwrap_or(&pol_absent)),
                "principal_policies",
            ),
        ],
        |[path_val, user_val, pol_val]| {
            let path = ContainerPath::read(path_val)?;
            let policies = PrincipalPolicyDirectory::read(pol_val)?;
            let access = container_path_access(
                path.entries(),
                user_val,
                Some("container"),
                Some(ContainerAccessLevel::Write),
                policies.as_ref(),
            )?;
            Ok(access
                .level
                .and_then(|v| v.as_string()?.well_formed().map(str::to_owned)))
        },
    )
    .map_err(|e| SyncError::Crypto(format!("container path access evaluation failed: {e}")))?
    .map_err(|e| SyncError::Crypto(format!("container path write access refused: {e}")))?;
    match level.as_deref() {
        Some("admin") => Ok("admin"),
        Some("write") => Ok("write"),
        other => Err(SyncError::Crypto(format!(
            "verified container path resolved unexpected write access level: {other:?}"
        ))),
    }
}

pub(crate) fn build_optional_policies(
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Option<Value> {
    if group_policies.is_empty() {
        None
    } else {
        Some(build_referenced_principal_policies_json(group_policies))
    }
}

fn extract_target_ref_fields(entry: &Value) -> Value {
    let mut obj = Map::new();
    for key in [
        "containerId",
        "containerManifestHash",
        "containerKeyEpochId",
        "containerKeyEpoch",
    ] {
        if let Some(v) = entry.get(key) {
            obj.insert(key.to_owned(), v.clone());
        }
    }
    Value::Object(obj)
}

fn canonicalize_target_refs(entries: &[Value]) -> Vec<Value> {
    let mut sorted: Vec<Value> = entries.iter().map(extract_target_ref_fields).collect();
    tearleads_core::canonical::sort_stable_by(&mut sorted, |a, b| {
        let ca = a.get("containerId").and_then(Value::as_str).unwrap_or("");
        let cb = b.get("containerId").and_then(Value::as_str).unwrap_or("");
        compare_canonical_strings(ca, cb)
    });
    sorted
}

fn verify_update_target_hash(
    update: &DocumentSyncUpdateWire,
    target_hash: &str,
    doc_projection: &Value,
    bundle_by_epoch: &[(u32, &Value)],
) -> Result<Vec<Value>, SyncError> {
    if let Some(ref explicit) = update.authorization_targets {
        let sorted = canonicalize_target_refs(explicit);
        if compute_document_content_key_target_hash(&Value::Array(sorted.clone()))? == target_hash {
            return Ok(sorted);
        }
        return Err(SyncError::Crypto(format!(
            "pulled update {} authorizationTargets hash disagrees with writeHeader targetHash",
            update.id
        )));
    }
    let key_epoch = update.content_key_epoch();
    let mut candidates: Vec<&[Value]> = Vec::new();
    let sources = [
        bundle_by_epoch
            .iter()
            .find(|&&(ep, _)| ep == key_epoch)
            .map(|&(_, b)| b),
        doc_projection.get("contentKeyBundle"),
        doc_projection.get("documentKekTargets"),
    ];
    for src in sources.into_iter().flatten().chain(
        bundle_by_epoch
            .iter()
            .filter(|&&(ep, _)| ep != key_epoch)
            .map(|&(_, b)| b),
    ) {
        if let Some(arr) = src.get("targets").and_then(Value::as_array)
            && !arr.is_empty()
        {
            candidates.push(arr.as_slice());
        }
    }
    if candidates.is_empty() {
        return Err(SyncError::protocol(
            "missing contentKeyBundle targets for target refill",
        ));
    }
    for raw in candidates {
        let sorted = canonicalize_target_refs(raw);
        if compute_document_content_key_target_hash(&Value::Array(sorted.clone()))? == target_hash {
            return Ok(sorted);
        }
    }
    Err(SyncError::Crypto(format!(
        "pulled update {} authorizationTargets hash disagrees with writeHeader targetHash",
        update.id
    )))
}

#[allow(clippy::type_complexity)]
fn reconstruct_dependency_paths_evidence(
    deps: &[Value],
    ctr_by_hash: &tearleads_core::canonical::StringMap<&Value>,
    floor_manifest_hashes: &[String],
    container_event_dependencies: &tearleads_core::canonical::StringMap<Vec<String>>,
) -> Result<(Vec<Value>, Vec<Vec<usize>>, Vec<usize>), SyncError> {
    let mut dep_hashes: Vec<&str> = Vec::with_capacity(deps.len());
    for d in deps {
        let h = d
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::protocol("dependencyManifestHashes entry must be string"))?;
        dep_hashes.push(h);
    }
    let mut path_entries: tearleads_core::canonical::StringMap<Value> =
        tearleads_core::canonical::StringMap::new();
    for (mh, bundle) in ctr_by_hash {
        let _ = path_entries.insert(mh.clone(), container_path_entry_from_bundle(bundle)?);
    }
    let entries_by_hash = tearleads_core::canonical::StringMap::from_pairs(
        path_entries.iter().map(|(mh, entry)| (mh.clone(), entry)),
    );
    let floors = CitedPathFloors {
        floor_manifest_hashes,
        floor_by_container_id: None,
        container_event_dependencies: Some(container_event_dependencies),
    };
    let dep_paths = reconstruct_cited_container_paths(&dep_hashes, &entries_by_hash, &floors)?;
    Ok(pack_container_paths(&dep_paths))
}
