//! Repositories for `document_pending_attachments` and
//! `document_attachment_blob_projection`.

use crate::ports::{SqlValue, StoragePort};

use super::{
    RepoError, exec_sql, opt_i64, opt_i64_bind, opt_text, opt_text_bind, req_bool, req_i64,
    req_text,
};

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
    /// Optional staged server blob id.
    pub upload_blob_id: Option<String>,
    /// Optional base64 wrapped/raw upload content key.
    pub upload_content_key: Option<String>,
    /// Optional base64 upload IV.
    pub upload_iv: Option<String>,
    /// Optional document content key epoch used for staging.
    pub upload_content_key_epoch: Option<i64>,
    /// Optional part size for multipart uploads.
    pub upload_part_size: Option<i64>,
    /// Optional hex SHA-256 confirmed during upload.
    pub upload_plaintext_sha256: Option<String>,
    /// Optional upload stage token.
    pub upload_stage_id: Option<String>,
}

/// Upserts a `document_pending_attachments` row keyed by `(local_id, slot_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn upsert_pending_attachment<S: StoragePort + ?Sized>(
    storage: &mut S,
    record: &PendingAttachmentRecord,
) -> Result<(), RepoError> {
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
            opt_text_bind(record.upload_blob_id.as_deref()),
            opt_text_bind(record.upload_content_key.as_deref()),
            opt_text_bind(record.upload_iv.as_deref()),
            opt_i64_bind(record.upload_content_key_epoch),
            opt_i64_bind(record.upload_part_size),
            opt_text_bind(record.upload_plaintext_sha256.as_deref()),
            opt_text_bind(record.upload_stage_id.as_deref()),
        ],
    )?;
    Ok(())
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
                upload_blob_id: opt_text(row, "document_pending_attachments", "upload_blob_id")?,
                upload_content_key: opt_text(
                    row,
                    "document_pending_attachments",
                    "upload_content_key",
                )?,
                upload_iv: opt_text(row, "document_pending_attachments", "upload_iv")?,
                upload_content_key_epoch: opt_i64(
                    row,
                    "document_pending_attachments",
                    "upload_content_key_epoch",
                )?,
                upload_part_size: opt_i64(row, "document_pending_attachments", "upload_part_size")?,
                upload_plaintext_sha256: opt_text(
                    row,
                    "document_pending_attachments",
                    "upload_plaintext_sha256",
                )?,
                upload_stage_id: opt_text(row, "document_pending_attachments", "upload_stage_id")?,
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
    res.rows
        .iter()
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
