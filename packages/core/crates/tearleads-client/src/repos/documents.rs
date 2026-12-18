//! Repositories for `documents`, `document_projection`,
//! `document_projection_text`, and `document_container_projection`.

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::{
    RepoError, exec_sql, opt_text, opt_text_bind, req_bool, req_i64, req_text, run_in_savepoint,
};

pub use super::document_avatar_projection::save_document_avatar_projection;
pub use super::document_create_targets::{
    clear_document_create_targets, list_document_create_targets, record_document_create_target,
};
pub use super::document_projections::{
    ContactProjectionRecord, DocumentProjectionRecord, decode_document_projection_row,
    delete_contact_projection, delete_document_projection, get_contact_projection,
    get_document_projection, has_secondary_document_projections, list_contact_projections,
    list_document_container_links, list_document_projections_in_container,
    replace_document_container_links, unlink_document_container,
    update_document_projection_container, upsert_contact_projection, upsert_document_projection,
};

/// Terminal refusal code that cannot be overwritten or cleared by retries.
pub const REMOTELY_PURGED_REFUSAL_CODE: &str = "remotely_purged";

/// Parked create-conflict refusal code; cleared only on relink or reset.
pub const FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE: &str = "foreign_document_create";

/// Sync-failure state stored in `documents.sync_failure_*`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocumentSyncFailure {
    /// No recorded sync failure (`sync_failure_*` columns are `NULL`).
    None,
    /// Non-purged failure (`code != "remotely_purged"`), including parked
    /// `FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE` conflicts kept readable/movable.
    Failed {
        /// Optional closed `SyncRefusalCode` (never `"remotely_purged"`).
        code: Option<String>,
        /// Human-readable sync failure diagnostic.
        message: String,
        /// ISO-8601 timestamp of last sync failure.
        attempted_at: String,
    },
    /// Terminal local lifecycle state (`sync_failure_code = "remotely_purged"`).
    /// Once entered, neither [`upsert_document`] nor [`set_document_sync_failure`]
    /// may overwrite or clear it.
    RemotelyPurged {
        /// Human-readable sync failure diagnostic.
        message: String,
        /// ISO-8601 timestamp of purge detection.
        attempted_at: String,
    },
}

struct EncodedSyncFailure<'a> {
    code: Option<&'a str>,
    message: Option<&'a str>,
    attempted_at: Option<&'a str>,
}

impl DocumentSyncFailure {
    fn encode(&self) -> Result<EncodedSyncFailure<'_>, RepoError> {
        match self {
            Self::None => Ok(EncodedSyncFailure {
                code: None,
                message: None,
                attempted_at: None,
            }),
            Self::Failed {
                code,
                message,
                attempted_at,
            } => {
                if code.as_deref() == Some(REMOTELY_PURGED_REFUSAL_CODE) {
                    return Err(RepoError::invalid_input(
                        "use DocumentSyncFailure::RemotelyPurged for remotely_purged",
                    ));
                }
                Ok(EncodedSyncFailure {
                    code: code.as_deref(),
                    message: Some(message.as_str()),
                    attempted_at: Some(attempted_at.as_str()),
                })
            }
            Self::RemotelyPurged {
                message,
                attempted_at,
            } => Ok(EncodedSyncFailure {
                code: Some(REMOTELY_PURGED_REFUSAL_CODE),
                message: Some(message.as_str()),
                attempted_at: Some(attempted_at.as_str()),
            }),
        }
    }

    fn decode(row: &SqlRow) -> Result<Self, RepoError> {
        let code = opt_text(row, "documents", "sync_failure_code")?;
        let message = opt_text(row, "documents", "sync_failure_message")?;
        let attempted_at = opt_text(row, "documents", "sync_failure_attempted_at")?;
        match (code, message, attempted_at) {
            (None, None, None) => Ok(Self::None),
            (Some(c), Some(message), Some(attempted_at)) if c == REMOTELY_PURGED_REFUSAL_CODE => {
                Ok(Self::RemotelyPurged {
                    message,
                    attempted_at,
                })
            }
            (code, Some(message), Some(attempted_at)) => Ok(Self::Failed {
                code,
                message,
                attempted_at,
            }),
            _ => Err(RepoError::CorruptRow {
                table: "documents",
                column: "sync_failure_code",
                detail: "partially populated sync_failure_* columns".to_owned(),
            }),
        }
    }
}

/// Runtime metadata row in `documents`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentRecord {
    /// Local domain namespace (`documents`, `container-metadata`, etc.).
    pub app_kind: String,
    /// Stable local id within `app_kind`.
    pub local_id: String,
    /// Server document id once synced (`None` while local-only).
    pub document_id: Option<String>,
    /// Latest persisted access epoch (`>= 1`).
    pub access_epoch: i64,
    /// Current document access state hash.
    pub access_state_hash: Option<String>,
    /// Effective access level (`read`, `write`, `admin`).
    pub effective_access_level: String,
    /// Last remote commit cursor applied.
    pub last_commit_lsn: Option<String>,
    /// Encoded outgoing-delta base version vector.
    pub pending_base_version: Option<String>,
    /// Encoded pull continuation cursor.
    pub pull_continuation: Option<String>,
    /// Writer peer rotation salt.
    pub peer_salt: Option<String>,
    /// Monotonic server-committed version vector.
    pub committed_version: Option<String>,
    /// Atomic raw-history recovery writer fence.
    pub recovery_generation: i64,
    /// Former server document id for post-purge recreation.
    pub recovery_document_id: Option<String>,
    /// Frontier end version vector of durable history content.
    pub snapshot_end_version: String,
    /// Whether restored from a `.tbu` backup awaiting live existence confirmation.
    pub restored_from_backup: bool,
    /// Closed sync-failure state (`None`, `Failed`, or terminal `RemotelyPurged`).
    pub sync_failure: DocumentSyncFailure,
    /// ISO-8601 last runtime update timestamp.
    pub updated_at: String,
}

const SELECT_DOCUMENT_COLS: &str = "app_kind, local_id, document_id, access_epoch, \
    access_state_hash, effective_access_level, last_commit_lsn, pending_base_version, \
    pull_continuation, peer_salt, committed_version, recovery_generation, recovery_document_id, \
    snapshot_end_version, restored_from_backup, sync_failure_code, sync_failure_message, \
    sync_failure_attempted_at, updated_at";

fn decode_document(row: &SqlRow) -> Result<DocumentRecord, RepoError> {
    Ok(DocumentRecord {
        app_kind: req_text(row, "documents", "app_kind")?,
        local_id: req_text(row, "documents", "local_id")?,
        document_id: opt_text(row, "documents", "document_id")?,
        access_epoch: req_i64(row, "documents", "access_epoch")?,
        access_state_hash: opt_text(row, "documents", "access_state_hash")?,
        effective_access_level: req_text(row, "documents", "effective_access_level")?,
        last_commit_lsn: opt_text(row, "documents", "last_commit_lsn")?,
        pending_base_version: opt_text(row, "documents", "pending_base_version")?,
        pull_continuation: opt_text(row, "documents", "pull_continuation")?,
        peer_salt: opt_text(row, "documents", "peer_salt")?,
        committed_version: opt_text(row, "documents", "committed_version")?,
        recovery_generation: req_i64(row, "documents", "recovery_generation")?,
        recovery_document_id: opt_text(row, "documents", "recovery_document_id")?,
        snapshot_end_version: req_text(row, "documents", "snapshot_end_version")?,
        restored_from_backup: req_bool(row, "documents", "restored_from_backup")?,
        sync_failure: DocumentSyncFailure::decode(row)?,
        updated_at: req_text(row, "documents", "updated_at")?,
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
    let failure = doc.sync_failure.encode()?;
    let res = exec_sql(
        storage,
        r#"INSERT INTO "documents" (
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
           WHERE documents.recovery_generation <= excluded.recovery_generation"#,
        vec![
            SqlValue::Text(doc.app_kind.clone()),
            SqlValue::Text(doc.local_id.clone()),
            opt_text_bind(doc.document_id.as_deref()),
            SqlValue::Integer(doc.access_epoch),
            opt_text_bind(doc.access_state_hash.as_deref()),
            SqlValue::Text(doc.effective_access_level.clone()),
            opt_text_bind(doc.last_commit_lsn.as_deref()),
            opt_text_bind(doc.pending_base_version.as_deref()),
            opt_text_bind(doc.pull_continuation.as_deref()),
            opt_text_bind(doc.peer_salt.as_deref()),
            opt_text_bind(doc.committed_version.as_deref()),
            SqlValue::Integer(doc.recovery_generation),
            opt_text_bind(doc.recovery_document_id.as_deref()),
            SqlValue::Text(doc.snapshot_end_version.clone()),
            SqlValue::Integer(i64::from(doc.restored_from_backup)),
            opt_text_bind(failure.code),
            opt_text_bind(failure.message),
            opt_text_bind(failure.attempted_at),
            SqlValue::Text(doc.updated_at.clone()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Fetches one `documents` row by `(app_kind, local_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Option<DocumentRecord>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT {SELECT_DOCUMENT_COLS} FROM "documents"
               WHERE app_kind = ?1 AND local_id = ?2"#
        ),
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    )?;
    res.rows.first().map(decode_document).transpose()
}

/// Finds a `documents` row by `(app_kind, document_id)` using
/// `documents_app_document_idx`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn find_document_by_server_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    document_id: &str,
) -> Result<Option<DocumentRecord>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT {SELECT_DOCUMENT_COLS} FROM "documents"
               WHERE app_kind = ?1 AND document_id = ?2
               ORDER BY local_id ASC LIMIT 1"#
        ),
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(document_id.to_owned()),
        ],
    )?;
    res.rows.first().map(decode_document).transpose()
}

/// Lists `(app_kind, local_id)` scopes with an unsettled deferred tail using
/// `documents_deferred_tail_idx`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_deferred_tail_document_scopes<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<(String, String)>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT app_kind, local_id FROM "documents"
           WHERE snapshot_end_version <> ''
             AND pending_base_version IS NOT snapshot_end_version
           ORDER BY app_kind ASC, local_id ASC"#,
        Vec::new(),
    )?;
    res.rows
        .iter()
        .map(|row| {
            Ok((
                req_text(row, "documents", "app_kind")?,
                req_text(row, "documents", "local_id")?,
            ))
        })
        .collect()
}

/// Transitions the `sync_failure` state on `(app_kind, local_id)` (recording
/// `Failed`, entering terminal `RemotelyPurged`, or clearing to `None`),
/// refusing to overwrite or clear a row already in terminal `RemotelyPurged`.
/// Returns `true` if updated.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] or [`RepoError::Storage`].
pub fn set_document_sync_failure<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    failure: &DocumentSyncFailure,
    updated_at: &str,
) -> Result<bool, RepoError> {
    let encoded = failure.encode()?;
    let res = exec_sql(
        storage,
        r#"UPDATE "documents"
           SET sync_failure_code = ?3,
               sync_failure_message = ?4,
               sync_failure_attempted_at = ?5,
               updated_at = ?6
           WHERE app_kind = ?1 AND local_id = ?2
             AND (sync_failure_code IS NULL OR sync_failure_code <> ?7)"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            opt_text_bind(encoded.code),
            opt_text_bind(encoded.message),
            opt_text_bind(encoded.attempted_at),
            SqlValue::Text(updated_at.to_owned()),
            SqlValue::Text(REMOTELY_PURGED_REFUSAL_CODE.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Deletes local document state, CRDT history, container links, attachment
/// projections, and sync/verdict metadata for `(app_kind, local_id)` inside a
/// savepoint. Returns `true` if a `documents` row existed.
///
/// Callers tearing down a full document should compose this with projection
/// teardown (`delete_document_projections`) inside the same savepoint.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_document_local_records<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "delete_doc_local", |tx| {
        let scoped = vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ];
        for sql in [
            r#"DELETE FROM "document_history_updates" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_history_checkpoints" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_recorded_attachment_slots" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_sync_progress" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_void_updates" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_peer_preemptions" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_loro_isolation" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_loro_windows" WHERE app_kind = ?1 AND local_id = ?2"#,
        ] {
            let _ = exec_sql(tx, sql, scoped.clone())?;
        }
        let existing_server_id =
            get_document(tx, app_kind, local_id)?.and_then(|doc| doc.document_id);
        let by_local = vec![SqlValue::Text(local_id.to_owned())];
        for sql in [
            r#"DELETE FROM "document_container_projection" WHERE document_id = ?1"#,
            r#"DELETE FROM "document_attachment_blob_projection" WHERE local_id = ?1"#,
            r#"DELETE FROM "document_pending_attachments" WHERE local_id = ?1"#,
            r#"DELETE FROM "document_listing_revalidations" WHERE local_id = ?1"#,
            r#"DELETE FROM "document_discovery_heads" WHERE document_id = ?1"#,
            r#"DELETE FROM "local_intents" WHERE local_id = ?1 OR subject_id = ?1"#,
        ] {
            let _ = exec_sql(tx, sql, by_local.clone())?;
        }
        if let Some(server_id) = existing_server_id
            && server_id != local_id
        {
            let by_server = vec![SqlValue::Text(server_id)];
            for sql in [
                r#"DELETE FROM "document_container_projection" WHERE document_id = ?1"#,
                r#"DELETE FROM "document_listing_revalidations" WHERE document_id = ?1"#,
                r#"DELETE FROM "document_discovery_heads" WHERE document_id = ?1"#,
                r#"DELETE FROM "local_intents" WHERE subject_id = ?1"#,
            ] {
                let _ = exec_sql(tx, sql, by_server.clone())?;
            }
        }
        let doc_del = exec_sql(
            tx,
            r#"DELETE FROM "documents" WHERE app_kind = ?1 AND local_id = ?2"#,
            scoped,
        )?;
        Ok(doc_del.rows_affected > 0)
    })
}

/// Returns `true` if `storage_key` is still referenced by any settled attachment
/// projection or unsynced pending attachment row.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn is_storage_key_referenced_by_any_attachment<S: StoragePort + ?Sized>(
    storage: &mut S,
    storage_key: &str,
) -> Result<bool, RepoError> {
    let binds = vec![SqlValue::Text(storage_key.to_owned())];
    for sql in [
        r#"SELECT 1 FROM "document_attachment_blob_projection" WHERE storage_key = ?1 LIMIT 1"#,
        r#"SELECT 1 FROM "document_pending_attachments" WHERE storage_key = ?1 LIMIT 1"#,
    ] {
        if !exec_sql(storage, sql, binds.clone())?.rows.is_empty() {
            return Ok(true);
        }
    }
    Ok(false)
}
