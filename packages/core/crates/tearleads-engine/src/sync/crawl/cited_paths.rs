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

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;
#[cfg(test)]
pub(in crate::sync) use crate::sync::crawl::cited_paths_floors::collect_document_chain_genesis_first;
pub(in crate::sync) use crate::sync::crawl::cited_paths_floors::collect_document_chain_since;
pub(crate) use crate::sync::crawl::cited_paths_floors::{
    CitedPathFloors, collect_container_event_dependencies, collect_document_manifest_floor_hashes,
    descends_from,
};
use crate::sync::crawl::cited_paths_floors::{
    assert_cited_ancestors_do_not_regress, assert_container_heads_descend_from_floors,
};
pub(crate) use crate::sync::crawl::places::cited_paths_parse::{
    CitedContainerBundlesWireRef, CitedContainerEntriesRef, CitedContainerEntryRef,
    CitedDocumentBundleRef, CitedDocumentBundlesRef, PrincipalPoliciesJsonRef,
    read_dependency_hash_strs,
};
pub(in crate::sync) use crate::sync::crawl::places::cited_paths_parse::{
    CitedContainerHeadsByIdRef, CitedContainerPathSlice, CitedDocumentBundleSlice,
    container_path_entry_from_bundle, intern_container_path_entry,
};
pub(in crate::sync) use crate::sync::crawl::places::cited_paths_wire::{
    index_all_verified_projection_manifests, index_verified_projection_manifests,
};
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
#[inline(never)]
pub(crate) fn reconstruct_cited_container_paths(
    dep_hashes: &[&str],
    entries_by_hash: CitedContainerEntriesRef<'_, '_>,
    floors: &CitedPathFloors<'_>,
) -> Result<Vec<Vec<Value>>, SyncError> {
    let mut cited: StringMap<&Value> = StringMap::new();
    for &hash in dep_hashes {
        let entry = entries_by_hash.get(hash).ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!("event cites unavailable container manifest {hash}"),
            ))
        })?;
        let cid = entry.state_str("containerId")?;
        if cited.insert(cid.to_owned(), entry.as_raw()).is_some() {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::DuplicateEntry,
                "event cites two heads of one container",
            )));
        }
    }

    let cited_ref = CitedContainerHeadsByIdRef::from_verified(&cited);
    assert_container_heads_descend_from_floors(cited_ref, entries_by_hash, floors)?;

    let mut dep_paths = Vec::with_capacity(cited.len());
    for (leaf_cid, leaf) in cited_ref.iter() {
        let path = build_cited_path(leaf_cid, leaf, cited_ref)?;
        assert_cited_ancestors_do_not_regress(
            CitedContainerPathSlice::from_verified(&path),
            entries_by_hash,
            floors.container_event_dependencies,
        )?;
        dep_paths.push(path);
    }
    Ok(dep_paths)
}

fn build_cited_path(
    leaf_cid: &str,
    leaf: CitedContainerEntryRef<'_>,
    cited: CitedContainerHeadsByIdRef<'_, '_>,
) -> Result<Vec<Value>, SyncError> {
    let leaf_org = leaf.state_str("organizationId")?;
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
        let node = cited.get(cid).ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!("event does not cite ancestor {cid}"),
            ))
        })?;
        let node_org = node.state_str("organizationId")?;
        if node_org != leaf_org {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::ObjectMismatch,
                "event cited container path crosses organizations",
            )));
        }
        reversed.push(node.as_raw().clone());
        cursor = node.parent_container_id();
    }
    reversed.reverse();
    Ok(reversed)
}

/// Deduplicates container path entries into `(containers, chains, authorizingContainerPaths)`
/// wire arrays for `tearleads-core`'s `AuthorizingPaths::read`.
#[inline(never)]
#[must_use]
pub(crate) fn pack_container_paths(
    paths: &[Vec<Value>],
) -> (Vec<Value>, Vec<Vec<usize>>, Vec<usize>) {
    let mut containers = Vec::new();
    let mut idx_by_hash: BTreeMap<String, usize> = BTreeMap::new();
    let mut chains = Vec::with_capacity(paths.len());
    let mut auth_paths = Vec::with_capacity(paths.len() * 2);
    for path in paths {
        let mut chain = Vec::with_capacity(path.len());
        for entry in path {
            let hash = CitedContainerEntryRef::from_verified(entry)
                .manifest_hash()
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
pub(crate) fn select_target_container_path(
    dep_paths: &[Vec<Value>],
    target_mh: &str,
) -> Result<Vec<Value>, SyncError> {
    dep_paths
        .iter()
        .find(|path| {
            path.last()
                .and_then(|leaf| CitedContainerEntryRef::from_verified(leaf).manifest_hash())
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
pub(crate) fn record_document_chain_floors(
    dep_paths: &[Vec<Value>],
    floor_by_container_id: &mut BTreeMap<String, Value>,
) {
    for path in dep_paths {
        for entry in path {
            if let Some(cid) = CitedContainerEntryRef::from_verified(entry).container_id() {
                let _ = floor_by_container_id.insert(cid.to_owned(), entry.clone());
            }
        }
    }
}

/// Builds inline `AuthorizingPaths` JSON evidence for non-initial document
/// link-set events (`previousManifest != null`).
#[must_use]
pub(crate) fn build_authorizing_paths_evidence(
    dep_paths: &[Vec<Value>],
    principal_policies: Option<PrincipalPoliciesJsonRef<'_>>,
) -> Value {
    let (containers, chains, auth_paths) = pack_container_paths(dep_paths);
    crate::json_obj! {
        "containers": containers,
        "chains": chains,
        "authorizingContainerPaths": auth_paths,
        "principalPolicies": principal_policies
            .map(PrincipalPoliciesJsonRef::as_raw)
            .cloned()
            .unwrap_or(Value::Null),
    }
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
    let mut entries_by_hash: StringMap<&Value> = StringMap::new();
    for entry in &doc_auth.containers {
        if let Some(mh) = CitedContainerEntryRef::from_verified(entry).manifest_hash() {
            let _ = entries_by_hash.insert(mh.to_owned(), entry);
        }
    }
    let floors = CitedPathFloors {
        floor_manifest_hashes: &doc_auth.floor_manifest_hashes,
        floor_by_container_id: None,
        container_event_dependencies: Some(&doc_auth.container_event_dependencies),
    };
    let dep_paths = reconstruct_cited_container_paths(
        &container_deps,
        CitedContainerEntriesRef::from_verified(&entries_by_hash),
        &floors,
    )?;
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
