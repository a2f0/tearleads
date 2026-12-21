//! Repositories for `document_intent_link_targets`,
//! `document_orphan_blob_reclaims`, `document_recorded_attachment_slots`, and
//! re-exported Loro window/isolation helpers.

use crate::ports::{SqlValue, StoragePort};

pub use super::document_loro::{
    DocumentLoroIsolation, DocumentLoroWindow, LoroWindowKind, delete_document_loro_state,
    delete_own_loro_window, get_loro_isolation, list_foreign_loro_windows,
    mark_loro_windows_not_counting, set_loro_isolation, write_loro_window,
};
use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, req_text, run_in_savepoint,
};

/// Link operation stored in `document_intent_link_targets.operation`: whether the
/// user wants the document in `container_id`, and whether the server is known to
/// have it there. A request whose answer was lost changes only what the server
/// has, so nothing that was asked for before is ever just dropped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum IntentLinkOperation {
    /// Link document into `container_id` (newly added optimistically, not yet on server).
    Link,
    /// Unlink document from `container_id` (optimistically removed, still on server).
    Unlink,
    /// Keep an already-server-linked `container_id`: the rest of a
    /// `replace_linked_containers` placement, or an [`Self::Unlink`] taken back.
    Keep,
    /// A [`Self::Link`] taken back. The server may have accepted it.
    Undo,
}

impl IntentLinkOperation {
    /// Canonical SQL representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Link => "link",
            Self::Unlink => "unlink",
            Self::Keep => "keep",
            Self::Undo => "undo",
        }
    }

    /// What is left to ask the server for once the user has put the document into
    /// this folder (`is_wanted`) or taken it out, after `queued` was asked for.
    #[must_use]
    pub const fn after(queued: Option<Self>, is_wanted: bool) -> Self {
        match (queued, is_wanted) {
            (None | Some(Self::Link | Self::Undo), true) => Self::Link,
            (Some(Self::Unlink | Self::Keep), true) => Self::Keep,
            (None | Some(Self::Unlink | Self::Keep), false) => Self::Unlink,
            (Some(Self::Link | Self::Undo), false) => Self::Undo,
        }
    }

    /// Whether the document is to be in the folder afterwards.
    #[must_use]
    pub const fn is_wanted(self) -> bool {
        matches!(self, Self::Link | Self::Keep)
    }

    /// Parses SQL representation.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        [Self::Link, Self::Unlink, Self::Keep, Self::Undo]
            .into_iter()
            .find(|op| op.as_str() == raw)
    }
}

/// Persisted row in `document_intent_link_targets`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentIntentLinkTarget {
    /// Owning local intent id.
    pub intent_id: String,
    /// Link or unlink operation.
    pub operation: IntentLinkOperation,
    /// Target container id.
    pub container_id: String,
}

/// Lists link targets for `intent_ids`, grouped by `intent_id` and sorted by `container_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_intent_link_targets<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent_ids: &[String],
) -> Result<tearleads_core::canonical::StringMap<Vec<DocumentIntentLinkTarget>>, RepoError> {
    if intent_ids.is_empty() {
        return Ok(tearleads_core::canonical::StringMap::new());
    }
    let table = "document_intent_link_targets";
    let mut grouped: tearleads_core::canonical::StringMap<Vec<DocumentIntentLinkTarget>> =
        tearleads_core::canonical::StringMap::new();
    for chunk in intent_ids.chunks(SQLITE_IN_BATCH_SIZE) {
        let ph = in_placeholders(1, chunk.len());
        let res = exec_sql(
            storage,
            &format!(
                r#"SELECT intent_id, operation, container_id
                   FROM "document_intent_link_targets"
                   WHERE intent_id IN ({ph})
                   ORDER BY intent_id ASC, container_id ASC"#
            ),
            chunk.iter().map(|id| SqlValue::Text(id.clone())).collect(),
        )?;
        for row in &res.rows {
            let intent_id = req_text(row, table, "intent_id")?;
            let raw_op = req_text(row, table, "operation")?;
            let operation =
                IntentLinkOperation::parse(&raw_op).ok_or_else(|| RepoError::CorruptRow {
                    table,
                    column: "operation",
                    detail: format!("unknown intent link operation {raw_op}"),
                })?;
            let container_id = req_text(row, table, "container_id")?;
            if let Some(list) = grouped.get_or_insert_with(&intent_id, Vec::new) {
                list.push(DocumentIntentLinkTarget {
                    intent_id,
                    operation,
                    container_id,
                });
            }
        }
    }
    for list in grouped.values_mut_unordered() {
        tearleads_core::canonical::sort_stable_by(list, |a, b| a.container_id.cmp(&b.container_id));
    }
    Ok(grouped)
}

/// Replaces all `document_intent_link_targets` for `old_intent_id` with
/// `targets` under `new_intent_id` atomically inside a `SAVEPOINT`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn replace_intent_link_targets<S: StoragePort + ?Sized>(
    storage: &mut S,
    old_intent_id: &str,
    new_intent_id: &str,
    targets: &[(IntentLinkOperation, String)],
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "replace_intent_targets", |tx| {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_intent_link_targets" WHERE intent_id = ?1"#,
            vec![SqlValue::Text(old_intent_id.to_owned())],
        )?;
        if old_intent_id != new_intent_id {
            let _ = exec_sql(
                tx,
                r#"DELETE FROM "document_intent_link_targets" WHERE intent_id = ?1"#,
                vec![SqlValue::Text(new_intent_id.to_owned())],
            )?;
        }
        for (op, container_id) in targets {
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "document_intent_link_targets"
                     (intent_id, operation, container_id)
                   VALUES (?1, ?2, ?3)
                   ON CONFLICT (intent_id, container_id) DO UPDATE SET
                     operation = excluded.operation"#,
                vec![
                    SqlValue::Text(new_intent_id.to_owned()),
                    SqlValue::Text(op.as_str().to_owned()),
                    SqlValue::Text(container_id.clone()),
                ],
            )?;
        }
        Ok(())
    })
}

/// Rekeys all `document_intent_link_targets` from `old_intent_id` to `new_intent_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn rekey_intent_link_targets<S: StoragePort + ?Sized>(
    storage: &mut S,
    old_intent_id: &str,
    new_intent_id: &str,
) -> Result<u64, RepoError> {
    let res = exec_sql(
        storage,
        r#"UPDATE "document_intent_link_targets" SET intent_id = ?2 WHERE intent_id = ?1"#,
        vec![
            SqlValue::Text(old_intent_id.to_owned()),
            SqlValue::Text(new_intent_id.to_owned()),
        ],
    )?;
    Ok(res.rows_affected)
}

/// Queues orphan blob `storage_key`s in `document_orphan_blob_reclaims` (`INSERT OR IGNORE`).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn queue_orphan_blob_reclaims<S: StoragePort + ?Sized>(
    storage: &mut S,
    storage_keys: &[String],
) -> Result<(), RepoError> {
    if storage_keys.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "queue_orphan_blobs", |tx| {
        for key in storage_keys {
            if key.is_empty() {
                continue;
            }
            let _ = exec_sql(
                tx,
                r#"INSERT OR IGNORE INTO "document_orphan_blob_reclaims" (storage_key) VALUES (?1)"#,
                vec![SqlValue::Text(key.clone())],
            )?;
        }
        Ok(())
    })
}

/// Lists queued `document_orphan_blob_reclaims`, ordered by `storage_key ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_orphan_blob_reclaims<S: StoragePort + ?Sized>(
    storage: &mut S,
    limit: i64,
) -> Result<Vec<String>, RepoError> {
    if limit <= 0 {
        return Ok(Vec::new());
    }
    let res = exec_sql(
        storage,
        r#"SELECT storage_key FROM "document_orphan_blob_reclaims"
           ORDER BY storage_key ASC LIMIT ?1"#,
        vec![SqlValue::Integer(limit)],
    )?;
    res.rows
        .iter()
        .map(|row| req_text(row, "document_orphan_blob_reclaims", "storage_key"))
        .collect()
}

/// Returns `true` if `storage_key` is still referenced by either
/// `document_pending_attachments` or `document_attachment_blob_projection`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn is_blob_storage_key_referenced<S: StoragePort + ?Sized>(
    storage: &mut S,
    storage_key: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 1 FROM "document_pending_attachments" WHERE storage_key = ?1
           UNION ALL
           SELECT 1 FROM "document_attachment_blob_projection" WHERE storage_key = ?1
           LIMIT 1"#,
        vec![SqlValue::Text(storage_key.to_owned())],
    )?;
    Ok(!res.rows.is_empty())
}

/// Acknowledges (deletes) one reclaimed `storage_key` from `document_orphan_blob_reclaims`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn acknowledge_orphan_blob_reclaim<S: StoragePort + ?Sized>(
    storage: &mut S,
    storage_key: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "document_orphan_blob_reclaims" WHERE storage_key = ?1"#,
        vec![SqlValue::Text(storage_key.to_owned())],
    )?;
    Ok(res.rows_affected > 0)
}

/// Records attachment slot sightings in `document_recorded_attachment_slots`
/// ONLY while `documents` still binds `(app_kind, local_id)` to `document_id`.
///
/// Preserves the first `seen_at` for an already-recorded slot on the same
/// `document_id`, and replaces `document_id`/`seen_at` if rebound.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_attachment_slots<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    slot_ids: &[String],
    seen_at: &str,
) -> Result<bool, RepoError> {
    if slot_ids.is_empty() {
        return Ok(true);
    }
    run_in_savepoint(storage, "record_att_slots", |tx| {
        let bound = exec_sql(
            tx,
            r#"SELECT 1 FROM "documents"
               WHERE app_kind = ?1 AND local_id = ?2 AND document_id = ?3
               LIMIT 1"#,
            vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(document_id.to_owned()),
            ],
        )?;
        if bound.rows.is_empty() {
            return Ok(false);
        }
        let unique: tearleads_core::canonical::StringSet =
            tearleads_core::canonical::StringSet::from_iter(slot_ids.iter().cloned());
        for slot_id in unique {
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "document_recorded_attachment_slots"
                     (app_kind, local_id, slot_id, document_id, seen_at)
                   VALUES (?1, ?2, ?3, ?4, ?5)
                   ON CONFLICT (app_kind, local_id, slot_id) DO UPDATE SET
                     document_id = excluded.document_id,
                     seen_at = excluded.seen_at
                   WHERE document_recorded_attachment_slots.document_id != excluded.document_id"#,
                vec![
                    SqlValue::Text(app_kind.to_owned()),
                    SqlValue::Text(local_id.to_owned()),
                    SqlValue::Text(slot_id),
                    SqlValue::Text(document_id.to_owned()),
                    SqlValue::Text(seen_at.to_owned()),
                ],
            )?;
        }
        Ok(true)
    })
}

/// Forgets specific `slot_ids` from `document_recorded_attachment_slots`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn forget_attachment_slots<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    slot_ids: &[String],
) -> Result<u64, RepoError> {
    if slot_ids.is_empty() {
        return Ok(0);
    }
    run_in_savepoint(storage, "forget_att_slots", |tx| {
        let mut deleted = 0_u64;
        for chunk in slot_ids.chunks(SQLITE_IN_BATCH_SIZE) {
            let ph = in_placeholders(3, chunk.len());
            let mut bindings = vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ];
            for id in chunk {
                bindings.push(SqlValue::Text(id.clone()));
            }
            let res = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "document_recorded_attachment_slots"
                       WHERE app_kind = ?1 AND local_id = ?2 AND slot_id IN ({ph})"#
                ),
                bindings,
            )?;
            deleted = deleted.saturating_add(res.rows_affected);
        }
        Ok(deleted)
    })
}

/// Restores recorded attachment `slot_id`s for `(app_kind, local_id, document_id)`
/// after verifying the binding in `documents` and pruning any rows for a stale
/// `document_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn restore_attachment_slots<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> Result<Vec<String>, RepoError> {
    run_in_savepoint(storage, "restore_att_slots", |tx| {
        let bound = exec_sql(
            tx,
            r#"SELECT 1 FROM "documents"
               WHERE app_kind = ?1 AND local_id = ?2 AND document_id = ?3
               LIMIT 1"#,
            vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(document_id.to_owned()),
            ],
        )?;
        if bound.rows.is_empty() {
            return Ok(Vec::new());
        }
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_recorded_attachment_slots"
               WHERE app_kind = ?1 AND local_id = ?2 AND document_id != ?3"#,
            vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(document_id.to_owned()),
            ],
        )?;
        let res = exec_sql(
            tx,
            r#"SELECT slot_id FROM "document_recorded_attachment_slots"
               WHERE app_kind = ?1 AND local_id = ?2 AND document_id = ?3
               ORDER BY slot_id ASC"#,
            vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(document_id.to_owned()),
            ],
        )?;
        res.rows
            .iter()
            .map(|r| req_text(r, "document_recorded_attachment_slots", "slot_id"))
            .collect()
    })
}
