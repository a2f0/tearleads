//! Repository for `blob_thumbnails`: which local blobs have thumbnails in the
//! identity's thumbnail namespace (matches `attachmentThumbnailRows.ts`).

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_i64, req_text};

const TABLE: &str = "blob_thumbnails";

/// Whether a source's thumbnails were drawn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlobThumbnailStatus {
    /// Every size was written.
    Ready,
    /// The renderer could not draw the source, so it is not tried again.
    Unrenderable,
}

impl BlobThumbnailStatus {
    /// The stored `status` value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Unrenderable => "unrenderable",
        }
    }

    fn parse(value: &str) -> Result<Self, RepoError> {
        match value {
            "ready" => Ok(Self::Ready),
            "unrenderable" => Ok(Self::Unrenderable),
            other => Err(RepoError::CorruptRow {
                table: TABLE,
                column: "status",
                detail: format!("unknown thumbnail status {other:?}"),
            }),
        }
    }
}

/// One `blob_thumbnails` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobThumbnailRecord {
    /// Local blob storage key of the source attachment.
    pub storage_key: String,
    /// Whether the source's thumbnails were drawn.
    pub status: BlobThumbnailStatus,
    /// Encoding shared by the thumbnails; `None` when unrenderable.
    pub mime_type: Option<String>,
}

/// Records a source's thumbnail outcome, replacing any earlier one.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_blob_thumbnail<S: StoragePort + ?Sized>(
    storage: &mut S,
    record: &BlobThumbnailRecord,
) -> Result<(), RepoError> {
    exec_sql(
        storage,
        r#"INSERT INTO "blob_thumbnails" (storage_key, status, mime_type)
           VALUES (?1, ?2, ?3)
           ON CONFLICT(storage_key) DO UPDATE SET
             status = excluded.status,
             mime_type = excluded.mime_type"#,
        vec![
            SqlValue::Text(record.storage_key.clone()),
            SqlValue::Text(record.status.as_str().to_owned()),
            opt_text_bind(record.mime_type.as_deref()),
        ],
    )?;
    Ok(())
}

/// Reads a source's thumbnail outcome, if one was recorded.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_blob_thumbnail<S: StoragePort + ?Sized>(
    storage: &mut S,
    storage_key: &str,
) -> Result<Option<BlobThumbnailRecord>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT storage_key, status, mime_type FROM "blob_thumbnails"
           WHERE storage_key = ?1"#,
        vec![SqlValue::Text(storage_key.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    Ok(Some(BlobThumbnailRecord {
        storage_key: req_text(row, TABLE, "storage_key")?,
        status: BlobThumbnailStatus::parse(&req_text(row, TABLE, "status")?)?,
        mime_type: opt_text(row, TABLE, "mime_type")?,
    }))
}

/// Forgets a source's thumbnail outcome; returns whether a row was removed.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_blob_thumbnail<S: StoragePort + ?Sized>(
    storage: &mut S,
    storage_key: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "blob_thumbnails" WHERE storage_key = ?1"#,
        vec![SqlValue::Text(storage_key.to_owned())],
    )?;
    Ok(res.rows_affected > 0)
}

/// Candidate attachment blob without a recorded `blob_thumbnails` outcome.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobThumbnailCandidate {
    /// Local blob storage key of the source attachment.
    pub storage_key: String,
    /// Attachment MIME type (`image/*` or `application/pdf*`).
    pub mime_type: String,
}

const CANDIDATES_FROM: &str = r#"
  FROM (
    SELECT storage_key, mime_type
    FROM "document_attachment_blob_projection"
    WHERE detached_at IS NULL
    UNION ALL
    SELECT storage_key, mime_type
    FROM "document_pending_attachments"
  ) AS source
  WHERE (lower(trim(source.mime_type)) LIKE 'image/%'
         OR lower(trim(source.mime_type)) LIKE 'application/pdf%')
    AND NOT EXISTS (
      SELECT 1 FROM "blob_thumbnails" AS thumbnail
      WHERE thumbnail.storage_key = source.storage_key
    )"#;

/// Counts distinct held attachments (committed or uploading) that still need thumbnails.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn count_blobs_needing_thumbnails<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<u64, RepoError> {
    let sql = format!("SELECT COUNT(DISTINCT source.storage_key) AS total {CANDIDATES_FROM}");
    let res = exec_sql(storage, &sql, Vec::new())?;
    let total = res
        .rows
        .first()
        .map_or(Ok(0_i64), |row| req_i64(row, TABLE, "total"))?;
    Ok(u64::try_from(total).unwrap_or(0))
}

/// Lists the next `limit` held attachments after `after` (lexicographical `storage_key`
/// order) that have no `blob_thumbnails` row yet and whose MIME type is `image/*`
/// or `application/pdf*`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_blobs_needing_thumbnails<S: StoragePort + ?Sized>(
    storage: &mut S,
    after: Option<&str>,
    limit: usize,
) -> Result<Vec<BlobThumbnailCandidate>, RepoError> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT source.storage_key AS storage_key, MIN(source.mime_type) AS mime_type \
         {CANDIDATES_FROM} \
           AND source.storage_key > ?1 \
         GROUP BY source.storage_key \
         ORDER BY source.storage_key ASC \
         LIMIT ?2"
    );
    let res = exec_sql(
        storage,
        &sql,
        vec![
            SqlValue::Text(after.unwrap_or_default().to_owned()),
            SqlValue::Integer(i64::try_from(limit).unwrap_or(i64::MAX)),
        ],
    )?;
    res.rows
        .iter()
        .map(|row| {
            Ok(BlobThumbnailCandidate {
                storage_key: req_text(row, TABLE, "storage_key")?,
                mime_type: req_text(row, TABLE, "mime_type")?,
            })
        })
        .collect()
}
