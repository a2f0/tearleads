//! Repositories for `principal_history_entries`, `principal_history_nodes`,
//! `principal_history_prefixes`, `principal_history_stages`, and
//! `principal_key_envelope_archive`.

use tearleads_core::canonical::{StringMap, StringSet};

use crate::ports::{SqlValue, StoragePort};

pub use super::organization_directories::{
    OrganizationPolicyDirectoryRow, max_cached_organization_directory_version,
    read_organization_policy_directories_range, write_organization_policy_directories,
};
pub use super::principal_history_retention::{
    COMPLETED_STAGE_LIMIT, INCOMPLETE_STAGE_LIMIT, MAX_RECLAIMED_HISTORY_NODES,
};
use super::principal_history_retention::{
    load_nodes_by_hashes, reclaim_nodes_in_tx, upsert_node_row,
};
pub use super::principal_history_stages::{
    discard_principal_history_prefix, discard_principal_history_stage,
    get_principal_history_prefix, get_principal_history_stage, save_principal_history_prefix,
    save_principal_history_stage,
};
pub use super::principal_history_types::{
    KeyEnvelopeCandidate, PrincipalHistoryEntry, PrincipalHistoryNode, PrincipalHistoryPrefix,
    PrincipalHistoryProofNode, PrincipalHistoryRootDelta, PrincipalHistoryStage,
    PrincipalKeyEnvelopeArchiveRow,
};
pub use super::principal_key_archive::{
    clear_org_principal_history_and_archive, clear_principal_policy_caches,
    find_newest_archived_envelopes_by_fingerprint, select_key_envelope_candidates_for_fingerprint,
    upsert_principal_key_envelope_archive,
};
use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, req_i64, req_text, run_in_savepoint,
};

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
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "principal_history_entries"
                     (scope_id, organization_id, leaf_hash, identity_bundle_format, entry_json)
                   VALUES (?1, ?2, ?3, ?4, ?5)
                   ON CONFLICT (scope_id, leaf_hash) DO UPDATE SET
                     organization_id = excluded.organization_id,
                     identity_bundle_format = excluded.identity_bundle_format,
                     entry_json = excluded.entry_json"#,
                vec![
                    SqlValue::Text(entry.scope_id.clone()),
                    SqlValue::Text(entry.organization_id.clone()),
                    SqlValue::Text(entry.leaf_hash.clone()),
                    SqlValue::Integer(entry.identity_bundle_format),
                    SqlValue::Text(entry.entry_json.clone()),
                ],
            )?;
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
    let table = "principal_history_entries";
    let mut out = StringMap::new();
    for chunk in leaf_hashes.chunks(SQLITE_IN_BATCH_SIZE) {
        let ph = in_placeholders(2, chunk.len());
        let mut bindings = Vec::with_capacity(1 + chunk.len());
        bindings.push(SqlValue::Text(scope_id.to_owned()));
        for h in chunk {
            bindings.push(SqlValue::Text(h.clone()));
        }
        let res = exec_sql(
            storage,
            &format!(
                r#"SELECT scope_id, organization_id, leaf_hash, identity_bundle_format, entry_json
                   FROM "principal_history_entries"
                   WHERE scope_id = ?1 AND leaf_hash IN ({ph})"#
            ),
            bindings,
        )?;
        for row in &res.rows {
            let leaf_hash = req_text(row, table, "leaf_hash")?;
            out.insert(
                leaf_hash.clone(),
                PrincipalHistoryEntry {
                    scope_id: req_text(row, table, "scope_id")?,
                    organization_id: req_text(row, table, "organization_id")?,
                    leaf_hash,
                    identity_bundle_format: req_i64(row, table, "identity_bundle_format")?,
                    entry_json: req_text(row, table, "entry_json")?,
                },
            );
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
    for chunk in hashes.chunks(SQLITE_IN_BATCH_SIZE) {
        let ph = in_placeholders(2, chunk.len());
        let mut bindings = Vec::with_capacity(1 + chunk.len());
        bindings.push(SqlValue::Text(scope_id.to_owned()));
        for h in chunk {
            bindings.push(SqlValue::Text(h.clone()));
        }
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

/// Runs one bounded reclamation pass over `principal_history_nodes`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn reclaim_principal_history_nodes<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope_id: &str,
    organization_id: &str,
) -> Result<usize, RepoError> {
    run_in_savepoint(storage, "reclaim_history_nodes", |tx| {
        reclaim_nodes_in_tx(tx, scope_id, organization_id)
    })
}
