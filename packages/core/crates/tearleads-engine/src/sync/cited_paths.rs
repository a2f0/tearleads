//! Reconstructing container authorization paths from signed
//! `dependencyManifestHashes` against a verified container-manifest pool.
//!
//! Matches `resolveEventContainerPaths` in `documentDependencyPaths.ts` and
//! `projection_verify_doc_chain.rs`: authorization paths are assembled strictly
//! from the manifest hashes the event or write header signed by walking
//! `state.parentContainerId`, never from creation-time `parentManifestHash`
//! pins or the server's grouping of current paths.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value, json};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::SyncError;
use super::document_stale_heal_support::req_field;
use super::document_sync_types::DocumentWriteAuthorizationEvidence;

const MAX_CONTAINER_PATH_LENGTH: usize = 100;

/// Reconstructs every container path cited by `dep_hashes` (root-to-leaf,
/// including ancestor prefix paths) from a verified `manifestHash -> entry`
/// pool where each entry has `{ manifestHash, state, principals }`.
///
/// # Errors
/// Returns [`SyncError::Keying`] or [`SyncError::Protocol`] on missing
/// container manifests, duplicate heads for one container, missing cited
/// ancestors, cycles/depth overflow, or cross-organization paths.
pub fn reconstruct_cited_container_paths(
    dep_hashes: &[&str],
    entries_by_hash: &BTreeMap<&str, &Value>,
) -> Result<Vec<Vec<Value>>, SyncError> {
    let mut cited: BTreeMap<&str, &Value> = BTreeMap::new();
    for &hash in dep_hashes {
        let entry = entries_by_hash.get(hash).copied().ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!("event cites unavailable container manifest {hash}"),
            ))
        })?;
        let cid = entry
            .pointer("/state/containerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SyncError::Protocol(
                    "verified container path entry missing state.containerId".to_owned(),
                )
            })?;
        if cited.insert(cid, entry).is_some() {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::DuplicateEntry,
                "event cites two heads of one container",
            )));
        }
    }

    let mut dep_paths = Vec::with_capacity(cited.len());
    for (&leaf_cid, &leaf) in &cited {
        dep_paths.push(build_cited_path(leaf_cid, leaf, &cited)?);
    }
    Ok(dep_paths)
}

fn build_cited_path(
    leaf_cid: &str,
    leaf: &Value,
    cited: &BTreeMap<&str, &Value>,
) -> Result<Vec<Value>, SyncError> {
    let leaf_org = leaf
        .pointer("/state/organizationId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol(
                "verified container path entry missing state.organizationId".to_owned(),
            )
        })?;
    let mut reversed = Vec::new();
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    let mut cursor = Some(leaf_cid);
    while let Some(cid) = cursor {
        if !seen.insert(cid) || reversed.len() >= MAX_CONTAINER_PATH_LENGTH {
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
        let node_org = node
            .pointer("/state/organizationId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SyncError::Protocol(
                    "verified container path entry missing state.organizationId".to_owned(),
                )
            })?;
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

/// Extracts string entries from `obj["dependencyManifestHashes"]`, returning an
/// empty vector if the field is missing or not a JSON array (so the core
/// verifier can report its own shape/citation refusal).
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
/// document link-set manifest hash on `attachment.bind`).
///
/// When `dep_hashes` is empty after filtering `ignore_hash`, or references a
/// hash absent from `doc_auth.containers`, falls back to
/// `doc_auth.to_authorization_json()` so `tearleads-core` still executes full
/// validation and returns its deterministic refusal (which always fails closed
/// because the missing hash cannot appear in `doc_auth.containers`).
///
/// # Errors
/// Returns [`SyncError::Keying`] or [`SyncError::Protocol`] when all cited
/// container hashes exist in `doc_auth.containers` but fail path integrity
/// (duplicate container heads, missing cited ancestor, cycle, or cross-org).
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
    let mut entries_by_hash: BTreeMap<&str, &Value> = BTreeMap::new();
    for entry in &doc_auth.containers {
        if let Some(mh) = entry.get("manifestHash").and_then(Value::as_str) {
            let _ = entries_by_hash.insert(mh, entry);
        }
    }
    if !container_deps
        .iter()
        .all(|h| entries_by_hash.contains_key(h))
    {
        return Ok(doc_auth.to_authorization_json());
    }
    let dep_paths = reconstruct_cited_container_paths(&container_deps, &entries_by_hash)?;
    let (containers, chains, auth_paths) = pack_container_paths(&dep_paths);

    let mut obj = Map::new();
    obj.insert(
        "documentManifest".to_owned(),
        doc_auth.document_manifest.clone(),
    );
    obj.insert(
        "documentKekTargets".to_owned(),
        doc_auth.document_kek_targets.clone(),
    );
    obj.insert("containers".to_owned(), Value::Array(containers));
    obj.insert(
        "chains".to_owned(),
        Value::Array(
            chains
                .iter()
                .map(|chain| {
                    Value::Array(chain.iter().map(|&idx| Value::Number(idx.into())).collect())
                })
                .collect(),
        ),
    );
    obj.insert(
        "authorizingContainerPaths".to_owned(),
        Value::Array(
            auth_paths
                .iter()
                .map(|&n| Value::Number(n.into()))
                .collect(),
        ),
    );
    if let Some(policies) = &doc_auth.principal_policies {
        obj.insert("principalPolicies".to_owned(), policies.clone());
    }
    Ok(Value::Object(obj))
}

pub(super) fn container_path_entry_from_bundle(bundle: &Value) -> Result<Value, SyncError> {
    let mh = req_field(bundle, "manifestHash", "container manifest bundle")?;
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::Protocol("container manifest bundle missing state".to_owned()))?;
    let principals = state
        .get("referencedPrincipalHeads")
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or_else(|| json!([]));
    Ok(json!({
        "manifestHash": mh,
        "state": state,
        "principals": principals,
    }))
}

pub(super) fn intern_container_path_entry(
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

pub(super) fn intern_cited_bundles_into_evidence(
    deps: &[Value],
    ctr_by_hash: &BTreeMap<String, &Value>,
    evidence: &mut DocumentWriteAuthorizationEvidence,
) -> Result<(), SyncError> {
    let mut index_by_hash: BTreeMap<String, usize> = evidence
        .containers
        .iter()
        .enumerate()
        .filter_map(|(idx, entry)| {
            entry
                .get("manifestHash")
                .and_then(Value::as_str)
                .map(|mh| (mh.to_owned(), idx))
        })
        .collect();
    for dep in deps {
        if let Some(mh) = dep.as_str().filter(|s| !s.is_empty())
            && !index_by_hash.contains_key(mh)
            && let Some(bundle) = ctr_by_hash.get(mh)
        {
            let _ =
                intern_container_path_entry(bundle, &mut evidence.containers, &mut index_by_hash)?;
        }
    }
    Ok(())
}
