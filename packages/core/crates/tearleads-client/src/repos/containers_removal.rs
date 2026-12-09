//! Explicit deletion cascade vs unsigned discovery quarantine for containers.
//!
//! Aligned with `formal/tla/container-keying/ContainerTombstoneRecovery.tla`:
//! - [`quarantine_containers_discovery`] handles unsigned listing tombstones
//!   and unsigned `404 container_not_found` responses: it fences every removed
//!   container and every cached descendant with [`TombstoneReason::AccessRevoked`]
//!   (`LateProofNeverRestores`) while retaining `local_intents`, `documents`
//!   metadata rows (`LocalWorkSurvives`), and `container_restoration` receipts.
//! - [`delete_containers_cascade`] handles explicit user-authorized container
//!   deletions, removing `container.create` / `container.move` intents too.

use std::collections::BTreeSet;

use crate::ports::{SqlValue, StoragePort};

use super::containers::{TombstoneReason, record_container_tombstone};
use super::{RepoError, exec_sql, req_text, run_in_savepoint};

/// Quarantines containers named by an unsigned discovery hint (parent-lane
/// tombstone or unsigned `404 container_not_found`) alongside all cached
/// descendants inside one savepoint (`ContainerTombstoneRecovery.tla`).
///
/// Enforces:
/// - `LateProofNeverRestores`: every removed container AND every cached
///   descendant receives a [`TombstoneReason::AccessRevoked`] hydration fence
///   (preserving any pre-existing explicit [`TombstoneReason::Deleted`] fence).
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
    if removals.is_empty() {
        return Ok(Vec::new());
    }
    run_in_savepoint(storage, "quarantine_containers_discovery", |tx| {
        let mut seen = BTreeSet::new();
        let mut quarantined = Vec::new();
        for &(root_id, updated_at) in removals {
            // `UNION` (rather than `UNION ALL`) deduplicates visited container
            // IDs in SQLite so traversal always terminates even on cyclic
            // `parent_id` graphs from a hostile or buggy server.
            let subtree_res = exec_sql(
                tx,
                r#"WITH RECURSIVE subtree(id) AS (
                     SELECT ?1
                     UNION
                     SELECT c.id FROM "containers" c JOIN subtree s ON c.parent_id = s.id
                   )
                   SELECT id FROM subtree"#,
                vec![SqlValue::Text(root_id.to_owned())],
            )?;
            for row in &subtree_res.rows {
                let cid = req_text(row, "containers", "id")?;
                let _ = record_container_tombstone(
                    tx,
                    &cid,
                    TombstoneReason::AccessRevoked,
                    updated_at,
                )?;
                if seen.insert(cid.clone()) {
                    quarantined.push(cid);
                }
            }
        }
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
        Ok(quarantined)
    })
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
               WHERE lane_kind IN ('container_documents', 'container_restoration') AND lane_id = ?1"#,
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
        Ok(())
    })
}
