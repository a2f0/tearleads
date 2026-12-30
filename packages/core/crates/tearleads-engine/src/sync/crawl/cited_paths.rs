//! Reconstructing container authorization paths from signed
//! `dependencyManifestHashes` against a verified container-manifest pool.
//!
//! Matches `resolveEventContainerPaths` in `documentDependencyPaths.ts` and
//! `assertCitedAncestorsDoNotRegress` in `containerAncestorCitations.ts`:
//! authorization paths are assembled strictly from the manifest hashes the
//! event or write header signed by walking `state.parentContainerId`, while
//! enforcing document lineage floors and ancestor non-regression so earlier
//! pre-revocation heads can never be replayed.

use std::collections::BTreeMap;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;
pub(in crate::sync) use crate::sync::crawl::cited_paths_floors::collect_document_chain_since;
pub use crate::sync::crawl::cited_paths_floors::{
    CitedPathFloors, collect_container_event_dependencies, collect_document_chain_genesis_first,
    collect_document_manifest_floor_hashes, descends_from,
};
use crate::sync::crawl::cited_paths_floors::{
    assert_cited_ancestors_do_not_regress, assert_container_heads_descend_from_floors,
};
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::documents::document_sync_types::{
    DocumentWriteAuthorizationEvidence, serialize_authorization_json,
};

const MAX_CONTAINER_PATH_LENGTH: usize = 100;

/// Reconstructs every container path cited by `dep_hashes` (root-to-leaf,
/// including ancestor prefix paths) from a verified `manifestHash -> entry`
/// pool where each entry has `{ manifestHash, state, principals }`, enforcing
/// `floors` (`assertContainerHeadsDescendFromFloors` and
/// `assertCitedAncestorsDoNotRegress`).
///
/// # Errors
/// Returns [`SyncError::Keying`] or [`SyncError::Protocol`] on missing
/// container manifests, duplicate heads for one container, lineage rollback,
/// missing cited ancestors, cycles/depth overflow, or cross-organization paths.
pub fn reconstruct_cited_container_paths(
    dep_hashes: &[&str],
    entries_by_hash: &tearleads_core::canonical::StringMap<&Value>,
    floors: &CitedPathFloors<'_>,
) -> Result<Vec<Vec<Value>>, SyncError> {
    let mut cited: tearleads_core::canonical::StringMap<&Value> =
        tearleads_core::canonical::StringMap::new();
    for &hash in dep_hashes {
        let entry = entries_by_hash.get(hash).copied().ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!("event cites unavailable container manifest {hash}"),
            ))
        })?;
        let cid = req_state_str(entry, "containerId")?;
        if cited.insert(cid.to_owned(), entry).is_some() {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::DuplicateEntry,
                "event cites two heads of one container",
            )));
        }
    }

    assert_container_heads_descend_from_floors(&cited, entries_by_hash, floors)?;

    let mut dep_paths = Vec::with_capacity(cited.len());
    for (leaf_cid, &leaf) in &cited {
        let path = build_cited_path(leaf_cid, leaf, &cited)?;
        assert_cited_ancestors_do_not_regress(
            &path,
            entries_by_hash,
            floors.container_event_dependencies,
        )?;
        dep_paths.push(path);
    }
    Ok(dep_paths)
}

fn req_state_str<'a>(entry: &'a Value, field: &str) -> Result<&'a str, SyncError> {
    entry
        .get("state")
        .and_then(|s| s.get(field))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol(format!(
                "verified container path entry missing state.{field}"
            ))
        })
}

fn build_cited_path(
    leaf_cid: &str,
    leaf: &Value,
    cited: &tearleads_core::canonical::StringMap<&Value>,
) -> Result<Vec<Value>, SyncError> {
    let leaf_org = req_state_str(leaf, "organizationId")?;
    let mut reversed = Vec::new();
    let mut seen: StringSet = StringSet::new();
    let mut cursor = Some(leaf_cid);
    while let Some(cid) = cursor {
        if !seen.insert(cid.to_owned()) || reversed.len() >= MAX_CONTAINER_PATH_LENGTH {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::ObjectMismatch,
                "event cited container path is cyclic or too deep",
            )));
        }
        let node = cited.get(cid).copied().ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!("event does not cite ancestor {cid}"),
            ))
        })?;
        let node_org = req_state_str(node, "organizationId")?;
        if node_org != leaf_org {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::ObjectMismatch,
                "event cited container path crosses organizations",
            )));
        }
        reversed.push(node.clone());
        cursor = node
            .pointer("/state/parentContainerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
    }
    reversed.reverse();
    Ok(reversed)
}

/// Deduplicates container path entries into `(containers, chains, authorizingContainerPaths)`
/// wire arrays for `tearleads-core`'s `AuthorizingPaths::read`.
#[must_use]
pub fn pack_container_paths(paths: &[Vec<Value>]) -> (Vec<Value>, Vec<Vec<usize>>, Vec<usize>) {
    let mut containers = Vec::new();
    let mut idx_by_hash: BTreeMap<String, usize> = BTreeMap::new();
    let mut chains = Vec::with_capacity(paths.len());
    let mut auth_paths = Vec::with_capacity(paths.len() * 2);
    for path in paths {
        let mut chain = Vec::with_capacity(path.len());
        for entry in path {
            let hash = entry
                .get("manifestHash")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let pos = *idx_by_hash.entry(hash.to_owned()).or_insert_with(|| {
                let next = containers.len();
                containers.push(entry.clone());
                next
            });
            chain.push(pos);
        }
        let chain_idx = chains.len();
        let chain_len = chain.len();
        chains.push(chain);
        auth_paths.push(chain_idx);
        auth_paths.push(chain_len);
    }
    (containers, chains, auth_paths)
}

/// Selects the path in `dep_paths` whose leaf has `manifestHash == target_mh`.
///
/// # Errors
/// Returns [`SyncError::Keying`] (`MissingDependency`) when no reconstructed
/// path ends at `target_mh`.
pub fn select_target_container_path(
    dep_paths: &[Vec<Value>],
    target_mh: &str,
) -> Result<Vec<Value>, SyncError> {
    dep_paths
        .iter()
        .find(|path| {
            path.last()
                .and_then(|leaf| leaf.get("manifestHash"))
                .and_then(Value::as_str)
                == Some(target_mh)
        })
        .cloned()
        .ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                "document event target containerManifestHash missing from dependency paths",
            ))
        })
}

/// Records every verified container entry in `dep_paths` as a lineage floor for
/// subsequent manifests in the same document chain.
pub fn record_document_chain_floors(
    dep_paths: &[Vec<Value>],
    floor_by_container_id: &mut BTreeMap<String, Value>,
) {
    for path in dep_paths {
        for entry in path {
            if let Some(cid) = entry
                .pointer("/state/containerId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let _ = floor_by_container_id.insert(cid.to_owned(), entry.clone());
            }
        }
    }
}

/// Builds inline `AuthorizingPaths` JSON evidence for non-initial document
/// link-set events (`previousManifest != null`).
#[must_use]
pub fn build_authorizing_paths_evidence(
    dep_paths: &[Vec<Value>],
    principal_policies: Option<&Value>,
) -> Value {
    let (containers, chains, auth_paths) = pack_container_paths(dep_paths);
    crate::json_obj! {
        "containers": containers,
        "chains": chains,
        "authorizingContainerPaths": auth_paths,
        "principalPolicies": principal_policies.cloned().unwrap_or(Value::Null),
    }
}

/// Extracts `manifestHash -> event.event.dependencyManifestHashes` for every
/// container bundle reachable from verified paths in a decoded
/// `DocumentWriterProjection`.
#[must_use]
pub fn collect_projection_container_event_deps(
    doc_projection: &Value,
) -> tearleads_core::canonical::StringMap<Vec<String>> {
    let (_, ctrs) = index_verified_projection_manifests(doc_projection);
    collect_container_event_dependencies(&ctrs)
}

/// Indexes verified document manifests and the transitive closure of container
/// bundles reachable from verified path roots (`authorizingContainerPaths[*].path`
/// and `documentManifestContainerPaths[*]`) along committed
/// `previousManifestHash` and `parentManifestHash` edges. Stray unverified
/// bundles in history arrays stay excluded.
pub(in crate::sync) fn index_verified_projection_manifests(
    doc_projection: &Value,
) -> (
    tearleads_core::canonical::StringMap<&Value>,
    tearleads_core::canonical::StringMap<&Value>,
) {
    index_projection_manifests(doc_projection, false)
}

/// [`index_verified_projection_manifests`] with the paths of folders that this
/// member cannot open, and with the states that each folder event cites. The
/// verification of a projection covers both.
pub(in crate::sync) fn index_all_verified_projection_manifests(
    doc_projection: &Value,
) -> (
    tearleads_core::canonical::StringMap<&Value>,
    tearleads_core::canonical::StringMap<&Value>,
) {
    index_projection_manifests(doc_projection, true)
}

fn index_projection_manifests(
    doc_projection: &Value,
    everything: bool,
) -> (
    tearleads_core::canonical::StringMap<&Value>,
    tearleads_core::canonical::StringMap<&Value>,
) {
    let mut docs = tearleads_core::canonical::StringMap::new();
    insert_bundle_by_hash(doc_projection.get("documentManifest"), &mut docs);
    insert_bundle_array(doc_projection.get("documentManifestHistory"), &mut docs);

    let mut pool: tearleads_core::canonical::StringMap<&Value> =
        tearleads_core::canonical::StringMap::new();
    let mut roots: Vec<String> = Vec::new();
    let entries = |field: &str| {
        let entries = doc_projection.get(field).and_then(Value::as_array);
        entries.into_iter().flatten()
    };
    let public_paths = everything.then(|| entries("linkedContainerPublicPaths"));
    let paths = entries("authorizingContainerPaths")
        .chain(public_paths.into_iter().flatten())
        .filter_map(|entry| entry.get("path"))
        .chain(entries("documentManifestContainerPaths"));
    for path in paths {
        for_each_bundle_with_hash(Some(path), |mh, b| {
            let _ = pool.insert(mh.to_owned(), b);
            roots.push(mh.to_owned());
        });
    }
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for p in paths {
            if let Some(keks) = p.get("containerKeks").and_then(Value::as_array) {
                for lvl in keks {
                    for_each_bundle_with_hash(lvl.get("containerManifestHistory"), |mh, b| {
                        if !pool.contains_key(mh) {
                            let _ = pool.insert(mh.to_owned(), b);
                        }
                    });
                }
            }
        }
    }
    for_each_bundle_with_hash(
        doc_projection.get("documentContainerManifestHistory"),
        |mh, b| {
            if !pool.contains_key(mh) {
                let _ = pool.insert(mh.to_owned(), b);
            }
        },
    );
    if everything {
        roots.extend(
            crate::sync::mutations::projection_signers::collect_document_cited_folder_hashes(
                doc_projection,
                &docs,
            )
            .into_iter()
            .map(str::to_owned),
        );
    }

    let mut ctrs: tearleads_core::canonical::StringMap<&Value> =
        tearleads_core::canonical::StringMap::new();
    let mut stack = roots;
    while let Some(mh) = stack.pop() {
        if ctrs.contains_key(&mh) {
            continue;
        }
        let Some(&bundle) = pool.get(&mh) else {
            continue;
        };
        let _ = ctrs.insert(mh, bundle);
        let cited = bundle.pointer("/event/event/dependencyManifestHashes");
        let cited = cited.filter(|_| everything).and_then(Value::as_array);
        let cited = cited.into_iter().flatten().filter_map(Value::as_str);
        for dep in container_bundle_commitment_edges(bundle).chain(cited) {
            if !ctrs.contains_key(dep) {
                stack.push(dep.to_owned());
            }
        }
    }
    (docs, ctrs)
}

fn container_bundle_commitment_edges(bundle: &Value) -> impl Iterator<Item = &str> {
    [
        bundle.pointer("/event/event/previousManifestHash"),
        bundle.pointer("/state/previousManifestHash"),
        bundle.pointer("/event/body/parentManifestHash"),
        bundle.pointer("/state/parentManifestHash"),
    ]
    .into_iter()
    .filter_map(|v| v.and_then(Value::as_str).filter(|s| !s.is_empty()))
}

fn insert_bundle_by_hash<'a>(
    bundle: Option<&'a Value>,
    map: &mut tearleads_core::canonical::StringMap<&'a Value>,
) {
    if let Some(b) = bundle
        && let Some(mh) = b.get("manifestHash").and_then(Value::as_str)
    {
        let _ = map.insert(mh.to_owned(), b);
    }
}

fn insert_bundle_array<'a>(
    arr: Option<&'a Value>,
    map: &mut tearleads_core::canonical::StringMap<&'a Value>,
) {
    for_each_bundle_with_hash(arr, |mh, b| {
        let _ = map.insert(mh.to_owned(), b);
    });
}

fn for_each_bundle_with_hash<'a>(arr: Option<&'a Value>, mut f: impl FnMut(&str, &'a Value)) {
    if let Some(items) = arr.and_then(Value::as_array) {
        for b in items {
            if let Some(mh) = b
                .get("manifestHash")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                f(mh, b);
            }
        }
    }
}

/// Extracts non-empty string entries from `obj["dependencyManifestHashes"]`,
/// returning an empty vector if the field is missing or not a JSON array.
/// Non-string or empty entries are skipped only for pre-scoping container
/// paths; `tearleads-core` still receives the raw header/event and rejects
/// malformed or non-string `dependencyManifestHashes` entries.
#[must_use]
pub(crate) fn read_dependency_hash_strs(obj: &Value) -> Vec<&str> {
    obj.get("dependencyManifestHashes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// Serializes `doc_auth` with `containers`, `chains`, and
/// `authorizingContainerPaths` reconstructed specifically for the container
/// manifests cited by `dep_hashes` (excluding `ignore_hash`, such as the
/// document link-set manifest hash on `attachment.bind`), enforcing
/// `doc_auth.floor_manifest_hashes` and `doc_auth.container_event_dependencies`.
///
/// When `dep_hashes` is empty after filtering `ignore_hash`, falls back to
/// `doc_auth.to_authorization_json()` so `tearleads-core` still runs its shape
/// and citation checks. Any cited hash absent from `doc_auth.containers` is
/// explicitly refused here with `MissingDependency`.
///
/// # Errors
/// Returns [`SyncError::Keying`] or [`SyncError::Protocol`] on unavailable
/// cited container manifests, duplicate container heads, lineage rollback,
/// missing cited ancestors, cycle/depth overflow, or cross-org paths.
pub(crate) fn build_authorization_json_for_dependencies(
    doc_auth: &DocumentWriteAuthorizationEvidence,
    dep_hashes: &[&str],
    ignore_hash: Option<&str>,
) -> Result<Value, SyncError> {
    let container_deps: Vec<&str> = dep_hashes
        .iter()
        .copied()
        .filter(|&h| Some(h) != ignore_hash)
        .collect();
    if container_deps.is_empty() {
        return Ok(doc_auth.to_authorization_json());
    }
    let mut entries_by_hash: tearleads_core::canonical::StringMap<&Value> =
        tearleads_core::canonical::StringMap::new();
    for entry in &doc_auth.containers {
        if let Some(mh) = entry.get("manifestHash").and_then(Value::as_str) {
            let _ = entries_by_hash.insert(mh.to_owned(), entry);
        }
    }
    let floors = CitedPathFloors {
        floor_manifest_hashes: &doc_auth.floor_manifest_hashes,
        floor_by_container_id: None,
        container_event_dependencies: Some(&doc_auth.container_event_dependencies),
    };
    let dep_paths = reconstruct_cited_container_paths(&container_deps, &entries_by_hash, &floors)?;
    let (containers, chains, auth_paths) = pack_container_paths(&dep_paths);

    Ok(serialize_authorization_json(
        &doc_auth.document_manifest,
        &doc_auth.document_kek_targets,
        &containers,
        &chains,
        &auth_paths,
        doc_auth.principal_policies.as_ref(),
    ))
}

pub(in crate::sync) fn container_path_entry_from_bundle(
    bundle: &Value,
) -> Result<Value, SyncError> {
    let mh = req_field(bundle, "manifestHash", "container manifest bundle")?;
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("container manifest bundle missing state"))?;
    let principals = state
        .get("referencedPrincipalHeads")
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or_else(|| crate::json_arr![]);
    Ok(crate::json_obj! {
        "manifestHash": mh,
        "state": state,
        "principals": principals,
    })
}

pub(in crate::sync) fn intern_container_path_entry(
    bundle: &Value,
    containers: &mut Vec<Value>,
    index_by_hash: &mut BTreeMap<String, usize>,
) -> Result<usize, SyncError> {
    let mh = req_field(bundle, "manifestHash", "container manifest bundle")?;
    if let Some(&idx) = index_by_hash.get(mh) {
        return Ok(idx);
    }
    let idx = containers.len();
    containers.push(container_path_entry_from_bundle(bundle)?);
    let _ = index_by_hash.insert(mh.to_owned(), idx);
    Ok(idx)
}
