//! Repositories for `documents`, `document_projection`,
//! `document_projection_text`, and `document_container_projection`.

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::{
    RepoError, exec_sql, opt_text, opt_text_bind, req_bool, req_i64, req_text, run_in_savepoint,
};

/// Terminal refusal code that cannot be overwritten or cleared by retries.
pub const REMOTELY_PURGED_REFUSAL_CODE: &str = "remotely_purged";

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
    /// Closed `SyncRefusalCode` when blocked or in recovery.
    pub sync_failure_code: Option<String>,
    /// Human-readable sync failure diagnostic.
    pub sync_failure_message: Option<String>,
    /// ISO-8601 timestamp of last sync failure.
    pub sync_failure_attempted_at: Option<String>,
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
        sync_failure_code: opt_text(row, "documents", "sync_failure_code")?,
        sync_failure_message: opt_text(row, "documents", "sync_failure_message")?,
        sync_failure_attempted_at: opt_text(row, "documents", "sync_failure_attempted_at")?,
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
/// Returns [`RepoError::Storage`].
pub fn upsert_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &DocumentRecord,
) -> Result<bool, RepoError> {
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
            opt_text_bind(doc.sync_failure_code.as_deref()),
            opt_text_bind(doc.sync_failure_message.as_deref()),
            opt_text_bind(doc.sync_failure_attempted_at.as_deref()),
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

/// Records a sync failure on `(app_kind, local_id)`, refusing to overwrite a
/// terminal `remotely_purged` status. Returns `true` if updated.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_document_sync_failure<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    failure_code: Option<&str>,
    failure_message: &str,
    attempted_at: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"UPDATE "documents"
           SET sync_failure_code = ?3,
               sync_failure_message = ?4,
               sync_failure_attempted_at = ?5,
               updated_at = ?5
           WHERE app_kind = ?1 AND local_id = ?2
             AND (sync_failure_code IS NULL OR sync_failure_code <> ?6)"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            opt_text_bind(failure_code),
            SqlValue::Text(failure_message.to_owned()),
            SqlValue::Text(attempted_at.to_owned()),
            SqlValue::Text(REMOTELY_PURGED_REFUSAL_CODE.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Clears a non-terminal sync failure on `(app_kind, local_id)`. Never clears
/// terminal `remotely_purged`. Returns `true` if cleared.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn clear_document_sync_failure<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    updated_at: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"UPDATE "documents"
           SET sync_failure_code = NULL,
               sync_failure_message = NULL,
               sync_failure_attempted_at = NULL,
               updated_at = ?3
           WHERE app_kind = ?1 AND local_id = ?2
             AND (sync_failure_code IS NULL OR sync_failure_code <> ?4)"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(updated_at.to_owned()),
            SqlValue::Text(REMOTELY_PURGED_REFUSAL_CODE.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Summary projection row in `document_projection`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentProjectionRecord {
    /// Stable local document id.
    pub local_id: String,
    /// Server document id when known.
    pub document_id: Option<String>,
    /// Primary container id (`None` when orphaned/unlinked).
    pub container_id: Option<String>,
    /// Fallback owning organization id when orphaned.
    pub organization_id: Option<String>,
    /// Document kind (`note`, `contact`, `calendar`, etc.).
    pub document_kind: String,
    /// Optional custom icon slug (`<pack>:<name>`).
    pub icon: Option<String>,
    /// Projected display title.
    pub title: String,
    /// ISO-8601 timestamp used for list ordering.
    pub updated_at: String,
}

/// Atomically replaces a document's projected container links in
/// `document_container_projection`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn replace_document_container_links<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    container_ids: &[&str],
    updated_at: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "replace_doc_links", |tx| {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_container_projection" WHERE document_id = ?1"#,
            vec![SqlValue::Text(document_id.to_owned())],
        )?;
        if !container_ids.is_empty() {
            let batch: Vec<Vec<SqlValue>> = container_ids
                .iter()
                .map(|cid| {
                    vec![
                        SqlValue::Text(document_id.to_owned()),
                        SqlValue::Text((*cid).to_owned()),
                        SqlValue::Text(updated_at.to_owned()),
                    ]
                })
                .collect();
            let _ = tx.exec_many(
                r#"INSERT OR IGNORE INTO "document_container_projection"
                     (document_id, container_id, updated_at)
                   VALUES (?1, ?2, ?3)"#,
                &batch,
            )?;
        }
        Ok(())
    })
}

/// Upserts `document_projection` and `document_projection_text` atomically.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn upsert_document_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    summary: &DocumentProjectionRecord,
    plain_text: &str,
    attachment_names_json: Option<&str>,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "upsert_doc_projection", |tx| {
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "document_projection"
                 (local_id, document_id, container_id, organization_id, document_kind, icon, title, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
               ON CONFLICT (local_id) DO UPDATE SET
                 document_id = excluded.document_id,
                 container_id = excluded.container_id,
                 organization_id = excluded.organization_id,
                 document_kind = excluded.document_kind,
                 icon = excluded.icon,
                 title = excluded.title,
                 updated_at = excluded.updated_at"#,
            vec![
                SqlValue::Text(summary.local_id.clone()),
                opt_text_bind(summary.document_id.as_deref()),
                opt_text_bind(summary.container_id.as_deref()),
                opt_text_bind(summary.organization_id.as_deref()),
                SqlValue::Text(summary.document_kind.clone()),
                opt_text_bind(summary.icon.as_deref()),
                SqlValue::Text(summary.title.clone()),
                SqlValue::Text(summary.updated_at.clone()),
            ],
        )?;
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "document_projection_text" (local_id, text, attachment_names)
               VALUES (?1, ?2, ?3)
               ON CONFLICT (local_id) DO UPDATE SET
                 text = excluded.text,
                 attachment_names = excluded.attachment_names"#,
            vec![
                SqlValue::Text(summary.local_id.clone()),
                SqlValue::Text(plain_text.to_owned()),
                opt_text_bind(attachment_names_json),
            ],
        )?;
        Ok(())
    })
}

/// Lists `document_projection` summaries in a container ordered newest-first
/// using `document_projection_container_updated_idx`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_document_projections_in_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Vec<DocumentProjectionRecord>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT local_id, document_id, container_id, organization_id,
                  document_kind, icon, title, updated_at
           FROM "document_projection"
           WHERE container_id = ?1
           ORDER BY updated_at DESC, local_id ASC"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    res.rows
        .iter()
        .map(|row| {
            Ok(DocumentProjectionRecord {
                local_id: req_text(row, "document_projection", "local_id")?,
                document_id: opt_text(row, "document_projection", "document_id")?,
                container_id: opt_text(row, "document_projection", "container_id")?,
                organization_id: opt_text(row, "document_projection", "organization_id")?,
                document_kind: req_text(row, "document_projection", "document_kind")?,
                icon: opt_text(row, "document_projection", "icon")?,
                title: req_text(row, "document_projection", "title")?,
                updated_at: req_text(row, "document_projection", "updated_at")?,
            })
        })
        .collect()
}
