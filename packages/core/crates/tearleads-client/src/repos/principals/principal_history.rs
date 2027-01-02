//! Repositories for `principal_history_entries`, `principal_history_nodes`,
//! `principal_history_prefixes`, `principal_history_stages`, and derived
//! principal cache clearing.

use tearleads_core::canonical::{StringMap, StringSet};

use crate::ports::StoragePort;

pub use super::organization_directories::{
    OrganizationPolicyDirectoryRow, max_cached_organization_directory_version,
    read_organization_policy_directories_range, write_organization_policy_directories,
};
pub use super::principal_history_retention::{
    COMPLETED_STAGE_LIMIT, INCOMPLETE_STAGE_LIMIT, MAX_RECLAIMED_HISTORY_NODES,
};
use super::principal_history_retention::{load_nodes_by_hashes, upsert_node_row};
pub use super::principal_history_stages::{
    get_principal_history_prefix, get_principal_history_stage, save_principal_history_prefix,
    save_principal_history_stage,
};
pub use super::principal_history_types::{
    PrincipalHistoryEntry, PrincipalHistoryNode, PrincipalHistoryPrefix, PrincipalHistoryProofNode,
    PrincipalHistoryRootDelta, PrincipalHistoryStage,
};
pub use super::principal_key_archive::clear_principal_policy_caches;
use super::{
    RepoError, TableRow, WritableRow, exec_sql, in_batches, req_text, run_in_savepoint,
    writable_row,
};

writable_row! { PrincipalHistoryEntry in "principal_history_entries" =>
    scope_id, organization_id, leaf_hash, identity_bundle_format, entry_json
}

/// Batch-upserts `principal_history_entries` (deduplicating repeated `leaf_hash`, last wins).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn write_principal_history_entries<S: StoragePort + ?Sized>(
    storage: &mut S,
    entries: &[PrincipalHistoryEntry],
) -> Result<(), RepoError> {
    if entries.is_empty() {
        return Ok(());
    }
    let mut deduped: StringMap<&PrincipalHistoryEntry> = StringMap::new();
    for entry in entries {
        let _ = deduped.insert(format!("{}\0{}", entry.scope_id, entry.leaf_hash), entry);
    }
    run_in_savepoint(storage, "write_history_entries", |tx| {
        for entry in deduped.values() {
            entry.upsert(tx, "scope_id, leaf_hash")?;
        }
        Ok(())
    })
}

/// Reads `principal_history_entries` for `scope_id` matching `leaf_hashes`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn read_principal_history_entries<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope_id: &str,
    leaf_hashes: &[String],
) -> Result<StringMap<PrincipalHistoryEntry>, RepoError> {
    if leaf_hashes.is_empty() {
        return Ok(StringMap::new());
    }
    let mut out = StringMap::new();
    for (ph, bindings) in in_batches(&[scope_id], leaf_hashes) {
        let clauses = format!("WHERE scope_id = ?1 AND leaf_hash IN ({ph})");
        for entry in PrincipalHistoryEntry::all(storage, &clauses, bindings)? {
            out.insert(entry.leaf_hash.clone(), entry);
        }
    }
    Ok(out)
}

/// Reads stored proof nodes (`left_hash IS NOT NULL AND right_hash IS NOT NULL`)
/// from `principal_history_nodes`, treating refcount placeholders as absent.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn read_principal_history_proof_nodes<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope_id: &str,
    hashes: &[String],
) -> Result<StringMap<PrincipalHistoryProofNode>, RepoError> {
    if hashes.is_empty() {
        return Ok(StringMap::new());
    }
    let table = "principal_history_nodes";
    let mut out = StringMap::new();
    for (ph, bindings) in in_batches(&[scope_id], hashes) {
        let res = exec_sql(
            storage,
            &format!(
                r#"SELECT hash, left_hash, right_hash
                   FROM "principal_history_nodes"
                   WHERE scope_id = ?1
                     AND hash IN ({ph})
                     AND left_hash IS NOT NULL
                     AND right_hash IS NOT NULL"#
            ),
            bindings,
        )?;
        for row in &res.rows {
            let hash = req_text(row, table, "hash")?;
            out.insert(
                hash.clone(),
                PrincipalHistoryProofNode {
                    hash,
                    left_hash: req_text(row, table, "left_hash")?,
                    right_hash: req_text(row, table, "right_hash")?,
                },
            );
        }
    }
    Ok(out)
}

fn load_nodes_with_old_children<S: StoragePort + ?Sized>(
    tx: &mut S,
    scope_id: &str,
    deduped: &StringMap<&PrincipalHistoryProofNode>,
    root_deltas: &[PrincipalHistoryRootDelta],
) -> Result<StringMap<PrincipalHistoryNode>, RepoError> {
    let mut touched: StringSet = StringSet::new();
    for node in deduped.values() {
        touched.insert(node.hash.clone());
        touched.insert(node.left_hash.clone());
        touched.insert(node.right_hash.clone());
    }
    for d in root_deltas {
        if !d.hash.is_empty() && d.delta != 0 {
            touched.insert(d.hash.clone());
        }
    }
    let touched_vec: Vec<String> = touched.into_iter().collect();
    let mut state = load_nodes_by_hashes(tx, scope_id, &touched_vec)?;

    let mut old_children = StringSet::new();
    for (hash, next_node) in deduped {
        if let Some(prev) = state.get(hash)
            && (prev.left_hash.as_deref() != Some(next_node.left_hash.as_str())
                || prev.right_hash.as_deref() != Some(next_node.right_hash.as_str()))
        {
            if let Some(l) = &prev.left_hash
                && !state.contains_key(l)
            {
                old_children.insert(l.clone());
            }
            if let Some(r) = &prev.right_hash
                && !state.contains_key(r)
            {
                old_children.insert(r.clone());
            }
        }
    }
    if !old_children.is_empty() {
        let extra =
            load_nodes_by_hashes(tx, scope_id, &old_children.into_iter().collect::<Vec<_>>())?;
        for (k, v) in extra.into_sorted_vec() {
            let _ = state.insert(k, v);
        }
    }
    Ok(state)
}

/// Writes Merkle proof nodes into `principal_history_nodes` inside a `SAVEPOINT`,
/// replaying child edge refcount deltas and optional folded root deltas.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn write_principal_history_nodes<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope_id: &str,
    organization_id: &str,
    nodes: &[PrincipalHistoryProofNode],
    root_deltas: &[PrincipalHistoryRootDelta],
) -> Result<(), RepoError> {
    if nodes.is_empty() && root_deltas.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "write_history_nodes", |tx| {
        let mut deduped: StringMap<&PrincipalHistoryProofNode> = StringMap::new();
        for node in nodes {
            let _ = deduped.insert(node.hash.clone(), node);
        }
        let mut state = load_nodes_with_old_children(tx, scope_id, &deduped, root_deltas)?;

        let mut dirty = StringSet::new();
        let mut child_deltas: Vec<(String, i64)> = Vec::new();
        for (hash, next_node) in &deduped {
            let prev = state.get(hash).cloned();
            let was_stored = prev
                .as_ref()
                .is_some_and(|p| p.left_hash.is_some() && p.right_hash.is_some());
            let edges_changed = prev.as_ref().is_none_or(|p| {
                p.left_hash.as_deref() != Some(next_node.left_hash.as_str())
                    || p.right_hash.as_deref() != Some(next_node.right_hash.as_str())
            });
            if !edges_changed && was_stored {
                continue;
            }
            if let Some(p) = &prev {
                if let Some(old_l) = &p.left_hash {
                    child_deltas.push((old_l.clone(), -1));
                }
                if let Some(old_r) = &p.right_hash {
                    child_deltas.push((old_r.clone(), -1));
                }
            }
            child_deltas.push((next_node.left_hash.clone(), 1));
            child_deltas.push((next_node.right_hash.clone(), 1));

            let ref_count = prev.as_ref().map_or(0, |p| p.reference_count);
            let managed = prev.as_ref().is_none_or(|p| p.managed || !was_stored);
            state.insert(
                hash.clone(),
                PrincipalHistoryNode {
                    scope_id: scope_id.to_owned(),
                    organization_id: organization_id.to_owned(),
                    hash: hash.clone(),
                    reference_count: ref_count,
                    managed,
                    left_hash: Some(next_node.left_hash.clone()),
                    right_hash: Some(next_node.right_hash.clone()),
                },
            );
            dirty.insert(hash.clone());
        }

        for (child_hash, delta) in child_deltas {
            apply_in_memory_delta(
                &mut state,
                &mut dirty,
                scope_id,
                organization_id,
                &child_hash,
                delta,
            );
        }
        for root_delta in root_deltas {
            if !root_delta.hash.is_empty() && root_delta.delta != 0 {
                apply_in_memory_delta(
                    &mut state,
                    &mut dirty,
                    scope_id,
                    organization_id,
                    &root_delta.hash,
                    root_delta.delta,
                );
            }
        }
        for hash in dirty {
            if let Some(node) = state.get(&hash) {
                upsert_node_row(tx, node)?;
            }
        }
        Ok(())
    })
}

fn apply_in_memory_delta(
    state: &mut StringMap<PrincipalHistoryNode>,
    dirty: &mut StringSet,
    scope_id: &str,
    organization_id: &str,
    hash: &str,
    delta: i64,
) {
    if let Some(existing) = state.get_mut(hash) {
        if delta < 0 && existing.organization_id != organization_id {
            return;
        }
        existing.reference_count = existing.reference_count.saturating_add(delta).max(0);
        dirty.insert(hash.to_owned());
    } else if delta > 0 {
        state.insert(
            hash.to_owned(),
            PrincipalHistoryNode {
                scope_id: scope_id.to_owned(),
                organization_id: organization_id.to_owned(),
                hash: hash.to_owned(),
                reference_count: delta,
                managed: false,
                left_hash: None,
                right_hash: None,
            },
        );
        dirty.insert(hash.to_owned());
    }
}
