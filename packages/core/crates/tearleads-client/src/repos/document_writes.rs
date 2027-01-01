//! Writes of the `documents` runtime metadata row.

use crate::ports::{SqlQuery, StoragePort};

use super::documents::DocumentRecord;
use super::{RepoError, binds};

const UPSERT_DOCUMENT: &str = r#"INSERT INTO "documents" (
             app_kind, local_id, document_id, access_epoch, access_state_hash,
             effective_access_level, last_commit_lsn, pending_base_version,
             pull_continuation, peer_salt, committed_version, recovery_generation,
             recovery_document_id, snapshot_end_version, restored_from_backup,
             sync_failure_code, sync_failure_message, sync_failure_attempted_at, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
           ON CONFLICT (app_kind, local_id) DO UPDATE SET
             document_id = excluded.document_id,
             access_epoch = excluded.access_epoch,
             access_state_hash = excluded.access_state_hash,
             effective_access_level = excluded.effective_access_level,
             last_commit_lsn = excluded.last_commit_lsn,
             pending_base_version = excluded.pending_base_version,
             pull_continuation = excluded.pull_continuation,
             peer_salt = excluded.peer_salt,
             committed_version = excluded.committed_version,
             recovery_generation = excluded.recovery_generation,
             recovery_document_id = excluded.recovery_document_id,
             snapshot_end_version = excluded.snapshot_end_version,
             restored_from_backup = CASE
               WHEN documents.sync_failure_code = 'remotely_purged' THEN documents.restored_from_backup
               ELSE excluded.restored_from_backup
             END,
             sync_failure_code = CASE
               WHEN documents.sync_failure_code = 'remotely_purged' THEN documents.sync_failure_code
               ELSE excluded.sync_failure_code
             END,
             sync_failure_message = CASE
               WHEN documents.sync_failure_code = 'remotely_purged' THEN documents.sync_failure_message
               ELSE excluded.sync_failure_message
             END,
             sync_failure_attempted_at = CASE
               WHEN documents.sync_failure_code = 'remotely_purged' THEN documents.sync_failure_attempted_at
               ELSE excluded.sync_failure_attempted_at
             END,
             updated_at = excluded.updated_at
           WHERE documents.recovery_generation <= excluded.recovery_generation"#;

/// [`UPSERT_DOCUMENT`], of the same bindings, for a stored row that differs in
/// no other column than the two it writes. No index holds either.
const TOUCH_DOCUMENT: &str = r#"UPDATE "documents" SET last_commit_lsn = ?7, updated_at = ?19
   WHERE app_kind = ?1 AND local_id = ?2
     AND (document_id, access_epoch, access_state_hash, effective_access_level,
          pending_base_version, pull_continuation, peer_salt, committed_version,
          recovery_generation, recovery_document_id, snapshot_end_version, restored_from_backup,
          sync_failure_code, sync_failure_message, sync_failure_attempted_at)
       IS (?3, ?4, ?5, ?6, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)"#;

fn document_write(sql: &str, doc: &DocumentRecord) -> Result<SqlQuery, RepoError> {
    let failure = doc.sync_failure.encode()?;
    Ok(SqlQuery {
        sql: sql.to_owned(),
        bindings: binds![
            &doc.app_kind,
            &doc.local_id,
            &doc.document_id,
            doc.access_epoch,
            &doc.access_state_hash,
            &doc.effective_access_level,
            &doc.last_commit_lsn,
            &doc.pending_base_version,
            &doc.pull_continuation,
            &doc.peer_salt,
            &doc.committed_version,
            doc.recovery_generation,
            &doc.recovery_document_id,
            &doc.snapshot_end_version,
            doc.restored_from_backup,
            failure.code,
            failure.message,
            failure.attempted_at,
            &doc.updated_at
        ],
    })
}

/// Inserts or updates a `documents` runtime metadata row while honoring both:
/// - the `recovery_generation` fence (a stale writer with a lower
///   `recovery_generation` leaves the stored row untouched and returns `false`),
/// - the terminal `remotely_purged` guard (never overwrites `restored_from_backup`
///   or `sync_failure_*` once `sync_failure_code = 'remotely_purged'`).
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] or [`RepoError::Storage`].
pub fn upsert_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &DocumentRecord,
) -> Result<bool, RepoError> {
    let write = document_write(UPSERT_DOCUMENT, doc)?;
    Ok(storage.exec(&write)?.rows_affected > 0)
}

/// Writes `doc` as [`upsert_document`] does, for a caller that often finds only
/// `last_commit_lsn` and `updated_at` moved: the indexes are then left alone.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] or [`RepoError::Storage`].
pub fn touch_or_upsert_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &DocumentRecord,
) -> Result<bool, RepoError> {
    let mut write = document_write(TOUCH_DOCUMENT, doc)?;
    if storage.exec(&write)?.rows_affected == 0 {
        UPSERT_DOCUMENT.clone_into(&mut write.sql);
        return Ok(storage.exec(&write)?.rows_affected > 0);
    }
    Ok(true)
}
