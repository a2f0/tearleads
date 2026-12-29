//! Repositories for durable document history (`document_history_checkpoints`
//! and `document_history_updates`) including CAS checkpoints, queued-update
//! settlement, rekeying, and queue-preserving compaction.

use crate::ports::{SqlValue, StoragePort};

pub use super::history_queries::{
    get_history_checkpoint, has_queued_history_updates, list_history_tail_updates,
    list_history_tail_updates_bounded, list_push_attempted_history_update_ids,
    list_queued_history_updates,
};
use super::history_types::encode_update_state;
pub use super::history_types::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    SettledTailOrigin,
};
use super::typed_places::{keep_typed_places, preserve_typed_places};
use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, opt_text_bind, run_in_savepoint,
};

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
    append_history_updates_inner(storage, updates, true)
}

/// Appends sync-recovered outbox `document_history_updates` rows (peer recovery
/// or lost-own-op relay) while preserving existing `document_typed_places` rows
/// without narrowing, because no new user edit occurred.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`], [`RepoError::Storage`], or
/// [`RepoError::Schema`].
pub fn append_reemitted_history_updates<S: StoragePort + ?Sized>(
    storage: &mut S,
    updates: &[DocumentHistoryUpdate],
) -> Result<(), RepoError> {
    append_history_updates_inner(storage, updates, false)
}

fn append_history_updates_inner<S: StoragePort + ?Sized>(
    storage: &mut S,
    updates: &[DocumentHistoryUpdate],
    is_new_user_write: bool,
) -> Result<(), RepoError> {
    if updates.is_empty() {
        return Ok(());
    }
    let batch = encode_history_batch(updates)?;
    run_in_savepoint(storage, "append_doc_updates", |tx| {
        for update in updates {
            if !matches!(update.state, HistoryUpdateState::SettledTail { .. }) {
                if is_new_user_write {
                    keep_typed_places(tx, &update.app_kind, &update.local_id)?;
                } else {
                    preserve_typed_places(tx, &update.app_kind, &update.local_id)?;
                }
            }
        }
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
                   partial_end_version_vector = NULL,
                   push_attempted = 0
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

fn exec_scoped_id_batch<S: StoragePort + ?Sized>(
    storage: &mut S,
    savepoint: &str,
    sql: &str,
    app_kind: &str,
    local_id: &str,
    ids: &[String],
) -> Result<(), RepoError> {
    if ids.is_empty() {
        return Ok(());
    }
    let batch: Vec<Vec<SqlValue>> = ids
        .iter()
        .map(|id| {
            vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(id.clone()),
            ]
        })
        .collect();
    run_in_savepoint(storage, savepoint, |tx| {
        let _ = tx.exec_many(sql, &batch)?;
        Ok(())
    })
}

/// Durably marks queued rows in `(app_kind, local_id)` as transmitted
/// (`push_attempted = 1`) before sending them to the server so a lost
/// acknowledgement cannot be coalesced into a fresh `update_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn mark_queued_history_updates_push_attempted<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    update_ids: &[String],
) -> Result<(), RepoError> {
    exec_scoped_id_batch(
        storage,
        "mark_push_attempted",
        r#"UPDATE "document_history_updates"
           SET push_attempted = 1
           WHERE app_kind = ?1 AND local_id = ?2 AND update_id = ?3"#,
        app_kind,
        local_id,
        update_ids,
    )
}

/// Rekeys a poisoned queued update id scoped by `(app_kind, local_id)` to
/// `new_update_id`, clears `push_attempted`, and increments `rekey_count`.
/// Returns `true` if updated.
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
        return Err(RepoError::invalid_input("new_update_id must not be empty"));
    }
    let res = exec_sql(
        storage,
        r#"UPDATE "document_history_updates"
           SET update_id = ?4, rekey_count = rekey_count + 1, push_attempted = 0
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

/// Atomically replaces a consecutive run of `'local'` queued history updates
/// (`member_update_ids`, `len >= 2`) with one merged `'local'` update keeping
/// the first member's queue position. Returns `true` when all members were
/// still queued `'local'` rows and the replacement succeeded.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] or [`RepoError::Storage`].
#[allow(clippy::too_many_arguments)]
pub fn replace_queued_history_updates<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    member_update_ids: &[String],
    new_update_id: &str,
    merged_update_data: &str,
    partial_start_vv: &str,
    partial_end_vv: &str,
    rekey_count: i64,
) -> Result<bool, RepoError> {
    if member_update_ids.len() < 2 || new_update_id.is_empty() || merged_update_data.is_empty() {
        return Err(RepoError::invalid_input(
            "replace_queued_history_updates requires >= 2 members and non-empty payload",
        ));
    }
    let Some((first_id, rest_ids)) = member_update_ids.split_first() else {
        return Err(RepoError::invalid_input(
            "replace_queued_history_updates requires >= 2 members and non-empty payload",
        ));
    };
    run_in_savepoint(storage, "replace_queued_updates", |tx| {
        let mut present = 0usize;
        for chunk in member_update_ids.chunks(SQLITE_IN_BATCH_SIZE) {
            let ph = in_placeholders(3, chunk.len());
            let mut bindings = Vec::with_capacity(2 + chunk.len());
            bindings.push(SqlValue::Text(app_kind.to_owned()));
            bindings.push(SqlValue::Text(local_id.to_owned()));
            for uid in chunk {
                bindings.push(SqlValue::Text(uid.clone()));
            }
            let res = exec_sql(
                tx,
                &format!(
                    r#"SELECT COUNT(*) AS cnt FROM "document_history_updates"
                       WHERE app_kind = ?1 AND local_id = ?2 AND origin = 'local'
                         AND push_attempted = 0
                         AND update_id IN ({ph})"#
                ),
                bindings,
            )?;
            let count = match res.rows.first().and_then(|r| r.columns.get("cnt")) {
                Some(SqlValue::Integer(n)) => *n,
                _ => 0,
            };
            present = present.saturating_add(usize::try_from(count).unwrap_or(0));
        }
        if present != member_update_ids.len() {
            return Ok(false);
        }
        let updated = exec_sql(
            tx,
            r#"UPDATE "document_history_updates"
               SET id = 'local:' || ?4,
                   update_id = ?4,
                   update_data = ?5,
                   partial_start_version_vector = ?6,
                   partial_end_version_vector = ?7,
                   rekey_count = ?8
               WHERE app_kind = ?1 AND local_id = ?2 AND update_id = ?3 AND origin = 'local'"#,
            vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(first_id.clone()),
                SqlValue::Text(new_update_id.to_owned()),
                SqlValue::Text(merged_update_data.to_owned()),
                SqlValue::Text(partial_start_vv.to_owned()),
                SqlValue::Text(partial_end_vv.to_owned()),
                SqlValue::Integer(rekey_count),
            ],
        )?;
        if updated.rows_affected != 1 {
            return Ok(false);
        }
        for chunk in rest_ids.chunks(SQLITE_IN_BATCH_SIZE) {
            let ph = in_placeholders(3, chunk.len());
            let mut bindings = Vec::with_capacity(2 + chunk.len());
            bindings.push(SqlValue::Text(app_kind.to_owned()));
            bindings.push(SqlValue::Text(local_id.to_owned()));
            for uid in chunk {
                bindings.push(SqlValue::Text(uid.clone()));
            }
            let _ = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "document_history_updates"
                       WHERE app_kind = ?1 AND local_id = ?2 AND origin = 'local'
                         AND update_id IN ({ph})"#
                ),
                bindings,
            )?;
        }
        Ok(true)
    })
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
    exec_scoped_id_batch(
        storage,
        "delete_history_updates",
        r#"DELETE FROM "document_history_updates"
           WHERE app_kind = ?1 AND local_id = ?2 AND id = ?3"#,
        app_kind,
        local_id,
        row_ids,
    )
}
