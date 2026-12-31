//! Read queries for `document_history_checkpoints` and `document_history_updates`.

use tearleads_core::canonical::StringSet;

use crate::ports::{SqlValue, StoragePort};

use super::history_types::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, decode_history_update,
};
use super::{RepoError, exec_sql, req_text};

fn scope_bindings(app_kind: &str, local_id: &str) -> Vec<SqlValue> {
    vec![
        SqlValue::Text(app_kind.to_owned()),
        SqlValue::Text(local_id.to_owned()),
    ]
}

/// Fetches a `document_history_checkpoints` row by `(app_kind, local_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_history_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Option<DocumentHistoryCheckpoint>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT app_kind, local_id, snapshot, end_version_vector, revision, updated_at
           FROM "document_history_checkpoints"
           WHERE app_kind = ?1 AND local_id = ?2"#,
        scope_bindings(app_kind, local_id),
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    Ok(Some(DocumentHistoryCheckpoint {
        app_kind: req_text(row, "document_history_checkpoints", "app_kind")?,
        local_id: req_text(row, "document_history_checkpoints", "local_id")?,
        snapshot: req_text(row, "document_history_checkpoints", "snapshot")?,
        end_version_vector: req_text(row, "document_history_checkpoints", "end_version_vector")?,
        revision: req_text(row, "document_history_checkpoints", "revision")?,
        updated_at: req_text(row, "document_history_checkpoints", "updated_at")?,
    }))
}

/// Lists replayable tail rows (`origin <> 'outbox'`) in deterministic
/// `(created_at, rowid)` order.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_history_tail_updates<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Vec<DocumentHistoryUpdate>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT id, app_kind, local_id, update_data, origin, created_at,
                  update_id, partial_start_version_vector, partial_end_version_vector, rekey_count
           FROM "document_history_updates"
           WHERE app_kind = ?1 AND local_id = ?2 AND origin <> 'outbox'
           ORDER BY created_at ASC, rowid ASC"#,
        scope_bindings(app_kind, local_id),
    )?;
    res.rows.iter().map(decode_history_update).collect()
}

/// Lists up to `limit` replayable tail rows (`origin <> 'outbox'`) in
/// deterministic `(created_at, rowid)` order, omitting `update_data` blobs from
/// the SQL projection when `include_payloads` is `false`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_history_tail_updates_bounded<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    include_payloads: bool,
    limit: usize,
) -> Result<Vec<DocumentHistoryUpdate>, RepoError> {
    let sql = if include_payloads {
        r#"SELECT id, app_kind, local_id, update_data, origin, created_at,
                  update_id, partial_start_version_vector, partial_end_version_vector, rekey_count
           FROM "document_history_updates"
           WHERE app_kind = ?1 AND local_id = ?2 AND origin <> 'outbox'
           ORDER BY created_at ASC, rowid ASC
           LIMIT ?3"#
    } else {
        r#"SELECT id, app_kind, local_id, '' AS update_data, origin, created_at,
                  update_id, partial_start_version_vector, partial_end_version_vector, rekey_count
           FROM "document_history_updates"
           WHERE app_kind = ?1 AND local_id = ?2 AND origin <> 'outbox'
           ORDER BY created_at ASC, rowid ASC
           LIMIT ?3"#
    };
    let res = exec_sql(
        storage,
        sql,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Integer(i64::try_from(limit).unwrap_or(i64::MAX)),
        ],
    )?;
    res.rows.iter().map(decode_history_update).collect()
}

/// Lists currently queued rows (`update_id IS NOT NULL`) for a scope using
/// `document_history_updates_queued_scope_idx`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_queued_history_updates<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Vec<DocumentHistoryUpdate>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT id, app_kind, local_id, update_data, origin, created_at,
                  update_id, partial_start_version_vector, partial_end_version_vector, rekey_count
           FROM "document_history_updates"
           WHERE app_kind = ?1 AND local_id = ?2 AND update_id IS NOT NULL
           ORDER BY created_at ASC, rowid ASC"#,
        scope_bindings(app_kind, local_id),
    )?;
    res.rows.iter().map(decode_history_update).collect()
}

/// Reports whether a scope has any queued row (`update_id IS NOT NULL`),
/// reading one entry of `document_history_updates_queued_scope_idx` and no
/// row payload.
///
/// Equal to `!list_queued_history_updates(..)?.is_empty()` whenever the
/// listing succeeds. A queued row the listing would reject as
/// [`RepoError::CorruptRow`] is not decoded here and counts as queued.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn has_queued_history_updates<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 1 FROM "document_history_updates"
           WHERE app_kind = ?1 AND local_id = ?2 AND update_id IS NOT NULL
           LIMIT 1"#,
        scope_bindings(app_kind, local_id),
    )?;
    Ok(!res.rows.is_empty())
}

/// Lists queued `update_id`s for `(app_kind, local_id)` that have already been
/// transmitted in an outgoing sync or create request (`push_attempted <> 0`)
/// and therefore must not be coalesced into a new `update_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_push_attempted_history_update_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<StringSet, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT update_id FROM "document_history_updates"
           WHERE app_kind = ?1 AND local_id = ?2
             AND update_id IS NOT NULL
             AND push_attempted <> 0"#,
        scope_bindings(app_kind, local_id),
    )?;
    let ids = res
        .rows
        .iter()
        .map(|row| req_text(row, "document_history_updates", "update_id"))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(StringSet::from_iter(ids))
}
