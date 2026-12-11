//! Repositories for durable document history (`document_history_checkpoints`
//! and `document_history_updates`) including CAS checkpoints, queued-update
//! settlement, rekeying, and queue-preserving compaction.

use crate::ports::{SqlValue, StoragePort};

pub use super::history_types::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    SettledTailOrigin,
};
use super::history_types::{decode_history_update, encode_update_state};
use super::{RepoError, exec_sql, opt_text_bind, req_text, run_in_savepoint};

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

fn encode_history_batch(
    updates: &[DocumentHistoryUpdate],
) -> Result<Vec<Vec<SqlValue>>, RepoError> {
    let mut batch = Vec::with_capacity(updates.len());
    for u in updates {
        let encoded = encode_update_state(&u.state)?;
        batch.push(vec![
            SqlValue::Text(u.id.clone()),
            SqlValue::Text(u.app_kind.clone()),
            SqlValue::Text(u.local_id.clone()),
            SqlValue::Text(u.update_data.clone()),
            SqlValue::Text(encoded.origin.to_owned()),
            SqlValue::Text(u.created_at.clone()),
            opt_text_bind(encoded.update_id),
            opt_text_bind(encoded.partial_start),
            opt_text_bind(encoded.partial_end),
            SqlValue::Integer(encoded.rekey_count),
        ]);
    }
    Ok(batch)
}

/// Appends a batch of `document_history_updates` rows inside a savepoint using
/// single-prepare `StoragePort::exec_many`.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`], [`RepoError::Storage`], or
/// [`RepoError::Schema`].
pub fn append_history_updates<S: StoragePort + ?Sized>(
    storage: &mut S,
    updates: &[DocumentHistoryUpdate],
) -> Result<(), RepoError> {
    if updates.is_empty() {
        return Ok(());
    }
    let batch = encode_history_batch(updates)?;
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

/// Idempotently appends remote settled tail updates (`INSERT OR IGNORE`) so
/// re-pulling a page after a scratch-rebuild deferral never stalls on an
/// already-persisted `remote:{uid}` primary key.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] if any row is not a remote settled tail
/// row, or [`RepoError::Storage`] / [`RepoError::Schema`] on SQLite failure.
pub fn append_remote_history_updates_idempotent<S: StoragePort + ?Sized>(
    storage: &mut S,
    updates: &[DocumentHistoryUpdate],
) -> Result<(), RepoError> {
    if updates.is_empty() {
        return Ok(());
    }
    for u in updates {
        if !matches!(
            u.state,
            HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                ..
            }
        ) {
            return Err(RepoError::InvalidInput(format!(
                "append_remote_history_updates_idempotent requires Remote SettledTail row: {}",
                u.id
            )));
        }
    }
    let batch = encode_history_batch(updates)?;
    run_in_savepoint(storage, "append_remote_doc_updates", |tx| {
        let _ = tx.exec_many(
            r#"INSERT INTO "document_history_updates" (
                 id, app_kind, local_id, update_data, origin, created_at,
                 update_id, partial_start_version_vector, partial_end_version_vector, rekey_count
               ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
               ON CONFLICT (id) DO NOTHING"#,
            &batch,
        )?;
        Ok(())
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
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    )?;
    res.rows.iter().map(decode_history_update).collect()
}

/// Settles one queued update scoped by `(app_kind, local_id, update_id)`:
/// `'outbox'` rows are deleted, while `'local'` tail rows keep their payload
/// and clear their queue columns. Returns `true` if a matching queued row
/// existed.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn settle_queued_history_update<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    update_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "settle_queued_update", |tx| {
        let deleted = exec_sql(
            tx,
            r#"DELETE FROM "document_history_updates"
               WHERE app_kind = ?1 AND local_id = ?2 AND update_id = ?3 AND origin = 'outbox'"#,
            vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(update_id.to_owned()),
            ],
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
               WHERE app_kind = ?1 AND local_id = ?2 AND update_id = ?3 AND origin = 'local'"#,
            vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(update_id.to_owned()),
            ],
        )?;
        Ok(updated.rows_affected > 0)
    })
}

/// Rekeys a poisoned queued update id scoped by `(app_kind, local_id)` to
/// `new_update_id` and increments `rekey_count`. Returns `true` if updated.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] or [`RepoError::Storage`].
pub fn rekey_queued_history_update<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    old_update_id: &str,
    new_update_id: &str,
) -> Result<bool, RepoError> {
    if new_update_id.is_empty() {
        return Err(RepoError::InvalidInput(
            "new_update_id must not be empty".to_owned(),
        ));
    }
    let res = exec_sql(
        storage,
        r#"UPDATE "document_history_updates"
           SET update_id = ?4, rekey_count = rekey_count + 1
           WHERE app_kind = ?1 AND local_id = ?2 AND update_id = ?3
             AND origin IN ('local', 'outbox')"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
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

/// Deletes specific `document_history_updates` rows by primary key scoped to
/// `(app_kind, local_id)` (used when peer-refusal recovery folds consumed
/// local/outbox rows into a CAS-protected checkpoint and replaces them with a
/// fresh relay/rebased outbox row).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn delete_history_updates_by_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    row_ids: &[String],
) -> Result<(), RepoError> {
    if row_ids.is_empty() {
        return Ok(());
    }
    let batch: Vec<Vec<SqlValue>> = row_ids
        .iter()
        .map(|row_id| {
            vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(row_id.clone()),
            ]
        })
        .collect();
    run_in_savepoint(storage, "delete_history_updates", |tx| {
        let _ = tx.exec_many(
            r#"DELETE FROM "document_history_updates"
               WHERE app_kind = ?1 AND local_id = ?2 AND id = ?3"#,
            &batch,
        )?;
        Ok(())
    })
}
