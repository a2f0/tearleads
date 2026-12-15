//! Explicit deletion cascade vs unsigned discovery quarantine for containers.
//!
//! Aligned with `formal/tla/container-keying/ContainerTombstoneRecovery.tla`:
//! - [`quarantine_containers_discovery`] handles unsigned listing tombstones
//!   and unsigned `404 container_not_found` responses: it fences every removed
//!   container and every cached descendant with [`TombstoneReason::AccessRevoked`]
//!   (`LateProofNeverRestores`) while retaining `local_intents`, `documents`
//!   metadata rows (`LocalWorkSurvives`), and `container_restoration` receipts.
//!   Pure descendants (not themselves explicit removal roots) also receive a
//!   generation-bound `container_quarantine_parent` marker binding
//!   `(<descendant_gen>:<parent_gen>, <parent_id>)` so only a verified
//!   restoration of that exact parent quarantine generation may unblock them.
//! - [`delete_containers_cascade`] handles explicit user-authorized container
//!   deletions, removing `container.create` / `container.move` intents too.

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

const MAX_INLINE_PRESERVED_BINDS: usize = 500;

fn collect_quarantine_subtree_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    root_id: &str,
    effective_preserved: &[&str],
) -> Result<Vec<(String, Option<String>)>, RepoError> {
    if effective_preserved.len() <= MAX_INLINE_PRESERVED_BINDS {
        let mut bindings = Vec::with_capacity(1 + effective_preserved.len());
        bindings.push(SqlValue::Text(root_id.to_owned()));
        let sql = if effective_preserved.is_empty() {
            r#"WITH RECURSIVE subtree(id, fenced_by) AS (
                 SELECT ?1, NULL
                 UNION
                 SELECT c.id, s.id FROM "containers" c JOIN subtree s ON c.parent_id = s.id
               )
               SELECT id, fenced_by FROM subtree"#
                .to_owned()
        } else {
            let mut placeholders = Vec::with_capacity(effective_preserved.len());
            for (idx, id) in effective_preserved.iter().enumerate() {
                placeholders.push(format!("?{}", idx + 2));
                bindings.push(SqlValue::Text((*id).to_owned()));
            }
            format!(
                r#"WITH RECURSIVE subtree(id, fenced_by) AS (
                     SELECT ?1, NULL
                     UNION
                     SELECT c.id, s.id FROM "containers" c
                     JOIN subtree s ON c.parent_id = s.id
                     WHERE c.id NOT IN ({})
                   )
                   SELECT id, fenced_by FROM subtree"#,
                placeholders.join(", ")
            )
        };
        let res = exec_sql(tx, &sql, bindings)?;
        let mut out = Vec::with_capacity(res.rows.len());
        for row in &res.rows {
            out.push((
                req_text(row, "containers", "id")?,
                opt_text(row, "containers", "fenced_by")?,
            ));
        }
        return Ok(out);
    }

    // Defensive level-batched fallback when a page carries more than
    // `MAX_INLINE_PRESERVED_BINDS` preserved IDs so SQLite bind limits are never exceeded.
    let preserved_set: BTreeSet<&str> = effective_preserved.iter().copied().collect();
    let mut visited = BTreeSet::from([root_id.to_owned()]);
    let mut out = vec![(root_id.to_owned(), None)];
    let mut frontier = vec![root_id.to_owned()];
    while !frontier.is_empty() {
        let mut next_frontier = Vec::new();
        for chunk in frontier.chunks(MAX_INLINE_PRESERVED_BINDS) {
            let placeholders = (1..=chunk.len())
                .map(|i| format!("?{i}"))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                r#"SELECT id, parent_id FROM "containers" WHERE parent_id IN ({placeholders})"#
            );
            let bindings: Vec<SqlValue> = chunk.iter().cloned().map(SqlValue::Text).collect();
            let res = exec_sql(tx, &sql, bindings)?;
            for row in &res.rows {
                let cid = req_text(row, "containers", "id")?;
                let pid = opt_text(row, "containers", "parent_id")?;
                if !preserved_set.contains(cid.as_str()) && visited.insert(cid.clone()) {
                    out.push((cid.clone(), pid));
                    next_frontier.push(cid);
                }
            }
        }
        frontier = next_frontier;
    }
    Ok(out)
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
}

/// Variant of [`quarantine_containers_discovery`] that stops descendant
/// cascades at any container ID present in `preserved_ids` (such as live
/// containers returned alongside an ancestor's tombstone on the same discovery
/// page) unless that container is also explicitly named in `removals`.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn quarantine_containers_discovery_preserving<S: StoragePort + ?Sized>(
    storage: &mut S,
    removals: &[(&str, &str)],
    preserved_ids: &BTreeSet<String>,
) -> Result<Vec<String>, RepoError> {
    if removals.is_empty() {
        return Ok(Vec::new());
    }
    let explicit_roots: BTreeSet<String> =
        tearleads_core::canonical::collect_btree_set(removals.iter().map(|&(id, _)| id.to_owned()));
    let effective_preserved: Vec<&str> = preserved_ids
        .iter()
        .map(String::as_str)
        .filter(|id| !explicit_roots.contains(*id))
        .collect();
    run_in_savepoint(storage, "quarantine_containers_discovery", |tx| {
        let mut seen = BTreeSet::new();
        let mut entries: Vec<(String, Option<String>, &str)> = Vec::new();
        for &(root_id, updated_at) in removals {
            for (cid, fenced_by) in
                collect_quarantine_subtree_rows(tx, root_id, &effective_preserved)?
            {
                if seen.insert(cid.clone()) {
                    let parent_link = if explicit_roots.contains(cid.as_str()) {
                        None
                    } else {
                        fenced_by
                    };
                    entries.push((cid, parent_link, updated_at));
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
        let _ = recompute_documents_effective_access_for_server_ids(tx, &affected_doc_refs)?;
        Ok(quarantined)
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
/// (`pending`) or `container.move` (`pending` / `blocked`) intent whose optimistic
/// local `parent_id` and `local_updated_at` must not be reverted by inbound
/// remote discovery hydration.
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
             AND (
               (lane = 'container.create' AND sync_status = 'pending')
               OR (lane = 'container.move' AND sync_status IN ('pending', 'blocked'))
             )
           LIMIT 1"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    Ok(!res.rows.is_empty())
}
