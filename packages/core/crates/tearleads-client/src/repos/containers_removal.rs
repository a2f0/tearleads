//! Explicit deletion cascade vs unsigned discovery quarantine for containers.
//!
//! Aligned with `formal/tla/container-keying/ContainerTombstoneRecovery.tla`:
//! - [`quarantine_containers_discovery`] fences removed containers and cached
//!   descendants with [`TombstoneReason::AccessRevoked`] (`LateProofNeverRestores`)
//!   while retaining `local_intents`, `documents` metadata (`LocalWorkSurvives`),
//!   and `container_restoration` receipts; pure descendants also record a
//!   generation-bound `container_quarantine_parent` marker.
//! - [`delete_containers_cascade`] handles explicit deletions, removing intents too.

use std::collections::BTreeSet;

use tearleads_core::canonical::StringMap;

use crate::ports::{SqlValue, StoragePort};

use super::container_access::{
    list_document_ids_linked_to_containers, recompute_documents_effective_access_for_server_ids,
};
use super::containers::{TombstoneReason, record_container_tombstone};
use super::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, delete_container_sync_watermark,
    save_container_sync_watermark,
};
use super::{RepoError, exec_sql, opt_text, req_text, run_in_savepoint};

/// Result of a discovery-quarantine savepoint (`quarantine_containers_discovery_preserving`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DiscoveryQuarantineOutcome {
    /// All quarantined container IDs (explicit removal roots + fenced descendants).
    pub quarantined_ids: Vec<String>,
    /// Pre-deletion `(container_id, organization_id)` captured before `containers` deletion.
    pub quarantined_orgs: Vec<(String, String)>,
    /// `(container_id, root_id)` mapping each quarantined row to its removal root.
    pub quarantined_by_root: Vec<(String, String)>,
    /// Count of linked `documents` rows whose `effective_access_level` was recomputed.
    pub updated_document_count: usize,
}

struct QuarantineSubtreeRow {
    id: String,
    fenced_by: Option<String>,
    org_id: Option<String>,
}

fn collect_quarantine_subtree_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    root_id: &str,
    effective_preserved: &[&str],
) -> Result<Vec<QuarantineSubtreeRow>, RepoError> {
    let res = exec_sql(
        tx,
        r#"WITH RECURSIVE subtree(id, fenced_by) AS (
             SELECT ?1, NULL
             UNION
             SELECT c.id, s.id FROM "containers" c JOIN subtree s ON c.parent_id = s.id
           )
           SELECT s.id, s.fenced_by, c.organization_id
           FROM subtree s
           LEFT JOIN "containers" c ON c.id = s.id"#,
        vec![SqlValue::Text(root_id.to_owned())],
    )?;
    let mut rows = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        rows.push(QuarantineSubtreeRow {
            id: req_text(row, "containers", "id")?,
            fenced_by: opt_text(row, "containers", "fenced_by")?,
            org_id: opt_text(row, "containers", "organization_id")?,
        });
    }
    if effective_preserved.is_empty() {
        return Ok(rows);
    }
    // Prune preserved containers and their subtrees in Rust so large root sets
    // never exceed SQLite's bind-variable limit (`SQLITE_MAX_VARIABLE_NUMBER`).
    let mut children_edges: Vec<(&str, usize)> = rows
        .iter()
        .enumerate()
        .filter_map(|(i, row)| row.fenced_by.as_deref().map(|p| (p, i)))
        .collect();
    children_edges.sort_unstable_by(|a, b| a.0.cmp(b.0));

    let mut visited = vec![false; rows.len()];
    let mut kept: Vec<QuarantineSubtreeRow> = Vec::with_capacity(rows.len());
    let mut frontier: Vec<String> = vec![root_id.to_owned()];
    let root_org = rows
        .iter()
        .enumerate()
        .find(|(_, row)| row.id == root_id)
        .and_then(|(root_idx, row)| {
            if let Some(slot) = visited.get_mut(root_idx) {
                *slot = true;
            }
            row.org_id.clone()
        });
    kept.push(QuarantineSubtreeRow {
        id: root_id.to_owned(),
        fenced_by: None,
        org_id: root_org,
    });
    let mut cursor = 0;
    while let Some(parent_id) = frontier.get(cursor).cloned() {
        cursor += 1;
        let start = children_edges.partition_point(|&(p, _)| p < parent_id.as_str());
        for &(p, child_idx) in children_edges.get(start..).unwrap_or_default() {
            if p != parent_id.as_str() {
                break;
            }
            if visited.get(child_idx).copied().unwrap_or(true) {
                continue;
            }
            let Some(row) = rows.get(child_idx) else {
                continue;
            };
            if effective_preserved.binary_search(&row.id.as_str()).is_ok() {
                continue;
            }
            if let Some(slot) = visited.get_mut(child_idx) {
                *slot = true;
            }
            kept.push(QuarantineSubtreeRow {
                id: row.id.clone(),
                fenced_by: Some(parent_id.clone()),
                org_id: row.org_id.clone(),
            });
            frontier.push(row.id.clone());
        }
    }
    Ok(kept)
}

/// Quarantines containers named by an unsigned discovery hint (parent-lane
/// tombstone or unsigned `404 container_not_found`) alongside all cached
/// descendants inside one savepoint (`ContainerTombstoneRecovery.tla`).
///
/// Enforces:
/// - `LateProofNeverRestores`: every removed container AND every cached
///   descendant receives a [`TombstoneReason::AccessRevoked`] hydration fence
///   (preserving any pre-existing explicit [`TombstoneReason::Deleted`] fence).
///   Direct removal roots clear any prior `QuarantineParent` marker; pure
///   descendants record a single-use generation-bound `QuarantineParent` marker.
/// - `LocalWorkSurvives`: `local_intents`, `documents` metadata rows, and
///   `container_restoration` watermark receipts are strictly preserved.
///
/// Returns every quarantined container ID (roots + fenced descendants).
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn quarantine_containers_discovery<S: StoragePort + ?Sized>(
    storage: &mut S,
    removals: &[(&str, &str)],
) -> Result<Vec<String>, RepoError> {
    quarantine_containers_discovery_preserving(storage, removals, &BTreeSet::new())
        .map(|out| out.quarantined_ids)
}

/// Variant of [`quarantine_containers_discovery`] that stops descendant
/// cascades at any container ID present in `preserved_ids` (such as live
/// containers returned alongside an ancestor's tombstone on the same discovery
/// page or paired sweep) unless that container is also explicitly named in
/// `removals`.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn quarantine_containers_discovery_preserving<S: StoragePort + ?Sized>(
    storage: &mut S,
    removals: &[(&str, &str)],
    preserved_ids: &BTreeSet<String>,
) -> Result<DiscoveryQuarantineOutcome, RepoError> {
    if removals.is_empty() {
        return Ok(DiscoveryQuarantineOutcome::default());
    }
    let explicit_roots: BTreeSet<String> =
        tearleads_core::canonical::collect_btree_set(removals.iter().map(|&(id, _)| id.to_owned()));
    // `preserved_ids` is a `BTreeSet<String>`, so iterating produces sorted `&str` slices.
    let effective_preserved: Vec<&str> = preserved_ids
        .iter()
        .map(String::as_str)
        .filter(|id| !explicit_roots.contains(*id))
        .collect();
    run_in_savepoint(storage, "quarantine_containers_discovery", |tx| {
        let mut seen = BTreeSet::new();
        let mut entries: Vec<(String, Option<String>, &str)> = Vec::new();
        let mut quarantined_orgs: Vec<(String, String)> = Vec::new();
        let mut quarantined_by_root: Vec<(String, String)> = Vec::new();
        for &(root_id, updated_at) in removals {
            for row in collect_quarantine_subtree_rows(tx, root_id, &effective_preserved)? {
                if seen.insert(row.id.clone()) {
                    if let Some(org) = row.org_id.filter(|s| !s.is_empty()) {
                        quarantined_orgs.push((row.id.clone(), org));
                    }
                    quarantined_by_root.push((row.id.clone(), root_id.to_owned()));
                    let parent_link = if explicit_roots.contains(row.id.as_str()) {
                        None
                    } else {
                        row.fenced_by
                    };
                    entries.push((row.id, parent_link, updated_at));
                }
            }
        }
        record_quarantine_tombstones_and_markers(tx, &entries)?;
        let quarantined: Vec<String> = entries.into_iter().map(|(cid, _, _)| cid).collect();
        let quarantined_refs: Vec<&str> = quarantined.iter().map(String::as_str).collect();
        let affected_doc_ids = list_document_ids_linked_to_containers(tx, &quarantined_refs)?;
        let id_rows: Vec<Vec<SqlValue>> = quarantined
            .iter()
            .map(|id| vec![SqlValue::Text(id.clone())])
            .collect();
        let parent_rows: Vec<Vec<SqlValue>> = quarantined
            .iter()
            .map(|id| vec![SqlValue::Text(format!("parent:{id}"))])
            .collect();
        let _ = tx.exec_many(r#"DELETE FROM "containers" WHERE id = ?1"#, &id_rows)?;
        let _ = tx.exec_many(
            r#"DELETE FROM "container_sync_watermarks"
               WHERE lane_kind = 'container_parent' AND lane_id = ?1"#,
            &parent_rows,
        )?;
        // Intentionally preserve `container_restoration` watermark receipts so
        // stale/replayed `restorationId` listings cannot clear a newer fence.
        let _ = tx.exec_many(
            r#"DELETE FROM "container_sync_watermarks"
               WHERE lane_kind = 'container_documents' AND lane_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"DELETE FROM "document_lane_revalidations" WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"DELETE FROM "document_container_projection" WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let affected_doc_refs: Vec<&str> = affected_doc_ids.iter().map(String::as_str).collect();
        let updated_document_count =
            recompute_documents_effective_access_for_server_ids(tx, &affected_doc_refs)?;
        Ok(DiscoveryQuarantineOutcome {
            quarantined_ids: quarantined,
            quarantined_orgs,
            quarantined_by_root,
            updated_document_count,
        })
    })
}

fn record_quarantine_tombstones_and_markers<S: StoragePort + ?Sized>(
    tx: &mut S,
    entries: &[(String, Option<String>, &str)],
) -> Result<(), RepoError> {
    let mut gen_by_id: StringMap<i64> = StringMap::new();
    for (cid, _, updated_at) in entries {
        let tomb = record_container_tombstone(tx, cid, TombstoneReason::AccessRevoked, updated_at)?;
        let _ = gen_by_id.insert(cid.clone(), tomb.generation);
    }
    for (cid, parent_link, updated_at) in entries {
        let marker_lane = ContainerSyncLane::QuarantineParent(cid.clone());
        if let Some(pid) = parent_link.as_deref()
            && let (Some(&c_gen), Some(&p_gen)) = (gen_by_id.get(cid.as_str()), gen_by_id.get(pid))
        {
            let _ = save_container_sync_watermark(
                tx,
                &marker_lane,
                &ContainerSyncWatermark {
                    watermark_updated_at: format!("{c_gen}:{p_gen}"),
                    watermark_id: pid.to_owned(),
                    updated_at: (*updated_at).to_owned(),
                },
                None,
            )?;
        } else {
            let _ = delete_container_sync_watermark(tx, &marker_lane)?;
        }
    }
    Ok(())
}

/// Atomically deletes containers alongside their container-lane `local_intents`
/// (`container.create` and `container.move`), sync watermarks, owed lane
/// revalidations, and document-container projection links inside one savepoint.
///
/// Reserved for explicit user-authorized container deletions. Unsigned
/// discovery removals MUST call [`quarantine_containers_discovery`] instead.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn delete_containers_cascade<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_ids: &[&str],
) -> Result<(), RepoError> {
    if container_ids.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "delete_containers_cascade", |tx| {
        let affected_doc_ids = list_document_ids_linked_to_containers(tx, container_ids)?;
        let id_rows: Vec<Vec<SqlValue>> = container_ids
            .iter()
            .map(|id| vec![SqlValue::Text((*id).to_owned())])
            .collect();
        let parent_rows: Vec<Vec<SqlValue>> = container_ids
            .iter()
            .map(|id| vec![SqlValue::Text(format!("parent:{id}"))])
            .collect();
        let _ = tx.exec_many(
            r#"DELETE FROM "local_intents"
               WHERE lane IN ('container.create', 'container.move') AND subject_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(r#"DELETE FROM "containers" WHERE id = ?1"#, &id_rows)?;
        let _ = tx.exec_many(
            r#"DELETE FROM "container_sync_watermarks"
               WHERE lane_kind = 'container_parent' AND lane_id = ?1"#,
            &parent_rows,
        )?;
        let _ = tx.exec_many(
            r#"DELETE FROM "container_sync_watermarks"
               WHERE lane_kind IN (
                 'container_documents', 'container_restoration', 'container_quarantine_parent'
               ) AND lane_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"DELETE FROM "document_lane_revalidations" WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"DELETE FROM "document_container_projection" WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"UPDATE "document_projection"
               SET container_id = (
                 SELECT container_id FROM "document_container_projection"
                 WHERE document_id = "document_projection".local_id
                 ORDER BY container_id ASC LIMIT 1
               )
               WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"UPDATE "contact_projection"
               SET container_id = (
                 SELECT container_id FROM "document_container_projection"
                 WHERE document_id = "contact_projection".local_id
                 ORDER BY container_id ASC LIMIT 1
               )
               WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let affected_doc_refs: Vec<&str> = affected_doc_ids.iter().map(String::as_str).collect();
        let _ = recompute_documents_effective_access_for_server_ids(tx, &affected_doc_refs)?;
        Ok(())
    })
}

/// Counts pending `local_intents` rows targeting or moving `container_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn count_pending_container_intents<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<u64, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT COUNT(*) AS cnt FROM "local_intents"
           WHERE sync_status = 'pending'
             AND (subject_id = ?1 OR target_container_id = ?1 OR source_container_id = ?1)"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    let count = res
        .rows
        .first()
        .map_or(Ok(0_i64), |row| super::req_i64(row, "local_intents", "cnt"))?;
    Ok(u64::try_from(count).unwrap_or(0))
}

/// Returns `true` when `container_id` owns an unsynced local `container.create`
/// or `container.move` intent (`sync_status <> 'synced'`, including `pending`,
/// `blocked`, `denied`, and `unavailable`) whose optimistic local `parent_id`
/// and `local_updated_at` must not be reverted by inbound remote discovery
/// hydration.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn has_unsynced_container_structural_intent<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 1 FROM "local_intents"
           WHERE subject_id = ?1
             AND lane IN ('container.create', 'container.move')
             AND sync_status <> 'synced'
           LIMIT 1"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    Ok(!res.rows.is_empty())
}

/// Returns `Some(source_container_id)` when `container_id` owns an unsynced
/// `container.move` intent (`sync_status <> 'synced'`), or `None` otherwise.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn get_unsynced_container_move_source<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<Option<String>>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT source_container_id FROM "local_intents"
           WHERE lane = 'container.move'
             AND subject_id = ?1
             AND sync_status <> 'synced'
           LIMIT 1"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    Ok(Some(super::opt_text(
        row,
        "local_intents",
        "source_container_id",
    )?))
}

/// Updates `source_container_id` on an unsynced `container.move` intent for
/// `container_id` when remote discovery reports a newer server-accepted parent,
/// returning `true` when a row was modified.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn update_unsynced_container_move_source<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    server_parent_id: Option<&str>,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"UPDATE "local_intents"
           SET source_container_id = ?2
           WHERE lane = 'container.move'
             AND subject_id = ?1
             AND sync_status <> 'synced'
             AND source_container_id IS NOT ?2"#,
        vec![
            SqlValue::Text(container_id.to_owned()),
            super::opt_text_bind(server_parent_id),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Lists `(subject_id, source_container_id)` for every unsynced `container.move`
/// intent (`sync_status <> 'synced'`, including `pending`, `blocked`, `denied`,
/// and `unavailable`) in `local_intents`, taking the earliest move per subject
/// so local effective-access derivation uses the server-accepted parent instead
/// of an optimistic local move target.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn list_unsynced_container_move_sources<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<(String, Option<String>)>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT subject_id, source_container_id FROM "local_intents"
           WHERE lane = 'container.move' AND sync_status <> 'synced'
           ORDER BY created_at ASC, id ASC"#,
        Vec::new(),
    )?;
    let mut out: Vec<(String, Option<String>)> = Vec::new();
    for row in &res.rows {
        let Some(subject_id) = super::opt_text(row, "local_intents", "subject_id")? else {
            continue;
        };
        if out.iter().any(|(existing, _)| existing == &subject_id) {
            continue;
        }
        let source = super::opt_text(row, "local_intents", "source_container_id")?;
        out.push((subject_id, source));
    }
    Ok(out)
}
