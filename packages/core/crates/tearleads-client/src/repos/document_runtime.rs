//! Repositories for `document_intent_link_targets`,
//! `document_recorded_attachment_slots`, and re-exported Loro window/isolation
//! helpers.

use crate::ports::{SqlValue, StoragePort};

pub use super::document_loro::{
    DocumentLoroIsolation, DocumentLoroWindow, LoroRuntimeAttemptInput, LoroWindowKind,
    delete_document_loro_state, delete_loro_windows_for_lifetime, delete_own_loro_window,
    get_loro_isolation, has_open_loro_window_for_lifetime, list_foreign_loro_window_lifetimes,
    list_foreign_loro_windows, mark_loro_windows_not_counting, record_loro_runtime_attempt,
    set_loro_isolation, write_loro_window,
};
use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, opt_text, req_text,
    run_in_savepoint,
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
            let operation = IntentLinkOperation::parse(&raw_op).ok_or_else(|| {
                RepoError::corrupt_row(
                    table,
                    "operation",
                    format!("unknown intent link operation {raw_op}"),
                )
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

fn is_document_bound<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> Result<bool, RepoError> {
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
    Ok(!bound.rows.is_empty())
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
        if !is_document_bound(tx, app_kind, local_id, document_id)? {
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
        if !is_document_bound(tx, app_kind, local_id, document_id)? {
            return Ok(Vec::new());
        }
        let scope = vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(document_id.to_owned()),
        ];
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_recorded_attachment_slots"
               WHERE app_kind = ?1 AND local_id = ?2 AND document_id != ?3"#,
            scope.clone(),
        )?;
        let res = exec_sql(
            tx,
            r#"SELECT slot_id FROM "document_recorded_attachment_slots"
               WHERE app_kind = ?1 AND local_id = ?2 AND document_id = ?3
               ORDER BY slot_id ASC"#,
            scope,
        )?;
        res.rows
            .iter()
            .map(|r| req_text(r, "document_recorded_attachment_slots", "slot_id"))
            .collect()
    })
}

fn update_attachment_repair_requested_at<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    token: &str,
    clear: bool,
) -> Result<(), RepoError> {
    let sql = if clear {
        r#"UPDATE "documents"
           SET attachment_repair_requested_at = NULL
           WHERE app_kind = ?1 AND local_id = ?2 AND attachment_repair_requested_at = ?3"#
    } else {
        r#"UPDATE "documents"
           SET attachment_repair_requested_at = ?3
           WHERE app_kind = ?1 AND local_id = ?2"#
    };
    let _ = exec_sql(
        storage,
        sql,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(token.to_owned()),
        ],
    )?;
    Ok(())
}

/// Durably marks `(app_kind, local_id)` as owing a holder-side missing-blob
/// repair check with a fresh request token so a restart, mid-crawl failure, or
/// concurrent re-mark while an older pass is in flight cannot lose the
/// obligation after the container document lane watermark advances.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn mark_document_attachment_repair_requested<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    requested_at: &str,
) -> Result<(), RepoError> {
    update_attachment_repair_requested_at(storage, app_kind, local_id, requested_at, false)
}

/// Reads the current durable holder-side missing-blob repair request token for
/// `(app_kind, local_id)`, if any, so a pass can CAS-clear only the token it
/// observed at start.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_document_attachment_repair_requested<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Option<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT attachment_repair_requested_at
           FROM "documents"
           WHERE app_kind = ?1 AND local_id = ?2
           LIMIT 1"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    )?;
    match res.rows.first() {
        Some(row) => opt_text(row, "documents", "attachment_repair_requested_at"),
        None => Ok(None),
    }
}

/// CAS-clears the durable holder-side missing-blob repair obligation for
/// `(app_kind, local_id)` only if its stored request token still matches
/// `expected_token`, preserving any newer re-mark written while the pass ran.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn clear_document_attachment_repair_requested<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    expected_token: &str,
) -> Result<(), RepoError> {
    update_attachment_repair_requested_at(storage, app_kind, local_id, expected_token, true)
}

/// Lists `(local_id, document_id)` pairs that durably owe a holder-side
/// missing-blob repair check, ordered oldest-requested first.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_document_attachment_repairs_requested<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    limit: i64,
) -> Result<Vec<(String, String)>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT local_id, document_id
           FROM "documents"
           WHERE app_kind = ?1
             AND document_id IS NOT NULL
             AND document_id <> ''
             AND attachment_repair_requested_at IS NOT NULL
           ORDER BY attachment_repair_requested_at ASC, local_id ASC
           LIMIT ?2"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Integer(limit),
        ],
    )?;
    res.rows
        .iter()
        .map(|row| {
            Ok((
                req_text(row, "documents", "local_id")?,
                req_text(row, "documents", "document_id")?,
            ))
        })
        .collect()
}
