//! Merkle inclusion-proof resolution and entry verification against persisted
//! `principal_history_entries` and `principal_history_nodes`.

use std::collections::BTreeMap;

use serde_json::{Map, Value};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::principal_history::{
    get_principal_history_prefix, read_principal_history_entries,
    read_principal_history_proof_nodes,
};
use tearleads_core::canonical::collect_btree_map;
use tearleads_core::keying::principal::history::{
    HistoryReferencesInput, IndexProofInput, IndexProofStep, resolve_history_index_proof,
    verify_history_references,
};
use tearleads_core::keying::{
    JsValue, KeyingRefusal, KeyingVerificationCode, read_artifact, read_artifacts,
};
use tearleads_core::transparency::{Digest, digest_from_hex};
use tearleads_proto::v1::ArtifactJson;

use super::policy_history::parse::parse_head_from_state;
use super::policy_history::{VerifiedPrincipalHistorySummary, principal_history_scope_id};
use super::policy_types::PrincipalHeadRef;
use super::wire::req_obj;
use crate::sync::{SyncError, artifact_from_json, hex_lower};

const MAX_SAFE_TREE_SIZE: u64 = (1_u64 << 53) - 1;

/// One cryptographically verified history entry sourced strictly from a
/// [`VerifiedPrincipalHistorySummary`] or a Merkle-inclusion-proof verified
/// entry from storage.
#[derive(Debug, Clone)]
#[repr(transparent)]
pub(super) struct VerifiedPageEntry(Value);

impl VerifiedPageEntry {
    pub(super) fn load_verified<S: StoragePort + ?Sized>(
        storage: &mut S,
        reference: &PrincipalHeadRef,
        expected_root_hash: Option<&str>,
        expected_tree_size: Option<u64>,
    ) -> Result<Self, SyncError> {
        load_verified_principal_history_entry(
            storage,
            reference,
            expected_root_hash,
            expected_tree_size,
        )
        .map(Self)
    }

    pub(super) fn from_summary_head(summary: &VerifiedPrincipalHistorySummary) -> Option<Self> {
        summary.entries.last().cloned().map(Self)
    }

    pub(super) fn from_summary_version(
        summary: &VerifiedPrincipalHistorySummary,
        version: u64,
    ) -> Result<Self, SyncError> {
        usize::try_from(version.saturating_sub(1))
            .ok()
            .filter(|_| version > 0)
            .and_then(|index| summary.entries.get(index))
            .filter(|entry| {
                entry.pointer("/state/version").and_then(Value::as_u64) == Some(version)
            })
            .cloned()
            .map(Self)
            .ok_or_else(|| SyncError::protocol("policy history is missing a version"))
    }

    pub(super) fn extract_from_summary(
        summary: VerifiedPrincipalHistorySummary,
        heads: &[PrincipalHeadRef],
    ) -> Option<BTreeMap<String, Self>> {
        let mut entries: BTreeMap<String, Self> =
            collect_btree_map(summary.entries.into_iter().filter_map(|entry| {
                let hash = entry.pointer("/state/stateHash")?.as_str()?.to_owned();
                Some((hash, Self(entry)))
            }));
        let mut found = BTreeMap::new();
        for head in heads {
            let (hash, entry) = entries.remove_entry(&head.state_hash)?;
            let _ = found.insert(hash, entry);
        }
        Some(found)
    }

    pub(super) fn state(&self) -> Option<&Value> {
        self.0.get("state")
    }

    pub(super) fn state_hash(&self) -> Option<&str> {
        self.0.pointer("/state/stateHash").and_then(Value::as_str)
    }

    pub(super) fn version(&self) -> Option<u64> {
        self.0.pointer("/state/version").and_then(Value::as_u64)
    }

    pub(super) fn head(&self) -> Result<PrincipalHeadRef, SyncError> {
        let state = self
            .state()
            .ok_or_else(|| SyncError::protocol("verified history entry missing state"))?;
        parse_head_from_state(state)
    }

    pub(super) fn as_object(&self, ctx: &str) -> Result<&Map<String, Value>, SyncError> {
        req_obj(&self.0, ctx)
    }
}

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
    let index = [
        artifact_from_json(&Value::String(root_hash.to_owned()))?,
        artifact_from_json(&Value::from(tree_size))?,
        artifact_from_json(&Value::from(version))?,
    ];
    match resolve_proof_step(&index, None)? {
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
            match resolve_proof_step(&index, Some(node_values))? {
                IndexProofStep::Proof { leaf, audit_path } => Ok((leaf, audit_path)),
                IndexProofStep::Path(_) => {
                    Err(SyncError::protocol("incomplete Merkle proof resolution"))
                }
            }
        }
    }
}

/// The next step to the proof of a version in an index of `[root hash, tree size, version]`:
/// the directions to the nodes on the way, or the proof once their `nodes` are given.
fn resolve_proof_step(
    [root_hash, tree_size, version]: &[ArtifactJson; 3],
    nodes: Option<Vec<Value>>,
) -> Result<IndexProofStep, SyncError> {
    let given = nodes.is_some();
    let nodes = artifact_from_json(&Value::Array(nodes.unwrap_or_default()))?;
    let step = read_artifacts(
        [
            (Some(root_hash), "rootHash"),
            (Some(tree_size), "treeSize"),
            (Some(version), "version"),
            (Some(&nodes), "nodes"),
        ],
        |[root_hash, tree_size, version, nodes]| {
            let nodes: Vec<JsValue<'_>> = nodes
                .as_array()
                .map(|arr| arr.iter().collect())
                .unwrap_or_default();
            resolve_history_index_proof(&IndexProofInput {
                root_hash,
                tree_size,
                version,
                nodes: given.then_some(nodes.as_slice()),
            })
            .unwrap_or_else(|e| {
                let what = if given { "nodes" } else { "request" };
                Err(KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    format!("malformed history proof {what}: {}", e.0),
                ))
            })
        },
    )??;
    Ok(step)
}
