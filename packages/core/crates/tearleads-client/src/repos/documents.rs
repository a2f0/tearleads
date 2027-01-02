//! Repositories for `documents`, `document_projection`,
//! `document_projection_text`, and `document_container_projection`.

use crate::ports::{SqlRow, StoragePort};

use super::{
    RepoError, binds, exec_changed, opt_text, query_all, query_first, req_text, row_exists,
    run_in_savepoint, run_sql, text_binds,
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
    replace_document_container_links, update_document_projection_container,
    upsert_contact_projection, upsert_document_projection,
};
pub use super::document_writes::{touch_or_upsert_document, upsert_document};

/// Terminal refusal code that cannot be overwritten or cleared by retries.
pub const REMOTELY_PURGED_REFUSAL_CODE: &str = "remotely_purged";

/// Parked create-conflict refusal code; cleared only on relink or reset.
pub const FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE: &str = "foreign_document_create";

/// `sync_failure_code` of a document with edits that its user may no longer send.
pub const WRITE_ACCESS_DENIED_REFUSAL_CODE: &str = "write_access_denied";

/// Holds a document that was put in a folder because of a role that its signed
/// head refutes; cleared only when the document moves to another folder.
pub const REFUTED_FOLDER_ROLE_REFUSAL_CODE: &str = "folder_role_refuted";

/// `sync_failure_code` recorded when a document attachment's committed object
/// bytes are missing from server storage (`409 blob_bytes_missing`).
pub const BLOB_BYTES_MISSING_REFUSAL_CODE: &str = "blob_bytes_missing";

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

pub(super) struct EncodedSyncFailure<'a> {
    pub(super) code: Option<&'a str>,
    pub(super) message: Option<&'a str>,
    pub(super) attempted_at: Option<&'a str>,
}

impl DocumentSyncFailure {
    /// Whether only the user's own edits are held up, because they may not be sent.
    #[must_use]
    pub fn is_write_access_denied(&self) -> bool {
        let Self::Failed { code, .. } = self else {
            return false;
        };
        code.as_deref() == Some(WRITE_ACCESS_DENIED_REFUSAL_CODE)
    }

    /// Whether this failure records missing server-side attachment bytes.
    #[must_use]
    pub fn is_blob_bytes_missing(&self) -> bool {
        let Self::Failed { code, .. } = self else {
            return false;
        };
        code.as_deref() == Some(BLOB_BYTES_MISSING_REFUSAL_CODE)
    }

    pub(super) fn encode(&self) -> Result<EncodedSyncFailure<'_>, RepoError> {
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
            _ => Err(RepoError::corrupt_row(
                "documents",
                "sync_failure_code",
                "partially populated sync_failure_* columns".to_owned(),
            )),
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

impl DocumentRecord {
    /// The row of a document that is not on the server yet and has no content.
    #[must_use]
    pub fn new(
        app_kind: &str,
        local_id: &str,
        effective_access_level: &str,
        now_iso: &str,
    ) -> Self {
        Self {
            app_kind: app_kind.to_owned(),
            local_id: local_id.to_owned(),
            document_id: None,
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: effective_access_level.to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: now_iso.to_owned(),
        }
    }

    /// Returns `true` when this document has never completed a server sync
    /// commit or pull (`last_commit_lsn` and `committed_version` both absent),
    /// including a `409`-adopted document before its first sync completes.
    #[must_use]
    pub const fn is_never_synced(&self) -> bool {
        self.last_commit_lsn.is_none() && self.committed_version.is_none()
    }
}

const SELECT_DOCUMENT_COLS: &str = "app_kind, local_id, document_id, access_epoch, \
    access_state_hash, effective_access_level, last_commit_lsn, pending_base_version, \
    pull_continuation, peer_salt, committed_version, recovery_generation, recovery_document_id, \
    snapshot_end_version, restored_from_backup, sync_failure_code, sync_failure_message, \
    sync_failure_attempted_at, updated_at";

fn decode_document(row: &SqlRow) -> Result<DocumentRecord, RepoError> {
    let mut r = super::RowReader::new(row, "documents");
    let rec = DocumentRecord {
        app_kind: r.req_text("app_kind"),
        local_id: r.req_text("local_id"),
        document_id: r.opt_text("document_id"),
        access_epoch: r.req_i64("access_epoch"),
        access_state_hash: r.opt_text("access_state_hash"),
        effective_access_level: r.req_text("effective_access_level"),
        last_commit_lsn: r.opt_text("last_commit_lsn"),
        pending_base_version: r.opt_text("pending_base_version"),
        pull_continuation: r.opt_text("pull_continuation"),
        peer_salt: r.opt_text("peer_salt"),
        committed_version: r.opt_text("committed_version"),
        recovery_generation: r.req_i64("recovery_generation"),
        recovery_document_id: r.opt_text("recovery_document_id"),
        snapshot_end_version: r.req_text("snapshot_end_version"),
        restored_from_backup: r.req_bool("restored_from_backup"),
        sync_failure: r.take_or(
            || DocumentSyncFailure::decode(row),
            DocumentSyncFailure::None,
        ),
        updated_at: r.req_text("updated_at"),
    };
    r.finish(rec)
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
    query_first(
        storage,
        &format!(
            r#"SELECT {SELECT_DOCUMENT_COLS} FROM "documents"
               WHERE app_kind = ?1 AND local_id = ?2"#
        ),
        text_binds(&[app_kind, local_id]),
        decode_document,
    )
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
    query_first(
        storage,
        &format!(
            r#"SELECT {SELECT_DOCUMENT_COLS} FROM "documents"
               WHERE app_kind = ?1 AND document_id = ?2
               ORDER BY local_id ASC LIMIT 1"#
        ),
        text_binds(&[app_kind, document_id]),
        decode_document,
    )
}

/// A local document whose first edits are held back from sync.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeldBirth {
    /// Local document id.
    pub local_id: String,
    /// ISO-8601 time of its oldest edit.
    pub held_since: String,
}

/// Lists the documents that were never sent and have no edit queued, longest
/// held first, using `documents_deferred_tail_idx`. `nothing_sent` is
/// the encoded empty version vector that such a document has as its base.
///
/// The user's own contact is left out. It waits for the sign-in, not for a
/// file, and goes out once the account's fields are filled in.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_held_births<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    nothing_sent: &str,
) -> Result<Vec<HeldBirth>, RepoError> {
    query_all(
        storage,
        r#"SELECT d.local_id, MIN(u.created_at) AS held_since FROM "documents" d
           JOIN "document_history_updates" u
             ON u.app_kind = d.app_kind AND u.local_id = d.local_id
           WHERE d.app_kind = ?1
             AND d.snapshot_end_version <> ''
             AND d.pending_base_version IS NOT d.snapshot_end_version
             AND d.pending_base_version = ?2
             AND d.document_id IS NULL
             AND d.local_id NOT LIKE 'self\_contact\_v1\_%' ESCAPE '\'
           GROUP BY d.local_id
           HAVING COUNT(u.update_id) = 0
           ORDER BY held_since ASC, d.local_id ASC"#,
        text_binds(&[app_kind, nothing_sent]),
        |row| {
            Ok(HeldBirth {
                local_id: req_text(row, "documents", "local_id")?,
                held_since: req_text(row, "document_history_updates", "held_since")?,
            })
        },
    )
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
    exec_changed(
        storage,
        r#"UPDATE "documents"
           SET sync_failure_code = ?3,
               sync_failure_message = ?4,
               sync_failure_attempted_at = ?5,
               updated_at = ?6
           WHERE app_kind = ?1 AND local_id = ?2
             AND (sync_failure_code IS NULL OR sync_failure_code <> ?7)"#,
        binds![
            app_kind,
            local_id,
            encoded.code,
            encoded.message,
            encoded.attempted_at,
            updated_at,
            REMOTELY_PURGED_REFUSAL_CODE
        ],
    )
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
        let scoped = text_binds(&[app_kind, local_id]);
        for sql in [
            r#"DELETE FROM "document_history_updates" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_history_checkpoints" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_recorded_attachment_slots" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_sync_progress" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_verified_attribution" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_void_updates" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_peer_preemptions" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_loro_isolation" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_loro_windows" WHERE app_kind = ?1 AND local_id = ?2"#,
            r#"DELETE FROM "document_typed_places" WHERE app_kind = ?1 AND local_id = ?2"#,
        ] {
            run_sql(tx, sql, scoped.clone())?;
        }
        let existing_server_id =
            get_document(tx, app_kind, local_id)?.and_then(|doc| doc.document_id);
        let by_local = text_binds(&[local_id]);
        for sql in [
            r#"DELETE FROM "document_container_projection" WHERE document_id = ?1"#,
            r#"DELETE FROM "document_attachment_blob_projection" WHERE local_id = ?1"#,
            r#"DELETE FROM "document_pending_attachments" WHERE local_id = ?1"#,
            r#"DELETE FROM "document_listing_revalidations" WHERE local_id = ?1"#,
            r#"DELETE FROM "local_intents" WHERE local_id = ?1 OR subject_id = ?1"#,
        ] {
            run_sql(tx, sql, by_local.clone())?;
        }
        if let Some(server_id) = existing_server_id
            && server_id != local_id
        {
            let by_server = binds![server_id];
            for sql in [
                r#"DELETE FROM "document_container_projection" WHERE document_id = ?1"#,
                r#"DELETE FROM "document_listing_revalidations" WHERE document_id = ?1"#,
                r#"DELETE FROM "local_intents" WHERE subject_id = ?1"#,
            ] {
                run_sql(tx, sql, by_server.clone())?;
            }
        }
        exec_changed(
            tx,
            r#"DELETE FROM "documents" WHERE app_kind = ?1 AND local_id = ?2"#,
            scoped,
        )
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
    let binds = text_binds(&[storage_key]);
    for sql in [
        r#"SELECT 1 FROM "document_attachment_blob_projection" WHERE storage_key = ?1 LIMIT 1"#,
        r#"SELECT 1 FROM "document_pending_attachments" WHERE storage_key = ?1 LIMIT 1"#,
    ] {
        if row_exists(storage, sql, binds.clone())? {
            return Ok(true);
        }
    }
    Ok(false)
}
