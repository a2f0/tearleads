//! Repository for `blob_thumbnails`: which local blobs have thumbnails in the
//! identity's blob store, retry budgets for transient draw failures, and
//! candidate queries for thumbnail backfill.

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::row_reader::RowReader;
use super::{RepoError, exec_sql, opt_i64_bind, opt_text_bind, req_i64, req_text};

const TABLE: &str = "blob_thumbnails";

/// Number of transient draw failures before a source settles as `unrenderable`
/// until the renderer version bumps or the cache is cleared.
pub const MAX_THUMBNAIL_RETRY_ATTEMPTS: u32 = 3;

/// Cooldown delays after attempt 1 (30 s) and attempt 2 (5 min) so repeated
/// slice invalidations do not burn through the retry budget during one spike.
pub const THUMBNAIL_RETRY_DELAYS_MS: [i64; 2] = [30_000, 300_000];

/// Derived blob-store key suffixes written for each attachment's thumbnails.
pub const THUMBNAIL_STORAGE_SUFFIXES: [&str; 2] = ["@small", "@large"];

/// Returns the derived thumbnail blob storage keys (`@small`, `@large`) for an
/// attachment's `storage_key`.
#[must_use]
pub fn blob_thumbnail_storage_keys(storage_key: &str) -> [String; 2] {
    [
        format!("{storage_key}{}", THUMBNAIL_STORAGE_SUFFIXES[0]),
        format!("{storage_key}{}", THUMBNAIL_STORAGE_SUFFIXES[1]),
    ]
}

/// Whether a source's thumbnails were drawn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlobThumbnailStatus {
    /// Every size was written.
    Ready,
    /// The renderer refused the source or transient retries were exhausted;
    /// not tried again until the renderer version bumps or the cache clears.
    Unrenderable,
    /// A transient failure occurred; eligible for retry after `next_retry_at_ms`
    /// until `attempt_count` reaches [`MAX_THUMBNAIL_RETRY_ATTEMPTS`].
    Retryable,
}

impl BlobThumbnailStatus {
    /// The stored `status` value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Unrenderable => "unrenderable",
            Self::Retryable => "retryable",
        }
    }

    fn parse(value: &str) -> Result<Self, RepoError> {
        match value {
            "ready" => Ok(Self::Ready),
            "unrenderable" => Ok(Self::Unrenderable),
            "retryable" => Ok(Self::Retryable),
            other => Err(RepoError::corrupt_row(
                TABLE,
                "status",
                format!("unknown thumbnail status {other:?}"),
            )),
        }
    }
}

/// One `blob_thumbnails` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobThumbnailRecord {
    /// Local blob storage key of the source attachment.
    pub storage_key: String,
    /// Whether the source's thumbnails were drawn, retryable, or unrenderable.
    pub status: BlobThumbnailStatus,
    /// Encoding shared by the thumbnails; `None` unless `Ready`.
    pub mime_type: Option<String>,
    /// Renderer version that recorded this outcome (`0` for legacy rows).
    pub renderer_version: u32,
    /// Failed retryable attempts recorded under `renderer_version`.
    pub attempt_count: u32,
    /// UTC epoch ms after which a `Retryable` row may be retried.
    pub next_retry_at_ms: Option<i64>,
}

fn req_u32(row: &SqlRow, column: &'static str) -> Result<u32, RepoError> {
    let raw = req_i64(row, TABLE, column)?;
    u32::try_from(raw).map_err(|_| {
        RepoError::corrupt_row(
            TABLE,
            column,
            format!("expected non-negative u32, got {raw}"),
        )
    })
}

fn retry_delay_ms(attempt_count: u32) -> i64 {
    let idx = usize::try_from(attempt_count.saturating_sub(1)).unwrap_or(usize::MAX);
    THUMBNAIL_RETRY_DELAYS_MS
        .get(idx)
        .or_else(|| THUMBNAIL_RETRY_DELAYS_MS.last())
        .copied()
        .unwrap_or(300_000)
}

/// Records a source's thumbnail row directly, replacing any earlier one.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_blob_thumbnail<S: StoragePort + ?Sized>(
    storage: &mut S,
    record: &BlobThumbnailRecord,
) -> Result<(), RepoError> {
    exec_sql(
        storage,
        r#"INSERT INTO "blob_thumbnails" (
             storage_key, status, mime_type, renderer_version, attempt_count, next_retry_at_ms
           )
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT(storage_key) DO UPDATE SET
             status = excluded.status,
             mime_type = excluded.mime_type,
             renderer_version = excluded.renderer_version,
             attempt_count = excluded.attempt_count,
             next_retry_at_ms = excluded.next_retry_at_ms"#,
        vec![
            SqlValue::Text(record.storage_key.clone()),
            SqlValue::Text(record.status.as_str().to_owned()),
            opt_text_bind(record.mime_type.as_deref()),
            SqlValue::Integer(i64::from(record.renderer_version)),
            SqlValue::Integer(i64::from(record.attempt_count)),
            opt_i64_bind(record.next_retry_at_ms),
        ],
    )?;
    Ok(())
}

/// Records a draw outcome with automatic retry-budget accounting.
///
/// A [`BlobThumbnailStatus::Retryable`] outcome increments `attempt_count`
/// under `renderer_version` and schedules `next_retry_at_ms` with cooldown;
/// once `attempt_count` reaches [`MAX_THUMBNAIL_RETRY_ATTEMPTS`], the row is
/// promoted atomically to [`BlobThumbnailStatus::Unrenderable`].
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn record_blob_thumbnail_outcome<S: StoragePort + ?Sized>(
    storage: &mut S,
    storage_key: &str,
    status: BlobThumbnailStatus,
    mime_type: Option<String>,
    renderer_version: u32,
    now_ms: i64,
) -> Result<BlobThumbnailRecord, RepoError> {
    let previous = get_blob_thumbnail(storage, storage_key)?;
    if let Some(prev) = previous.as_ref()
        && prev.renderer_version > renderer_version
    {
        return Ok(prev.clone());
    }
    let record = match status {
        BlobThumbnailStatus::Ready => BlobThumbnailRecord {
            storage_key: storage_key.to_owned(),
            status: BlobThumbnailStatus::Ready,
            mime_type,
            renderer_version,
            attempt_count: 0,
            next_retry_at_ms: None,
        },
        BlobThumbnailStatus::Unrenderable => BlobThumbnailRecord {
            storage_key: storage_key.to_owned(),
            status: BlobThumbnailStatus::Unrenderable,
            mime_type: None,
            renderer_version,
            attempt_count: 0,
            next_retry_at_ms: None,
        },
        BlobThumbnailStatus::Retryable => {
            if let Some(prev) = previous.as_ref()
                && (prev.status == BlobThumbnailStatus::Ready
                    || (prev.status == BlobThumbnailStatus::Unrenderable
                        && prev.renderer_version == renderer_version))
            {
                return Ok(prev.clone());
            }
            let attempt_count = match previous {
                Some(prev)
                    if prev.status == BlobThumbnailStatus::Retryable
                        && prev.renderer_version == renderer_version =>
                {
                    prev.attempt_count.saturating_add(1)
                }
                _ => 1,
            };
            if attempt_count >= MAX_THUMBNAIL_RETRY_ATTEMPTS {
                BlobThumbnailRecord {
                    storage_key: storage_key.to_owned(),
                    status: BlobThumbnailStatus::Unrenderable,
                    mime_type: None,
                    renderer_version,
                    attempt_count,
                    next_retry_at_ms: None,
                }
            } else {
                BlobThumbnailRecord {
                    storage_key: storage_key.to_owned(),
                    status: BlobThumbnailStatus::Retryable,
                    mime_type: None,
                    renderer_version,
                    attempt_count,
                    next_retry_at_ms: Some(now_ms.saturating_add(retry_delay_ms(attempt_count))),
                }
            }
        }
    };
    record_blob_thumbnail(storage, &record)?;
    Ok(record)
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
        r#"SELECT storage_key, status, mime_type, renderer_version, attempt_count, next_retry_at_ms
           FROM "blob_thumbnails"
           WHERE storage_key = ?1"#,
        vec![SqlValue::Text(storage_key.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let mut r = RowReader::new(row, TABLE);
    let storage_key = r.req_text("storage_key");
    let status_text = r.req_text("status");
    let status = r.take_or(
        || BlobThumbnailStatus::parse(&status_text),
        BlobThumbnailStatus::Ready,
    );
    let mime_type = r.opt_text("mime_type");
    let renderer_version = r.take_or(|| req_u32(row, "renderer_version"), 0);
    let attempt_count = r.take_or(|| req_u32(row, "attempt_count"), 0);
    let next_retry_at_ms = r.opt_i64("next_retry_at_ms");
    r.finish(BlobThumbnailRecord {
        storage_key,
        status,
        mime_type,
        renderer_version,
        attempt_count,
        next_retry_at_ms,
    })
    .map(Some)
}

/// Marks a `ready` row non-ready (`retryable`, immediately due) before its
/// derived thumbnail files are deleted, so a crash or I/O failure mid-delete
/// never leaves a `ready` row pointing at missing files while still tracking
/// the key for retry or cache clearing.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn mark_blob_thumbnail_non_ready<S: StoragePort + ?Sized>(
    storage: &mut S,
    storage_key: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"UPDATE "blob_thumbnails"
           SET status = 'retryable', mime_type = NULL, next_retry_at_ms = NULL
           WHERE storage_key = ?1 AND status = 'ready'"#,
        vec![SqlValue::Text(storage_key.to_owned())],
    )?;
    Ok(res.rows_affected > 0)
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

/// Lists every `storage_key` currently tracked in `blob_thumbnails` in
/// lexicographical order. Returns an empty list if the table does not exist.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_blob_thumbnail_keys<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<String>, RepoError> {
    let table = exec_sql(
        storage,
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'blob_thumbnails' LIMIT 1",
        Vec::new(),
    )?;
    if table.rows.is_empty() {
        return Ok(Vec::new());
    }
    let res = exec_sql(
        storage,
        r#"SELECT storage_key FROM "blob_thumbnails" ORDER BY storage_key ASC"#,
        Vec::new(),
    )?;
    res.rows
        .iter()
        .map(|row| req_text(row, TABLE, "storage_key"))
        .collect()
}

/// Removes every row from `blob_thumbnails`; returns the number of rows removed.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn clear_blob_thumbnails<S: StoragePort + ?Sized>(storage: &mut S) -> Result<u64, RepoError> {
    let res = exec_sql(storage, r#"DELETE FROM "blob_thumbnails""#, Vec::new())?;
    Ok(res.rows_affected)
}

/// Candidate attachment blob that needs thumbnails drawn or retried.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobThumbnailCandidate {
    /// Local blob storage key of the source attachment.
    pub storage_key: String,
    /// Attachment MIME type (`image/*` other than SVG, or `application/pdf*`).
    pub mime_type: String,
    /// Recorded plaintext byte length of the source attachment.
    pub byte_length: u64,
}

const CANDIDATES_FROM: &str = r#"
  FROM (
    SELECT storage_key, mime_type, byte_length
    FROM "document_attachment_blob_projection"
    WHERE detached_at IS NULL
    UNION ALL
    SELECT storage_key, mime_type, byte_length
    FROM "document_pending_attachments"
  ) AS source
  LEFT JOIN "blob_thumbnails" AS thumbnail
    ON thumbnail.storage_key = source.storage_key
  WHERE ((lower(trim(source.mime_type)) LIKE 'image/%'
          AND lower(trim(source.mime_type)) NOT LIKE 'image/svg+xml%')
         OR lower(trim(source.mime_type)) LIKE 'application/pdf%')
    AND (
      thumbnail.storage_key IS NULL
      OR (thumbnail.status = 'retryable'
          AND thumbnail.renderer_version <= ?2
          AND (thumbnail.next_retry_at_ms IS NULL
               OR thumbnail.next_retry_at_ms <= ?1
               OR thumbnail.renderer_version < ?2))
      OR (thumbnail.status = 'unrenderable'
          AND thumbnail.renderer_version < ?2)
    )"#;

/// Counts distinct held attachments (committed or uploading) that still need
/// thumbnails drawn or retried under `renderer_version` at `now_ms`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn count_blobs_needing_thumbnails<S: StoragePort + ?Sized>(
    storage: &mut S,
    renderer_version: u32,
    now_ms: i64,
) -> Result<u64, RepoError> {
    let sql = format!("SELECT COUNT(DISTINCT source.storage_key) AS total {CANDIDATES_FROM}");
    let res = exec_sql(
        storage,
        &sql,
        vec![
            SqlValue::Integer(now_ms),
            SqlValue::Integer(i64::from(renderer_version)),
        ],
    )?;
    let total = res
        .rows
        .first()
        .map_or(Ok(0_i64), |row| req_i64(row, TABLE, "total"))?;
    Ok(u64::try_from(total).unwrap_or(0))
}

/// Lists the next `limit` held attachments after `after` (lexicographical
/// `storage_key` order) that need thumbnails drawn or retried under
/// `renderer_version` at `now_ms`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_blobs_needing_thumbnails<S: StoragePort + ?Sized>(
    storage: &mut S,
    after: Option<&str>,
    limit: usize,
    renderer_version: u32,
    now_ms: i64,
) -> Result<Vec<BlobThumbnailCandidate>, RepoError> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT source.storage_key AS storage_key, \
                MIN(source.mime_type) AS mime_type, \
                MIN(source.byte_length) AS byte_length \
         {CANDIDATES_FROM} \
           AND source.storage_key > ?3 \
         GROUP BY source.storage_key \
         ORDER BY source.storage_key ASC \
         LIMIT ?4"
    );
    let res = exec_sql(
        storage,
        &sql,
        vec![
            SqlValue::Integer(now_ms),
            SqlValue::Integer(i64::from(renderer_version)),
            SqlValue::Text(after.unwrap_or_default().to_owned()),
            SqlValue::Integer(i64::try_from(limit).unwrap_or(i64::MAX)),
        ],
    )?;
    res.rows
        .iter()
        .map(|row| {
            let byte_length = req_i64(row, TABLE, "byte_length")?;
            Ok(BlobThumbnailCandidate {
                storage_key: req_text(row, TABLE, "storage_key")?,
                mime_type: req_text(row, TABLE, "mime_type")?,
                byte_length: u64::try_from(byte_length).unwrap_or(0),
            })
        })
        .collect()
}
