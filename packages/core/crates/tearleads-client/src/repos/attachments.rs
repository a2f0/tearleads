//! Repositories for `document_pending_attachments` and
//! `document_attachment_blob_projection`.

use crate::ports::{SqlValue, StoragePort};

use super::typed_places::keep_typed_places;
use super::{
    RepoError, exec_sql, opt_i64, opt_i64_bind, opt_text, opt_text_bind, req_bool, req_i64,
    req_text, run_in_savepoint,
};

/// Multipart stage parameters attached to a staged pending attachment upload
/// (matches `attachmentRows.ts`: `upload_part_size` and `upload_stage_id` are
/// always set together and only when an upload identity is present).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedMultipartUpload {
    /// Part size in bytes for multipart blob upload.
    pub part_size: i64,
    /// Server multipart upload stage token.
    pub stage_id: String,
}

/// Complete staged upload identity for a pending attachment (matches
/// `attachmentRows.ts`: all five core identity columns are populated together).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedAttachmentUpload {
    /// Staged server blob id.
    pub blob_id: String,
    /// Base64 wrapped/raw upload content key.
    pub content_key: String,
    /// Base64 upload IV / nonce seed.
    pub iv: String,
    /// Document content key epoch used for staging.
    pub content_key_epoch: i64,
    /// Hex SHA-256 confirmed during upload.
    pub plaintext_sha256: String,
    /// Optional multipart stage parameters.
    pub multipart: Option<StagedMultipartUpload>,
}

/// Pending attachment upload row in `document_pending_attachments`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingAttachmentRecord {
    /// Local document id owning the attachment.
    pub local_id: String,
    /// Stable slot id inside the document.
    pub slot_id: String,
    /// Original attachment filename.
    pub name: String,
    /// Optional MIME type.
    pub mime_type: Option<String>,
    /// Local encrypted blob store key.
    pub storage_key: String,
    /// Plaintext byte length.
    pub byte_length: i64,
    /// Lowercase hex SHA-256 of the plaintext bytes.
    pub content_sha256: String,
    /// ISO-8601 creation timestamp.
    pub created_at: String,
    /// Whether requeued after an earlier upload/bind cycle.
    pub requeued: bool,
    /// Complete staged upload state, or `None` before upload staging begins.
    pub upload: Option<StagedAttachmentUpload>,
}

#[path = "attachments_given_up.rs"]
mod given_up;
pub use given_up::give_up_pending_attachment;

/// Upserts a `document_pending_attachments` row keyed by `(local_id, slot_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn upsert_pending_attachment<S: StoragePort + ?Sized>(
    storage: &mut S,
    record: &PendingAttachmentRecord,
) -> Result<(), RepoError> {
    let (blob_id, content_key, iv, epoch, part_size, plaintext_sha, stage_id) = match &record.upload
    {
        None => (None, None, None, None, None, None, None),
        Some(u) => (
            Some(u.blob_id.as_str()),
            Some(u.content_key.as_str()),
            Some(u.iv.as_str()),
            Some(u.content_key_epoch),
            u.multipart.as_ref().map(|m| m.part_size),
            Some(u.plaintext_sha256.as_str()),
            u.multipart.as_ref().map(|m| m.stage_id.as_str()),
        ),
    };
    keep_typed_places(storage, "documents", &record.local_id)?;
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "document_pending_attachments" (
             local_id, slot_id, name, mime_type, storage_key, byte_length, content_sha256,
             created_at, requeued, upload_blob_id, upload_content_key, upload_iv,
             upload_content_key_epoch, upload_part_size, upload_plaintext_sha256, upload_stage_id
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
           ON CONFLICT (local_id, slot_id) DO UPDATE SET
             name = excluded.name,
             mime_type = excluded.mime_type,
             storage_key = excluded.storage_key,
             byte_length = excluded.byte_length,
             content_sha256 = excluded.content_sha256,
             requeued = excluded.requeued,
             upload_blob_id = excluded.upload_blob_id,
             upload_content_key = excluded.upload_content_key,
             upload_iv = excluded.upload_iv,
             upload_content_key_epoch = excluded.upload_content_key_epoch,
             upload_part_size = excluded.upload_part_size,
             upload_plaintext_sha256 = excluded.upload_plaintext_sha256,
             upload_stage_id = excluded.upload_stage_id"#,
        vec![
            SqlValue::Text(record.local_id.clone()),
            SqlValue::Text(record.slot_id.clone()),
            SqlValue::Text(record.name.clone()),
            opt_text_bind(record.mime_type.as_deref()),
            SqlValue::Text(record.storage_key.clone()),
            SqlValue::Integer(record.byte_length),
            SqlValue::Text(record.content_sha256.clone()),
            SqlValue::Text(record.created_at.clone()),
            SqlValue::Integer(i64::from(record.requeued)),
            opt_text_bind(blob_id),
            opt_text_bind(content_key),
            opt_text_bind(iv),
            opt_i64_bind(epoch),
            opt_i64_bind(part_size),
            opt_text_bind(plaintext_sha),
            opt_text_bind(stage_id),
        ],
    )?;
    Ok(())
}

fn decode_staged_upload(
    row: &crate::ports::SqlRow,
) -> Result<Option<StagedAttachmentUpload>, RepoError> {
    let blob_id = opt_text(row, "document_pending_attachments", "upload_blob_id")?;
    let content_key = opt_text(row, "document_pending_attachments", "upload_content_key")?;
    let iv = opt_text(row, "document_pending_attachments", "upload_iv")?;
    let epoch = opt_i64(
        row,
        "document_pending_attachments",
        "upload_content_key_epoch",
    )?;
    let part_size = opt_i64(row, "document_pending_attachments", "upload_part_size")?;
    let plaintext_sha = opt_text(
        row,
        "document_pending_attachments",
        "upload_plaintext_sha256",
    )?;
    let stage_id = opt_text(row, "document_pending_attachments", "upload_stage_id")?;

    let multipart = match (part_size, stage_id) {
        (None, None) => None,
        (Some(part_size), Some(stage_id)) => Some(StagedMultipartUpload {
            part_size,
            stage_id,
        }),
        _ => {
            return Err(RepoError::CorruptRow {
                table: "document_pending_attachments",
                column: "upload_stage_id",
                detail: "incomplete multipart upload identity".to_owned(),
            });
        }
    };
    match (blob_id, content_key, iv, epoch, plaintext_sha) {
        (None, None, None, None, None) => {
            if multipart.is_some() {
                return Err(RepoError::CorruptRow {
                    table: "document_pending_attachments",
                    column: "upload_part_size",
                    detail: "multipart identity present without upload identity".to_owned(),
                });
            }
            Ok(None)
        }
        (
            Some(blob_id),
            Some(content_key),
            Some(iv),
            Some(content_key_epoch),
            Some(plaintext_sha256),
        ) => Ok(Some(StagedAttachmentUpload {
            blob_id,
            content_key,
            iv,
            content_key_epoch,
            plaintext_sha256,
            multipart,
        })),
        _ => Err(RepoError::CorruptRow {
            table: "document_pending_attachments",
            column: "upload_blob_id",
            detail: "incomplete staged upload identity".to_owned(),
        }),
    }
}

/// Lists pending attachments for `local_id` ordered by `created_at ASC, slot_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_pending_attachments<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<Vec<PendingAttachmentRecord>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT local_id, slot_id, name, mime_type, storage_key, byte_length, content_sha256,
                  created_at, requeued, upload_blob_id, upload_content_key, upload_iv,
                  upload_content_key_epoch, upload_part_size, upload_plaintext_sha256, upload_stage_id
           FROM "document_pending_attachments"
           WHERE local_id = ?1 ORDER BY created_at ASC, slot_id ASC"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    res.rows
        .iter()
        .map(|row| {
            Ok(PendingAttachmentRecord {
                local_id: req_text(row, "document_pending_attachments", "local_id")?,
                slot_id: req_text(row, "document_pending_attachments", "slot_id")?,
                name: req_text(row, "document_pending_attachments", "name")?,
                mime_type: opt_text(row, "document_pending_attachments", "mime_type")?,
                storage_key: req_text(row, "document_pending_attachments", "storage_key")?,
                byte_length: req_i64(row, "document_pending_attachments", "byte_length")?,
                content_sha256: req_text(row, "document_pending_attachments", "content_sha256")?,
                created_at: req_text(row, "document_pending_attachments", "created_at")?,
                requeued: req_bool(row, "document_pending_attachments", "requeued")?,
                upload: decode_staged_upload(row)?,
            })
        })
        .collect()
}

/// Projected local blob reference in `document_attachment_blob_projection`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentBlobProjectionRecord {
    /// Local document id.
    pub local_id: String,
    /// Stable slot id.
    pub slot_id: String,
    /// Server blob id once synced.
    pub blob_id: Option<String>,
    /// Local encrypted blob store key.
    pub storage_key: String,
    /// Optional MIME type.
    pub mime_type: Option<String>,
    /// Plaintext byte length.
    pub byte_length: i64,
    /// Lowercase hex SHA-256 of the plaintext bytes.
    pub content_sha256: String,
    /// ISO-8601 update timestamp.
    pub updated_at: String,
    /// ISO-8601 timestamp when detached from document content (`None` while live).
    pub detached_at: Option<String>,
}

/// Upserts a `document_attachment_blob_projection` row keyed by `(local_id, slot_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn upsert_attachment_blob_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    record: &AttachmentBlobProjectionRecord,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "document_attachment_blob_projection" (
             local_id, slot_id, blob_id, storage_key, mime_type, byte_length,
             content_sha256, updated_at, detached_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
           ON CONFLICT (local_id, slot_id) DO UPDATE SET
             blob_id = excluded.blob_id,
             storage_key = excluded.storage_key,
             mime_type = excluded.mime_type,
             byte_length = excluded.byte_length,
             content_sha256 = excluded.content_sha256,
             updated_at = excluded.updated_at,
             detached_at = excluded.detached_at"#,
        vec![
            SqlValue::Text(record.local_id.clone()),
            SqlValue::Text(record.slot_id.clone()),
            opt_text_bind(record.blob_id.as_deref()),
            SqlValue::Text(record.storage_key.clone()),
            opt_text_bind(record.mime_type.as_deref()),
            SqlValue::Integer(record.byte_length),
            SqlValue::Text(record.content_sha256.clone()),
            SqlValue::Text(record.updated_at.clone()),
            opt_text_bind(record.detached_at.as_deref()),
        ],
    )?;
    Ok(())
}

/// Lists all attachment blob projections referencing `storage_key` using
/// `document_attachment_blob_projection_storage_key_idx`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_attachment_projections_by_storage_key<S: StoragePort + ?Sized>(
    storage: &mut S,
    storage_key: &str,
) -> Result<Vec<AttachmentBlobProjectionRecord>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT local_id, slot_id, blob_id, storage_key, mime_type, byte_length,
                  content_sha256, updated_at, detached_at
           FROM "document_attachment_blob_projection"
           WHERE storage_key = ?1 ORDER BY local_id ASC, slot_id ASC"#,
        vec![SqlValue::Text(storage_key.to_owned())],
    )?;
    decode_attachment_projection_rows(&res.rows)
}

/// Deletes a `document_pending_attachments` row keyed by `(local_id, slot_id)`.
/// Returns `true` if a row existed and was removed.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_pending_attachment<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    slot_id: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "document_pending_attachments" WHERE local_id = ?1 AND slot_id = ?2"#,
        vec![
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(slot_id.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Returns `true` iff a `document_pending_attachments` row for `(local_id, slot_id)`
/// still exists with matching `(storage_key, upload_blob_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn pending_attachment_matches<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    slot_id: &str,
    expected_storage_key: &str,
    expected_upload_blob_id: Option<&str>,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 1 FROM "document_pending_attachments"
           WHERE local_id = ?1 AND slot_id = ?2 AND storage_key = ?3
             AND ((?4 IS NULL AND upload_blob_id IS NULL) OR upload_blob_id = ?4)
           LIMIT 1"#,
        vec![
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(slot_id.to_owned()),
            SqlValue::Text(expected_storage_key.to_owned()),
            opt_text_bind(expected_upload_blob_id),
        ],
    )?;
    Ok(!res.rows.is_empty())
}

/// Atomically updates ONLY the staged upload columns of an existing
/// `document_pending_attachments` row when `(storage_key, upload_blob_id)` match.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn update_pending_attachment_upload_if_matching<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    slot_id: &str,
    expected_storage_key: &str,
    expected_upload_blob_id: Option<&str>,
    next_upload: &StagedAttachmentUpload,
) -> Result<bool, RepoError> {
    let part_size = next_upload.multipart.as_ref().map(|m| m.part_size);
    let stage_id = next_upload.multipart.as_ref().map(|m| m.stage_id.as_str());
    let res = exec_sql(
        storage,
        r#"UPDATE "document_pending_attachments"
           SET upload_blob_id = ?5,
               upload_content_key = ?6,
               upload_iv = ?7,
               upload_content_key_epoch = ?8,
               upload_part_size = ?9,
               upload_plaintext_sha256 = ?10,
               upload_stage_id = ?11
           WHERE local_id = ?1 AND slot_id = ?2
             AND storage_key = ?3
             AND ((?4 IS NULL AND upload_blob_id IS NULL) OR upload_blob_id = ?4)"#,
        vec![
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(slot_id.to_owned()),
            SqlValue::Text(expected_storage_key.to_owned()),
            opt_text_bind(expected_upload_blob_id),
            SqlValue::Text(next_upload.blob_id.clone()),
            SqlValue::Text(next_upload.content_key.clone()),
            SqlValue::Text(next_upload.iv.clone()),
            SqlValue::Integer(next_upload.content_key_epoch),
            opt_i64_bind(part_size),
            SqlValue::Text(next_upload.plaintext_sha256.clone()),
            opt_text_bind(stage_id),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Atomically promotes a bound attachment projection and deletes its matching
/// pending upload row inside one SQLite savepoint.
///
/// Returns `Ok(false)` without modifying SQLite if the pending row is already
/// absent (slot removed/already promoted while upload was in flight) or was
/// replaced by a newer pending row with a different `storage_key`, a different
/// `upload_blob_id`, or (when `upload_blob_id` is unset) a different
/// `content_sha256`.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::CorruptRow`], or [`RepoError::Schema`].
pub fn commit_bound_attachment_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    record: &AttachmentBlobProjectionRecord,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "commit_bound_attachment", |tx| {
        let existing = exec_sql(
            tx,
            r#"SELECT storage_key, upload_blob_id, content_sha256
               FROM "document_pending_attachments"
               WHERE local_id = ?1 AND slot_id = ?2"#,
            vec![
                SqlValue::Text(record.local_id.clone()),
                SqlValue::Text(record.slot_id.clone()),
            ],
        )?;
        let Some(row) = existing.rows.first() else {
            return Ok(false);
        };
        let pending_key = req_text(row, "document_pending_attachments", "storage_key")?;
        let pending_blob_id = opt_text(row, "document_pending_attachments", "upload_blob_id")?;
        let pending_sha = req_text(row, "document_pending_attachments", "content_sha256")?;
        let identity_matches = match pending_blob_id {
            Some(ref bid) => record.blob_id.as_deref() == Some(bid.as_str()),
            None => pending_sha == record.content_sha256,
        };
        if pending_key != record.storage_key || !identity_matches {
            return Ok(false);
        }
        let _ = delete_pending_attachment(tx, &record.local_id, &record.slot_id)?;
        upsert_attachment_blob_projection(tx, record)?;
        Ok(true)
    })
}

/// Lists attachment blob projections for `local_id` ordered by `slot_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_attachment_blob_projections<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<Vec<AttachmentBlobProjectionRecord>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT local_id, slot_id, blob_id, storage_key, mime_type, byte_length, content_sha256, updated_at, detached_at FROM "document_attachment_blob_projection" WHERE local_id = ?1 ORDER BY slot_id ASC"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    decode_attachment_projection_rows(&res.rows)
}

fn decode_attachment_projection_rows(
    rows: &[crate::ports::SqlRow],
) -> Result<Vec<AttachmentBlobProjectionRecord>, RepoError> {
    rows.iter()
        .map(|row| {
            Ok(AttachmentBlobProjectionRecord {
                local_id: req_text(row, "document_attachment_blob_projection", "local_id")?,
                slot_id: req_text(row, "document_attachment_blob_projection", "slot_id")?,
                blob_id: opt_text(row, "document_attachment_blob_projection", "blob_id")?,
                storage_key: req_text(row, "document_attachment_blob_projection", "storage_key")?,
                mime_type: opt_text(row, "document_attachment_blob_projection", "mime_type")?,
                byte_length: req_i64(row, "document_attachment_blob_projection", "byte_length")?,
                content_sha256: req_text(
                    row,
                    "document_attachment_blob_projection",
                    "content_sha256",
                )?,
                updated_at: req_text(row, "document_attachment_blob_projection", "updated_at")?,
                detached_at: opt_text(row, "document_attachment_blob_projection", "detached_at")?,
            })
        })
        .collect()
}
