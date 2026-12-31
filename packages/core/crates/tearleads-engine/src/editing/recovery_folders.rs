//! Dormant recovery folder queries and revision-gated explicit discard
//! (`folderRecovery.ts` & `containerRecoveryPersistence.ts`).

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::containers::{TombstoneReason, record_container_tombstone};
use tearleads_client::repos::documents::delete_document_local_records;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::tombstone_holds::shown_links_sql;
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::hash::sha256_bytes;

use crate::crdt::encode_base64;
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::sync::{SyncError, hex_lower};

use super::error::EditingError;
use super::local_projection_queries::{
    col_non_empty_str, query_rows, read_container_metadata_fields,
};
use super::session_types::CONTAINER_METADATA_APP_KIND;

/// Dormant/retained recovery folder awaiting user restore or explicit discard.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveryFolder {
    /// Absent container identifier.
    pub container_id: String,
    /// Owning organization identifier.
    pub organization_id: String,
    /// Decrypted display name (defaults to `"Untitled folder"`).
    pub name: String,
    /// Decrypted icon slug, if any.
    pub icon: Option<String>,
    /// Decrypted primary document ID, if any.
    pub primary_document_id: Option<String>,
    /// Count of queued (`update_id IS NOT NULL`) metadata updates.
    pub pending_update_count: usize,
    /// Whether any container create/move or document placement intent references this folder.
    pub has_structural_intent: bool,
    /// Deterministic revision digest gating [`discard_recovery_folder`].
    pub revision: String,
}

fn sql_row_to_json(row: &SqlRow) -> Value {
    let mut map = serde_json::Map::new();
    for (k, v) in &row.columns {
        let jv = match v {
            SqlValue::Null => Value::Null,
            SqlValue::Integer(n) => Value::from(*n),
            SqlValue::Real(f) => Value::from(*f),
            SqlValue::Text(s) => Value::String(s.clone()),
            SqlValue::Blob(b) => Value::String(encode_base64(b)),
        };
        map.insert(k.clone(), jv);
    }
    Value::Object(map)
}

struct RecoverySnapshotDetail {
    revision: String,
    pending_update_count: usize,
    has_structural_intent: bool,
    has_metadata_history: bool,
}

struct RecoveryFolderTables {
    meta_docs: Vec<SqlRow>,
    meta_cps: Vec<SqlRow>,
    meta_updates: Vec<SqlRow>,
    creates: Vec<SqlRow>,
    moves: Vec<SqlRow>,
    links: Vec<SqlRow>,
    targets: Vec<SqlRow>,
}

fn load_recovery_folder_tables<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<RecoveryFolderTables, RepoError> {
    let cid = SqlValue::Text(container_id.to_owned());
    let meta_docs = query_rows(
        storage,
        r#"SELECT document_id, recovery_document_id, recovery_generation,
                  snapshot_end_version, pending_base_version
           FROM "documents"
           WHERE app_kind = 'container-metadata' AND local_id = ?1
           ORDER BY rowid"#,
        vec![cid.clone()],
    )?;
    let meta_cps = query_rows(
        storage,
        r#"SELECT snapshot, end_version_vector
           FROM "document_history_checkpoints"
           WHERE app_kind = 'container-metadata' AND local_id = ?1
           ORDER BY rowid"#,
        vec![cid.clone()],
    )?;
    let meta_updates = query_rows(
        storage,
        r#"SELECT id, update_data, origin, update_id,
                  partial_start_version_vector, partial_end_version_vector
           FROM "document_history_updates"
           WHERE app_kind = 'container-metadata' AND local_id = ?1
           ORDER BY rowid"#,
        vec![cid.clone()],
    )?;
    let creates = query_rows(
        storage,
        r#"SELECT id, subject_id, target_container_id, intent_type,
                  remote_container_id, remote_metadata_document_id,
                  remote_metadata_access_state_hash
           FROM "local_intents"
           WHERE lane = ?1 AND subject_id = ?2 AND sync_status = 'pending'
           ORDER BY id"#,
        vec![
            SqlValue::Text(LocalIntentLane::ContainerCreate.as_str().to_owned()),
            cid.clone(),
        ],
    )?;
    let moves = query_rows(
        storage,
        r#"SELECT id, subject_id, target_container_id, source_container_id, intent_type
           FROM "local_intents"
           WHERE lane = ?1 AND subject_id = ?2
           ORDER BY id"#,
        vec![
            SqlValue::Text(LocalIntentLane::ContainerMove.as_str().to_owned()),
            cid.clone(),
        ],
    )?;
    let placement_binds = vec![
        SqlValue::Text(LocalIntentLane::DocumentPlacement.as_str().to_owned()),
        cid,
    ];
    let links = query_rows(
        storage,
        r#"SELECT id, local_id, subject_id, target_container_id, source_container_id,
                  replace_linked_containers, intent_type
           FROM "local_intents"
           WHERE lane = ?1 AND (
             target_container_id = ?2
             OR id IN (SELECT intent_id FROM "document_intent_link_targets" WHERE container_id = ?2)
           )
           ORDER BY id"#,
        placement_binds.clone(),
    )?;
    let targets = query_rows(
        storage,
        r#"SELECT intent_id, operation, container_id
           FROM "document_intent_link_targets"
           WHERE intent_id IN (
             SELECT id FROM "local_intents"
             WHERE lane = ?1 AND (
               target_container_id = ?2
               OR id IN (SELECT intent_id FROM "document_intent_link_targets" WHERE container_id = ?2)
             )
           )
           ORDER BY intent_id, container_id, operation"#,
        placement_binds,
    )?;
    Ok(RecoveryFolderTables {
        meta_docs,
        meta_cps,
        meta_updates,
        creates,
        moves,
        links,
        targets,
    })
}

fn compute_recovery_snapshot<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    organization_id: &str,
) -> Result<Option<RecoverySnapshotDetail>, RepoError> {
    let dormant = query_rows(
        storage,
        r#"SELECT container_id, organization_id
           FROM "dormant_container_metadata"
           WHERE container_id = ?1 AND organization_id = ?2
             AND NOT EXISTS (SELECT 1 FROM "containers" WHERE id = ?1)"#,
        vec![
            SqlValue::Text(container_id.to_owned()),
            SqlValue::Text(organization_id.to_owned()),
        ],
    )?;
    let Some(dormant_row) = dormant.first() else {
        return Ok(None);
    };

    let t = load_recovery_folder_tables(storage, container_id)?;
    let pending_update_count = t
        .meta_updates
        .iter()
        .filter(|r| col_non_empty_str(r, "update_id").is_some())
        .count();
    let has_structural_intent = !t.creates.is_empty() || !t.moves.is_empty() || !t.links.is_empty();
    let has_metadata_history =
        !t.meta_docs.is_empty() && (!t.meta_cps.is_empty() || !t.meta_updates.is_empty());

    let payload = crate::json_arr![
        sql_row_to_json(dormant_row),
        crate::json_arr![
            t.meta_docs.iter().map(sql_row_to_json).collect::<Vec<_>>(),
            t.meta_cps.iter().map(sql_row_to_json).collect::<Vec<_>>(),
            t.meta_updates
                .iter()
                .map(sql_row_to_json)
                .collect::<Vec<_>>()
        ],
        t.creates.iter().map(sql_row_to_json).collect::<Vec<_>>(),
        t.moves.iter().map(sql_row_to_json).collect::<Vec<_>>(),
        t.links.iter().map(sql_row_to_json).collect::<Vec<_>>(),
        t.targets.iter().map(sql_row_to_json).collect::<Vec<_>>()
    ];
    let encoded = serde_json::to_vec(&payload).unwrap_or_default();
    let revision = hex_lower(&sha256_bytes(&encoded));

    Ok(Some(RecoverySnapshotDetail {
        revision,
        pending_update_count,
        has_structural_intent,
        has_metadata_history,
    }))
}

/// Lists retained dormant recovery folders visible to `current_organization_id`
/// (and detached organizations not listed in `accessible_organization_ids`),
/// decrypting each folder's metadata Loro document in a scratch doc
/// (`listRecoveryFolders`).
///
/// # Errors
/// Returns [`EditingError::Repo`] on SQLite query failure.
pub fn list_recovery_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    current_organization_id: Option<&str>,
    accessible_organization_ids: Option<&[String]>,
) -> Result<Vec<RecoveryFolder>, EditingError> {
    let active_org = current_organization_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let accessible: Option<Vec<&str>> = accessible_organization_ids.and_then(|ids| {
        let mut norm: Vec<&str> = ids
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();
        tearleads_core::canonical::sort_stable(&mut norm);
        norm.dedup();
        (!norm.is_empty()).then_some(norm)
    });

    if active_org.is_none() && accessible.is_none() {
        return Ok(Vec::new());
    }

    let dormant_rows = query_rows(
        storage,
        r#"SELECT d.container_id, d.organization_id
           FROM "dormant_container_metadata" d
           WHERE NOT EXISTS (SELECT 1 FROM "containers" c WHERE c.id = d.container_id)
           ORDER BY d.container_id ASC"#,
        Vec::new(),
    )?;

    let mut out = Vec::new();
    for row in &dormant_rows {
        let (Some(cid), Some(org_id)) = (
            col_non_empty_str(row, "container_id"),
            col_non_empty_str(row, "organization_id"),
        ) else {
            continue;
        };
        let in_scope = match (&active_org, &accessible) {
            (Some(active), None) => org_id == *active,
            (Some(active), Some(acc)) => org_id == *active || !acc.contains(&org_id.as_str()),
            (None, Some(acc)) => !acc.contains(&org_id.as_str()),
            (None, None) => false,
        };
        if !in_scope {
            continue;
        }
        let Some(snap) = compute_recovery_snapshot(storage, &cid, &org_id)? else {
            continue;
        };
        let (name, icon, primary_document_id) = if snap.has_metadata_history {
            match reconstruct_document_from_storage(storage, CONTAINER_METADATA_APP_KIND, &cid, 1) {
                Ok(reconstructed) => {
                    read_container_metadata_fields(&reconstructed.doc, "Untitled folder")
                }
                Err(SyncError::Repo(RepoError::Storage(err))) => {
                    return Err(EditingError::Port(err));
                }
                Err(_) => ("Untitled folder".to_owned(), None, None),
            }
        } else {
            ("Untitled folder".to_owned(), None, None)
        };
        out.push(RecoveryFolder {
            container_id: cid,
            organization_id: org_id,
            name,
            icon,
            primary_document_id,
            pending_update_count: snap.pending_update_count,
            has_structural_intent: snap.has_structural_intent,
            revision: snap.revision,
        });
    }
    Ok(out)
}

fn cleanup_recovery_folder_intents<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
) -> Result<(), RepoError> {
    let touched: Vec<String> = tx
        .exec(&SqlQuery {
            sql: r#"SELECT DISTINCT intent_id FROM "document_intent_link_targets" WHERE container_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(container_id.to_owned())],
        })?
        .rows
        .into_iter()
        .filter_map(|row| match row.columns.get("intent_id") {
            Some(SqlValue::Text(id)) => Some(id.clone()),
            _ => None,
        })
        .collect();
    let _ = tx.exec(&SqlQuery {
        sql: r#"DELETE FROM "document_intent_link_targets"
                WHERE container_id = ?1
                   OR intent_id IN (
                     SELECT id FROM "local_intents"
                     WHERE lane = ?2 AND target_container_id = ?1
                   )"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(container_id.to_owned()),
            SqlValue::Text(LocalIntentLane::DocumentPlacement.as_str().to_owned()),
        ],
    })?;
    let _ = tx.exec(&SqlQuery {
        sql: r#"DELETE FROM "local_intents"
                WHERE (lane IN (?2, ?3) AND subject_id = ?1)
                   OR (lane = ?4 AND target_container_id = ?1)"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(container_id.to_owned()),
            SqlValue::Text(LocalIntentLane::ContainerCreate.as_str().to_owned()),
            SqlValue::Text(LocalIntentLane::ContainerMove.as_str().to_owned()),
            SqlValue::Text(LocalIntentLane::DocumentPlacement.as_str().to_owned()),
        ],
    })?;
    for intent_id in touched {
        let _ = tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "local_intents"
                    WHERE lane = ?1 AND id = ?2
                      AND NOT EXISTS (
                        SELECT 1 FROM "document_intent_link_targets"
                        WHERE intent_id = ?2
                      )"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(LocalIntentLane::DocumentPlacement.as_str().to_owned()),
                SqlValue::Text(intent_id),
            ],
        })?;
    }
    Ok(())
}

/// Explicitly discards one retained recovery folder iff its current snapshot
/// digest matches `expected_revision` (`discardRecoveryFolder`).
///
/// Atomically records a `deleted` container hydration tombstone, detaches any
/// documents pointing at `container_id`, removes referencing intents and link
/// targets, deletes `container-metadata` rows, and deletes the
/// `dormant_container_metadata` marker.
///
/// # Errors
/// Returns [`EditingError::Repo`] if SQLite fails.
pub fn discard_recovery_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    organization_id: &str,
    expected_revision: &str,
    now_iso: &str,
) -> Result<bool, EditingError> {
    let discarded = run_in_savepoint(storage, "discard_recovery_folder", |tx| {
        let Some(current) = compute_recovery_snapshot(tx, container_id, organization_id)? else {
            return Ok(false);
        };
        if current.revision != expected_revision {
            return Ok(false);
        }
        let _ = record_container_tombstone(tx, container_id, TombstoneReason::Deleted, now_iso)?;

        let _ = tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_container_projection" WHERE container_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(container_id.to_owned())],
        })?;
        let _ = tx.exec(&SqlQuery {
            sql: format!(
                r#"UPDATE "document_projection"
                    SET container_id = (
                      SELECT MIN(shown.container_id) FROM {} shown
                      WHERE shown.document_id = document_projection.document_id
                    ),
                    organization_id = COALESCE(organization_id, ?2),
                    updated_at = ?3
                    WHERE container_id = ?1"#,
                shown_links_sql()
            ),
            bindings: vec![
                SqlValue::Text(container_id.to_owned()),
                SqlValue::Text(organization_id.to_owned()),
                SqlValue::Text(now_iso.to_owned()),
            ],
        })?;
        cleanup_recovery_folder_intents(tx, container_id)?;
        let _ = delete_document_local_records(tx, CONTAINER_METADATA_APP_KIND, container_id)?;
        let _ = tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "dormant_container_metadata" WHERE container_id = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(container_id.to_owned())],
        })?;
        Ok(true)
    })?;
    Ok(discarded)
}
