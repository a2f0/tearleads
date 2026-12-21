//! Merkle inclusion-proof resolution and entry verification against persisted
//! `principal_history_entries` and `principal_history_nodes`.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::principal_history::{
    get_principal_history_prefix, read_principal_history_entries,
    read_principal_history_proof_nodes,
};
use tearleads_core::keying::principal::history::{
    HistoryReferencesInput, IndexProofInput, IndexProofStep, resolve_history_index_proof,
    verify_history_references,
};
use tearleads_core::keying::{
    JsValue, KeyingRefusal, KeyingVerificationCode, read_artifact, read_artifacts,
};
use tearleads_core::transparency::{Digest, digest_from_hex};

use super::policy_history::principal_history_scope_id;
use super::policy_types::PrincipalHeadRef;
use crate::sync::{SyncError, artifact_from_json, hex_lower};

const MAX_SAFE_TREE_SIZE: u64 = (1_u64 << 53) - 1;

/// Loads one entry from `principal_history_entries` and verifies its Merkle
/// inclusion proof from `principal_history_nodes` against the stored prefix's
/// root hash (or explicit `expected_root_hash` / `expected_tree_size`) via
/// [`resolve_history_index_proof`] and [`verify_history_references`].
///
/// Rejects tampered entries, missing or corrupted interior Merkle nodes, wrong
/// roots, and out-of-range versions.
///
/// # Errors
/// Returns [`SyncError`] if the prefix/node/entry is missing or any cryptographic
/// proof check fails.
pub fn load_verified_principal_history_entry<S: StoragePort + ?Sized>(
    storage: &mut S,
    reference: &PrincipalHeadRef,
    expected_root_hash: Option<&str>,
    expected_tree_size: Option<u64>,
) -> Result<Value, SyncError> {
    let scope_id = principal_history_scope_id(&reference.principal_type, &reference.principal_id);
    let (root_hash, tree_size) =
        resolve_root_and_size(storage, &scope_id, expected_root_hash, expected_tree_size)?;
    if tree_size > MAX_SAFE_TREE_SIZE {
        return Err(SyncError::Protocol(format!(
            "principal history tree_size {tree_size} exceeds safe integer bound"
        )));
    }
    let root_digest = digest_from_hex(&root_hash)
        .ok_or_else(|| SyncError::protocol("principal history root_hash is not 64-hex"))?;
    let (leaf, audit_path) = resolve_merkle_proof_from_storage(
        storage,
        &scope_id,
        &root_hash,
        tree_size,
        reference.version,
    )?;

    let leaf_hex = hex_lower(&leaf);
    let entries =
        read_principal_history_entries(storage, &scope_id, std::slice::from_ref(&leaf_hex))?;
    let row = entries.get(&leaf_hex).ok_or_else(|| {
        SyncError::Protocol(format!(
            "missing principal history entry for leaf {leaf_hex}"
        ))
    })?;
    let entry_json: Value = serde_json::from_str(&row.entry_json)
        .map_err(|e| SyncError::Protocol(format!("corrupt stored history entry JSON: {e}")))?;
    let audit_hex: Vec<String> = audit_path.iter().map(|d| hex_lower(d)).collect();
    let item = crate::json_obj! {
        "reference": reference.to_json(),
        "entry": &entry_json,
        "proof": crate::json_obj! {
            "version": 1,
            "treeSize": tree_size,
            "leafIndex": reference.version.saturating_sub(1),
            "auditPath": audit_hex,
        },
    };
    let item_art = artifact_from_json(&item)?;
    let hi = u32::try_from(tree_size >> 32)
        .map_err(|_| SyncError::protocol("principal history tree_size high bits overflow u32"))?;
    let lo = u32::try_from(tree_size & 0xFFFF_FFFF)
        .map_err(|_| SyncError::protocol("principal history tree_size low bits overflow u32"))?;
    let tree_size_f64 = f64::from(hi) * 4_294_967_296.0 + f64::from(lo);
    let _places = read_artifact(Some(&item_art), "item", |item_js| {
        let items_js = [item_js];
        verify_history_references(&HistoryReferencesInput {
            index_root: root_digest,
            tree_size: tree_size_f64,
            items: &items_js,
        })
        .unwrap_or_else(|e| {
            Err(KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                format!("malformed history reference check: {}", e.0),
            ))
        })
    })??;
    Ok(entry_json)
}

fn resolve_root_and_size<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope_id: &str,
    expected_root_hash: Option<&str>,
    expected_tree_size: Option<u64>,
) -> Result<(String, u64), SyncError> {
    match (expected_root_hash, expected_tree_size) {
        (Some(r), Some(s)) => Ok((r.to_owned(), s)),
        (Some(_), None) | (None, Some(_)) => Err(SyncError::Protocol(
            "expected_root_hash and expected_tree_size must both be provided or both omitted"
                .to_owned(),
        )),
        (None, None) => {
            let prefix = get_principal_history_prefix(storage, scope_id)?.ok_or_else(|| {
                SyncError::Protocol(format!(
                    "no persisted principal history prefix for {scope_id}"
                ))
            })?;
            let root = prefix.root_hash.ok_or_else(|| {
                SyncError::Protocol(format!(
                    "persisted prefix for {scope_id} has no Merkle root"
                ))
            })?;
            let size = u64::try_from(prefix.version)
                .map_err(|_| SyncError::protocol("persisted prefix version is negative"))?;
            Ok((root, size))
        }
    }
}

fn resolve_merkle_proof_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope_id: &str,
    root_hash: &str,
    tree_size: u64,
    version: u64,
) -> Result<(Digest, Vec<Digest>), SyncError> {
    let root_art = artifact_from_json(&Value::String(root_hash.to_owned()))?;
    let size_art = artifact_from_json(&serde_json::Value::from(tree_size))?;
    let ver_art = artifact_from_json(&serde_json::Value::from(version))?;

    let first = read_artifacts(
        [
            (Some(&root_art), "rootHash"),
            (Some(&size_art), "treeSize"),
            (Some(&ver_art), "version"),
        ],
        |[root_js, size_js, ver_js]| {
            resolve_history_index_proof(&IndexProofInput {
                root_hash: root_js,
                tree_size: size_js,
                version: ver_js,
                nodes: None,
            })
            .unwrap_or_else(|e| {
                Err(KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    format!("malformed history proof request: {}", e.0),
                ))
            })
        },
    )??;

    match first {
        IndexProofStep::Proof { leaf, audit_path } => Ok((leaf, audit_path)),
        IndexProofStep::Path(directions) => {
            let mut node_values = Vec::with_capacity(directions.len());
            let mut cur_hash = Some(root_hash.to_owned());
            for goes_right in directions {
                let Some(lookup) = cur_hash.take() else {
                    node_values.push(Value::Null);
                    continue;
                };
                let map = read_principal_history_proof_nodes(
                    storage,
                    scope_id,
                    std::slice::from_ref(&lookup),
                )?;
                if let Some(node) = map.get(&lookup) {
                    cur_hash = Some(if goes_right {
                        node.right_hash.clone()
                    } else {
                        node.left_hash.clone()
                    });
                    node_values.push(crate::json_obj! {
                                            "hash": &node.hash,
                                            "leftHash": &node.left_hash,
                                            "rightHash": &node.right_hash,
                    });
                } else {
                    node_values.push(Value::Null);
                }
            }
            let nodes_art = artifact_from_json(&Value::Array(node_values))?;
            let step = read_artifacts(
                [
                    (Some(&root_art), "rootHash"),
                    (Some(&size_art), "treeSize"),
                    (Some(&ver_art), "version"),
                    (Some(&nodes_art), "nodes"),
                ],
                |[root_js, size_js, ver_js, nodes_js]| {
                    let node_vec: Vec<JsValue<'_>> = nodes_js
                        .as_array()
                        .map(|arr| arr.iter().collect())
                        .unwrap_or_default();
                    resolve_history_index_proof(&IndexProofInput {
                        root_hash: root_js,
                        tree_size: size_js,
                        version: ver_js,
                        nodes: Some(&node_vec),
                    })
                    .unwrap_or_else(|e| {
                        Err(KeyingRefusal::verification(
                            KeyingVerificationCode::InvalidShape,
                            format!("malformed history proof nodes: {}", e.0),
                        ))
                    })
                },
            )??;
            match step {
                IndexProofStep::Proof { leaf, audit_path } => Ok((leaf, audit_path)),
                IndexProofStep::Path(_) => {
                    Err(SyncError::protocol("incomplete Merkle proof resolution"))
                }
            }
        }
    }
}
