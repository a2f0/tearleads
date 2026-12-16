//! Repositories for `container_sync_watermarks` and
//! `document_lane_revalidations`.

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_i64, req_text, run_in_savepoint};

/// Sync lane key stored in `container_sync_watermarks`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ContainerSyncLane {
    /// Parent-child listing lane (`None` = `"root"`, `Some(id)` = `"parent:<id>"`).
    Parent(Option<String>),
    /// Document listing lane for one container.
    Documents(String),
    /// Access-restoration crawl lane for one container.
    Restoration(String),
    /// Generation-bound ancestor quarantine marker (`lane_id = <descendant>`,
    /// `watermark_id = <parent>`, `watermark_updated_at = "<child_gen>:<parent_gen>"`).
    QuarantineParent(String),
}

impl ContainerSyncLane {
    /// Returns `(lane_kind, lane_id)` matching `containerSyncWatermarkPersistence.ts`.
    #[must_use]
    pub fn to_key_parts(&self) -> (&'static str, String) {
        match self {
            Self::Parent(None) => ("container_parent", "root".to_owned()),
            Self::Parent(Some(parent_id)) => ("container_parent", format!("parent:{parent_id}")),
            Self::Documents(container_id) => ("container_documents", container_id.clone()),
            Self::Restoration(container_id) => ("container_restoration", container_id.clone()),
            Self::QuarantineParent(container_id) => {
                ("container_quarantine_parent", container_id.clone())
            }
        }
    }
}

/// Saved sync watermark cursor in `container_sync_watermarks`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerSyncWatermark {
    /// Cursor updated-at timestamp.
    pub watermark_updated_at: String,
    /// Cursor item id.
    pub watermark_id: String,
    /// Local timestamp when the watermark was saved.
    pub updated_at: String,
}

/// Reads the usable watermark for `lane`, returning `None` when no cursor is
/// saved or when a legacy `cursor_format = 1` composite (`id` containing `/`)
/// forces a full replay.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_container_sync_watermark<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: &ContainerSyncLane,
) -> Result<Option<ContainerSyncWatermark>, RepoError> {
    let (lane_kind, lane_id) = lane.to_key_parts();
    let res = exec_sql(
        storage,
        r#"SELECT watermark_updated_at, watermark_id, cursor_format, updated_at
           FROM "container_sync_watermarks"
           WHERE lane_kind = ?1 AND lane_id = ?2"#,
        vec![
            SqlValue::Text(lane_kind.to_owned()),
            SqlValue::Text(lane_id),
        ],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let cursor_format = req_i64(row, "container_sync_watermarks", "cursor_format")?;
    let watermark_id = opt_text(row, "container_sync_watermarks", "watermark_id")?;
    let watermark_updated_at = opt_text(row, "container_sync_watermarks", "watermark_updated_at")?;
    let updated_at = opt_text(row, "container_sync_watermarks", "updated_at")?;
    match (watermark_id, watermark_updated_at, updated_at) {
        (Some(id), Some(wm_at), Some(upd_at)) if !(cursor_format == 1 && id.contains('/')) => {
            Ok(Some(ContainerSyncWatermark {
                watermark_updated_at: wm_at,
                watermark_id: id,
                updated_at: upd_at,
            }))
        }
        _ => Ok(None),
    }
}

/// Upserts a `container_sync_watermarks` cursor at `cursor_format = 2` (commit-ordered).
///
/// For [`ContainerSyncLane::Documents`], the write selects from `"containers"`
/// (`WHERE containers.id = ?2`), matching `containerSyncWatermarkBatchWrite.ts`
/// so a late listing racing [`super::containers::delete_containers_cascade`]
/// cannot resurrect a stale watermark for a deleted or unheld container.
///
/// Returns `true` when a row was inserted or updated, and `false` when a
/// `Documents` lane save was skipped because the container is not stored.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn save_container_sync_watermark<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: &ContainerSyncLane,
    watermark: &ContainerSyncWatermark,
    checked_at: Option<&str>,
) -> Result<bool, RepoError> {
    let (lane_kind, lane_id) = lane.to_key_parts();
    let sql = match lane {
        ContainerSyncLane::Documents(_) => {
            r#"INSERT INTO "container_sync_watermarks"
                 (lane_kind, lane_id, watermark_updated_at, watermark_id, cursor_format, updated_at, checked_at)
               SELECT ?1, containers.id, ?3, ?4, 2, ?5, ?6
               FROM "containers"
               WHERE containers.id = ?2
               ON CONFLICT (lane_kind, lane_id) DO UPDATE SET
                 watermark_updated_at = excluded.watermark_updated_at,
                 watermark_id = excluded.watermark_id,
                 cursor_format = excluded.cursor_format,
                 updated_at = excluded.updated_at,
                 checked_at = COALESCE(excluded.checked_at, container_sync_watermarks.checked_at)"#
        }
        ContainerSyncLane::Parent(_)
        | ContainerSyncLane::Restoration(_)
        | ContainerSyncLane::QuarantineParent(_) => {
            r#"INSERT INTO "container_sync_watermarks"
                 (lane_kind, lane_id, watermark_updated_at, watermark_id, cursor_format, updated_at, checked_at)
               VALUES (?1, ?2, ?3, ?4, 2, ?5, ?6)
               ON CONFLICT (lane_kind, lane_id) DO UPDATE SET
                 watermark_updated_at = excluded.watermark_updated_at,
                 watermark_id = excluded.watermark_id,
                 cursor_format = excluded.cursor_format,
                 updated_at = excluded.updated_at,
                 checked_at = COALESCE(excluded.checked_at, container_sync_watermarks.checked_at)"#
        }
    };
    let res = exec_sql(
        storage,
        sql,
        vec![
            SqlValue::Text(lane_kind.to_owned()),
            SqlValue::Text(lane_id),
            SqlValue::Text(watermark.watermark_updated_at.clone()),
            SqlValue::Text(watermark.watermark_id.clone()),
            SqlValue::Text(watermark.updated_at.clone()),
            opt_text_bind(checked_at),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Records `checked_at` for `lane` when a completed listing pass returns no
/// `nextWatermark` (e.g. an empty or unchanged parent listing), preserving any
/// existing watermark cursor columns so `#3946` `awaiting_parent_listing` holds
/// release cleanly instead of re-crawling forever.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn touch_container_sync_watermark_checked_at<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: &ContainerSyncLane,
    checked_at: &str,
) -> Result<bool, RepoError> {
    let (lane_kind, lane_id) = lane.to_key_parts();
    let sql = match lane {
        ContainerSyncLane::Documents(_) => {
            r#"INSERT INTO "container_sync_watermarks"
                 (lane_kind, lane_id, cursor_format, checked_at)
               SELECT ?1, containers.id, 2, ?3
               FROM "containers"
               WHERE containers.id = ?2
               ON CONFLICT (lane_kind, lane_id) DO UPDATE SET
                 checked_at = excluded.checked_at"#
        }
        ContainerSyncLane::Parent(_)
        | ContainerSyncLane::Restoration(_)
        | ContainerSyncLane::QuarantineParent(_) => {
            r#"INSERT INTO "container_sync_watermarks"
                 (lane_kind, lane_id, cursor_format, checked_at)
               VALUES (?1, ?2, 2, ?3)
               ON CONFLICT (lane_kind, lane_id) DO UPDATE SET
                 checked_at = excluded.checked_at"#
        }
    };
    let res = exec_sql(
        storage,
        sql,
        vec![
            SqlValue::Text(lane_kind.to_owned()),
            SqlValue::Text(lane_id),
            SqlValue::Text(checked_at.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Deletes the saved `container_sync_watermarks` row for `lane`, if present.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_container_sync_watermark<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: &ContainerSyncLane,
) -> Result<bool, RepoError> {
    let (lane_kind, lane_id) = lane.to_key_parts();
    let res = exec_sql(
        storage,
        r#"DELETE FROM "container_sync_watermarks"
           WHERE lane_kind = ?1 AND lane_id = ?2"#,
        vec![
            SqlValue::Text(lane_kind.to_owned()),
            SqlValue::Text(lane_id),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Revision prefix for durable document-lane revalidations that must rescan
/// from `watermark: null` even if a concurrent crawl wrote a newer watermark
/// or another revalidation request updates the CAS token.
pub const FULL_RESCAN_REVALIDATION_PREFIX: &str = "parked-move:";

/// Returns `true` when `revision` carries the [`FULL_RESCAN_REVALIDATION_PREFIX`]
/// marker requiring a document-lane crawl to start from `watermark: null`.
#[must_use]
pub fn is_full_rescan_revalidation(revision: Option<&str>) -> bool {
    revision.is_some_and(|r| r.starts_with(FULL_RESCAN_REVALIDATION_PREFIX))
}

/// Request entry in `document_lane_revalidations`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentLaneRevalidation {
    /// Container whose document lane owes a listing.
    pub container_id: String,
    /// Revision token compared during CAS settlement.
    pub revision: String,
    /// ISO-8601 request timestamp.
    pub requested_at: String,
}

/// Upserts a batch of `document_lane_revalidations` requests using single-prepare
/// `StoragePort::exec_many` inside a savepoint.
///
/// Matches `DocumentLaneRevalidationRepository.request` in TS by intentionally
/// recording requests even before the container row is persisted (a tree listing
/// owes a document-lane check before hydration finishes; unheld requests from
/// refused or unverified containers are swept by [`forget_unheld_document_lanes`]).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn request_document_lane_revalidations<S: StoragePort + ?Sized>(
    storage: &mut S,
    requests: &[DocumentLaneRevalidation],
) -> Result<(), RepoError> {
    if requests.is_empty() {
        return Ok(());
    }
    let batch: Vec<Vec<SqlValue>> = requests
        .iter()
        .map(|req| {
            vec![
                SqlValue::Text(req.container_id.clone()),
                SqlValue::Text(req.revision.clone()),
                SqlValue::Text(req.requested_at.clone()),
            ]
        })
        .collect();
    let sql = format!(
        r#"INSERT INTO "document_lane_revalidations" (container_id, revision, requested_at)
           VALUES (?1, ?2, ?3)
           ON CONFLICT (container_id) DO UPDATE SET
             revision = CASE
               WHEN document_lane_revalidations.revision LIKE '{FULL_RESCAN_REVALIDATION_PREFIX}%'
                 AND excluded.revision NOT LIKE '{FULL_RESCAN_REVALIDATION_PREFIX}%'
               THEN '{FULL_RESCAN_REVALIDATION_PREFIX}' || excluded.revision
               ELSE excluded.revision
             END,
             requested_at = excluded.requested_at"#
    );
    run_in_savepoint(storage, "req_lane_revalidations", |tx| {
        let _ = tx.exec_many(&sql, &batch)?;
        Ok(())
    })
}

/// Lists every container id currently owed a document-lane listing.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_owed_document_lane_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT container_id FROM "document_lane_revalidations" ORDER BY container_id ASC"#,
        Vec::new(),
    )?;
    res.rows
        .iter()
        .map(|row| req_text(row, "document_lane_revalidations", "container_id"))
        .collect()
}

/// Fetches the current `document_lane_revalidations` row for `container_id`, if any.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_document_lane_revalidation<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<DocumentLaneRevalidation>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT container_id, revision, requested_at
           FROM "document_lane_revalidations"
           WHERE container_id = ?1"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    res.rows
        .first()
        .map(|row| {
            Ok(DocumentLaneRevalidation {
                container_id: req_text(row, "document_lane_revalidations", "container_id")?,
                revision: req_text(row, "document_lane_revalidations", "revision")?,
                requested_at: req_text(row, "document_lane_revalidations", "requested_at")?,
            })
        })
        .transpose()
}

/// Settles one `document_lane_revalidations` row only if its `revision` still
/// matches. Returns `true` when settled.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn settle_document_lane_revalidation<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    expected_revision: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "document_lane_revalidations"
           WHERE container_id = ?1 AND revision = ?2"#,
        vec![
            SqlValue::Text(container_id.to_owned()),
            SqlValue::Text(expected_revision.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Drops document-lane watermarks and revalidation requests whose container is
/// not currently held in `containers`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn forget_unheld_document_lanes<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "forget_unheld_lanes", |tx| {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "container_sync_watermarks"
               WHERE lane_kind = 'container_documents'
                 AND NOT EXISTS (
                   SELECT 1 FROM "containers" WHERE containers.id = container_sync_watermarks.lane_id
                 )"#,
            Vec::new(),
        )?;
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_lane_revalidations"
               WHERE NOT EXISTS (
                 SELECT 1 FROM "containers" WHERE containers.id = document_lane_revalidations.container_id
               )"#,
            Vec::new(),
        )?;
        Ok(())
    })
}
