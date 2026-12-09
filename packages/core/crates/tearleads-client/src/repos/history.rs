//! Repositories for durable document history (`document_history_checkpoints`
//! and `document_history_updates`) including CAS checkpoints, queued-update
//! settlement, rekeying, and queue-preserving compaction.

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_i64, req_text, run_in_savepoint};

/// Durable full-history checkpoint row in `document_history_checkpoints`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentHistoryCheckpoint {
    /// Document scope `app_kind`.
    pub app_kind: String,
    /// Document scope `local_id`.
    pub local_id: String,
    /// Base64 Loro full-history snapshot (or container metadata updates blob).
    pub snapshot: String,
    /// Base64 encoded Loro version vector covered by `snapshot`.
    pub end_version_vector: String,
    /// CAS revision token replaced on every write.
    pub revision: String,
    /// ISO-8601 timestamp when written.
    pub updated_at: String,
}

/// Origin tag of a row in `document_history_updates`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryUpdateOrigin {
    /// Authored on this device (tail + optionally queued).
    Local,
    /// Pulled and decrypted from server (tail only).
    Remote,
    /// Outbox-only queued update with no tail role (deleted on settlement).
    Outbox,
}

impl HistoryUpdateOrigin {
    /// Canonical SQL origin string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Remote => "remote",
            Self::Outbox => "outbox",
        }
    }

    /// Parses canonical SQL origin string.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "local" => Some(Self::Local),
            "remote" => Some(Self::Remote),
            "outbox" => Some(Self::Outbox),
            _ => None,
        }
    }
}

/// Update row in `document_history_updates` (tail + outbound write queue).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentHistoryUpdate {
    /// Row id.
    pub id: String,
    /// Document scope `app_kind`.
    pub app_kind: String,
    /// Document scope `local_id`.
    pub local_id: String,
    /// Serialized Loro update payload.
    pub update_data: String,
    /// Update origin (`local`, `remote`, or `outbox`).
    pub origin: HistoryUpdateOrigin,
    /// ISO-8601 insertion timestamp.
    pub created_at: String,
    /// Submission id present while queued (`None` once settled into tail).
    pub update_id: Option<String>,
    /// Optional start version vector for queued partial updates.
    pub partial_start_version_vector: Option<String>,
    /// Optional end version vector for queued partial updates.
    pub partial_end_version_vector: Option<String>,
    /// Durable rekey count for queued rows.
    pub rekey_count: i64,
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
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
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

/// Atomically inserts or CAS-replaces a `document_history_checkpoints` row.
///
/// When `expected_revision` is `None`, inserts only if no checkpoint exists yet;
/// when `Some(rev)`, updates only if the stored `revision` matches `rev`.
/// Returns `true` when applied, `false` on CAS contention.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn save_history_checkpoint_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    checkpoint: &DocumentHistoryCheckpoint,
    expected_revision: Option<&str>,
) -> Result<bool, RepoError> {
    match expected_revision {
        None => {
            let res = exec_sql(
                storage,
                r#"INSERT OR IGNORE INTO "document_history_checkpoints"
                     (app_kind, local_id, snapshot, end_version_vector, revision, updated_at)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6)"#,
                vec![
                    SqlValue::Text(checkpoint.app_kind.clone()),
                    SqlValue::Text(checkpoint.local_id.clone()),
                    SqlValue::Text(checkpoint.snapshot.clone()),
                    SqlValue::Text(checkpoint.end_version_vector.clone()),
                    SqlValue::Text(checkpoint.revision.clone()),
                    SqlValue::Text(checkpoint.updated_at.clone()),
                ],
            )?;
            Ok(res.rows_affected > 0)
        }
        Some(expected) => {
            let res = exec_sql(
                storage,
                r#"UPDATE "document_history_checkpoints"
                   SET snapshot = ?3,
                       end_version_vector = ?4,
                       revision = ?5,
                       updated_at = ?6
                   WHERE app_kind = ?1 AND local_id = ?2 AND revision = ?7"#,
                vec![
                    SqlValue::Text(checkpoint.app_kind.clone()),
                    SqlValue::Text(checkpoint.local_id.clone()),
                    SqlValue::Text(checkpoint.snapshot.clone()),
                    SqlValue::Text(checkpoint.end_version_vector.clone()),
                    SqlValue::Text(checkpoint.revision.clone()),
                    SqlValue::Text(checkpoint.updated_at.clone()),
                    SqlValue::Text(expected.to_owned()),
                ],
            )?;
            Ok(res.rows_affected > 0)
        }
    }
}

/// Appends a batch of `document_history_updates` rows inside a savepoint using
/// single-prepare `StoragePort::exec_many`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn append_history_updates<S: StoragePort + ?Sized>(
    storage: &mut S,
    updates: &[DocumentHistoryUpdate],
) -> Result<(), RepoError> {
    if updates.is_empty() {
        return Ok(());
    }
    let batch: Vec<Vec<SqlValue>> = updates
        .iter()
        .map(|u| {
            vec![
                SqlValue::Text(u.id.clone()),
                SqlValue::Text(u.app_kind.clone()),
                SqlValue::Text(u.local_id.clone()),
                SqlValue::Text(u.update_data.clone()),
                SqlValue::Text(u.origin.as_str().to_owned()),
                SqlValue::Text(u.created_at.clone()),
                opt_text_bind(u.update_id.as_deref()),
                opt_text_bind(u.partial_start_version_vector.as_deref()),
                opt_text_bind(u.partial_end_version_vector.as_deref()),
                SqlValue::Integer(u.rekey_count),
            ]
        })
        .collect();
    run_in_savepoint(storage, "append_doc_updates", |tx| {
        let _ = tx.exec_many(
            r#"INSERT INTO "document_history_updates" (
                 id, app_kind, local_id, update_data, origin, created_at,
                 update_id, partial_start_version_vector, partial_end_version_vector, rekey_count
               ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)"#,
            &batch,
        )?;
        Ok(())
    })
}

fn decode_history_update(row: &SqlRow) -> Result<DocumentHistoryUpdate, RepoError> {
    let raw_origin = req_text(row, "document_history_updates", "origin")?;
    let origin = HistoryUpdateOrigin::parse(&raw_origin).ok_or_else(|| RepoError::CorruptRow {
        table: "document_history_updates",
        column: "origin",
        detail: format!("unknown origin {raw_origin}"),
    })?;
    Ok(DocumentHistoryUpdate {
        id: req_text(row, "document_history_updates", "id")?,
        app_kind: req_text(row, "document_history_updates", "app_kind")?,
        local_id: req_text(row, "document_history_updates", "local_id")?,
        update_data: req_text(row, "document_history_updates", "update_data")?,
        origin,
        created_at: req_text(row, "document_history_updates", "created_at")?,
        update_id: opt_text(row, "document_history_updates", "update_id")?,
        partial_start_version_vector: opt_text(
            row,
            "document_history_updates",
            "partial_start_version_vector",
        )?,
        partial_end_version_vector: opt_text(
            row,
            "document_history_updates",
            "partial_end_version_vector",
        )?,
        rekey_count: req_i64(row, "document_history_updates", "rekey_count")?,
    })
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
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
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
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    )?;
    res.rows.iter().map(decode_history_update).collect()
}

/// Settles one queued update by `update_id`: `'outbox'` rows are deleted, while
/// `'local'`/`'remote'` tail rows keep their payload and clear their queue
/// columns. Returns `true` if a matching queued row existed.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn settle_queued_history_update<S: StoragePort + ?Sized>(
    storage: &mut S,
    update_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "settle_queued_update", |tx| {
        let deleted = exec_sql(
            tx,
            r#"DELETE FROM "document_history_updates"
               WHERE update_id = ?1 AND origin = 'outbox'"#,
            vec![SqlValue::Text(update_id.to_owned())],
        )?;
        if deleted.rows_affected > 0 {
            return Ok(true);
        }
        let updated = exec_sql(
            tx,
            r#"UPDATE "document_history_updates"
               SET update_id = NULL,
                   partial_start_version_vector = NULL,
                   partial_end_version_vector = NULL
               WHERE update_id = ?1"#,
            vec![SqlValue::Text(update_id.to_owned())],
        )?;
        Ok(updated.rows_affected > 0)
    })
}

/// Rekeys a poisoned queued update id to `new_update_id` and increments
/// `rekey_count`. Returns `true` if updated.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn rekey_queued_history_update<S: StoragePort + ?Sized>(
    storage: &mut S,
    old_update_id: &str,
    new_update_id: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"UPDATE "document_history_updates"
           SET update_id = ?2, rekey_count = rekey_count + 1
           WHERE update_id = ?1"#,
        vec![
            SqlValue::Text(old_update_id.to_owned()),
            SqlValue::Text(new_update_id.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Atomically compacts a document's history: CAS-replaces its checkpoint and
/// deletes ONLY settled (`update_id IS NULL`) tail rows named in
/// `settled_row_ids`, strictly preserving any still-queued rows.
///
/// Returns `true` when compaction committed, `false` on checkpoint CAS conflict.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn compact_document_history_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    checkpoint: &DocumentHistoryCheckpoint,
    expected_revision: Option<&str>,
    settled_row_ids: &[&str],
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "compact_doc_history", |tx| {
        if !save_history_checkpoint_cas(tx, checkpoint, expected_revision)? {
            return Ok(false);
        }
        if !settled_row_ids.is_empty() {
            let batch: Vec<Vec<SqlValue>> = settled_row_ids
                .iter()
                .map(|id| {
                    vec![
                        SqlValue::Text((*id).to_owned()),
                        SqlValue::Text(checkpoint.app_kind.clone()),
                        SqlValue::Text(checkpoint.local_id.clone()),
                    ]
                })
                .collect();
            let _ = tx.exec_many(
                r#"DELETE FROM "document_history_updates"
                   WHERE id = ?1 AND app_kind = ?2 AND local_id = ?3
                     AND update_id IS NULL AND origin <> 'outbox'"#,
                &batch,
            )?;
        }
        Ok(true)
    })
}
