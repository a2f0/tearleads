//! Pending content and first-time attachment download queue queries
//! (`pendingDownloads.ts`).

use tearleads_client::ports::{SqlValue, StoragePort};

use crate::crdt::empty_version_vector;

use super::error::EditingError;
use super::local_projection_queries::{col_non_empty_str, col_str, query_rows};

/// Object category for a content item in the pending download queue.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PendingDownloadObjectKind {
    /// Ordinary user document (`app_kind = 'documents'`).
    Document,
    /// Folder metadata document (`app_kind = 'container-metadata'`).
    Container,
}

/// Why a pending content download is queued.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PendingDownloadReason {
    /// First download of an unhydrated shell.
    Initial,
    /// Resuming a bounded paginated pull (`pull_continuation IS NOT NULL`).
    Continuation,
}

/// One item in the device-first pending downloads queue (`PendingDownloadQueueItem`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PendingDownloadQueueItem {
    /// Pending document or container-metadata content pull.
    Content {
        /// Local identifier (`local_id`).
        local_id: String,
        /// Server document identifier.
        document_id: String,
        /// Document or container metadata.
        object_kind: PendingDownloadObjectKind,
        /// Projected title/name, or `None` while still an initial shell.
        title: Option<String>,
        /// Initial pull vs continuation.
        reason: PendingDownloadReason,
        /// Last sync error message, if any.
        last_error: Option<String>,
    },
    /// First download of an attachment file recorded by a hydrated synced document.
    Attachment {
        /// Owning document's `local_id`.
        local_id: String,
        /// Owning document's server `document_id`.
        document_id: String,
        /// Owning document's projected title.
        title: String,
        /// Last sync error message on the owning document, if any.
        last_error: Option<String>,
        /// Attachment slot identifier.
        slot_id: String,
        /// Attachment file name.
        file_name: String,
    },
}

fn load_pending_content_downloads<S: StoragePort + ?Sized>(
    storage: &mut S,
    empty_frontier: &str,
) -> Result<Vec<PendingDownloadQueueItem>, EditingError> {
    let content_rows = query_rows(
        storage,
        &format!(
            r#"SELECT stored.local_id, stored.document_id, stored.app_kind,
                      CASE WHEN {empty_frontier} THEN NULL
                           WHEN stored.app_kind = 'documents' THEN d.title
                           ELSE folder.display_name END AS title,
                      CASE WHEN {empty_frontier} THEN 'initial'
                           ELSE 'continuation' END AS reason,
                      stored.sync_failure_message AS last_error
               FROM "documents" stored
               LEFT JOIN "document_projection" d
                 ON stored.app_kind = 'documents' AND d.local_id = stored.local_id
               LEFT JOIN "containers" folder
                 ON stored.app_kind = 'container-metadata' AND folder.id = stored.local_id
               WHERE stored.document_id IS NOT NULL
                 AND ({empty_frontier} OR stored.pull_continuation IS NOT NULL)
                 AND ((stored.app_kind = 'documents' AND d.local_id IS NOT NULL)
                   OR (stored.app_kind = 'container-metadata' AND folder.id IS NOT NULL))
               ORDER BY stored.updated_at ASC, stored.app_kind ASC, stored.local_id ASC"#
        ),
        Vec::new(),
    )?;

    let mut items = Vec::with_capacity(content_rows.len());
    for row in &content_rows {
        let (Some(local_id), Some(document_id)) = (
            col_non_empty_str(row, "local_id"),
            col_non_empty_str(row, "document_id"),
        ) else {
            continue;
        };
        let app_kind = col_str(row, "app_kind").unwrap_or_default();
        let object_kind = if app_kind == "documents" {
            PendingDownloadObjectKind::Document
        } else {
            PendingDownloadObjectKind::Container
        };
        let reason = if col_str(row, "reason").as_deref() == Some("initial") {
            PendingDownloadReason::Initial
        } else {
            PendingDownloadReason::Continuation
        };
        items.push(PendingDownloadQueueItem::Content {
            local_id,
            document_id,
            object_kind,
            title: col_str(row, "title"),
            reason,
            last_error: col_str(row, "last_error"),
        });
    }
    Ok(items)
}

fn load_pending_attachment_downloads<S: StoragePort + ?Sized>(
    storage: &mut S,
    empty_frontier: &str,
) -> Result<Vec<PendingDownloadQueueItem>, EditingError> {
    let attachment_rows = query_rows(
        storage,
        &format!(
            r#"SELECT stored.local_id, stored.document_id, d.title,
                      stored.sync_failure_message AS last_error,
                      substr(recorded.key, instr(recorded.key, ':') + 1) AS slot_id,
                      json_extract(recorded.value, '$.name') AS file_name
               FROM "documents" stored
               JOIN "document_projection" d ON d.local_id = stored.local_id
               JOIN "document_projection_text" projected ON projected.local_id = stored.local_id
               JOIN json_each(projected.attachment_names) recorded
               WHERE stored.app_kind = 'documents'
                 AND stored.document_id IS NOT NULL
                 AND NOT {empty_frontier}
                 AND projected.attachment_names IS NOT NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM "document_attachment_blob_projection" held
                   WHERE held.local_id = stored.local_id
                     AND held.slot_id = substr(recorded.key, instr(recorded.key, ':') + 1)
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM "document_pending_attachments" upload
                   WHERE upload.local_id = stored.local_id
                     AND upload.slot_id = substr(recorded.key, instr(recorded.key, ':') + 1)
                 )
               ORDER BY stored.updated_at ASC, stored.local_id ASC, slot_id ASC"#
        ),
        Vec::new(),
    )?;

    let mut items = Vec::with_capacity(attachment_rows.len());
    for row in &attachment_rows {
        let (Some(local_id), Some(document_id), Some(title), Some(slot_id), Some(file_name)) = (
            col_non_empty_str(row, "local_id"),
            col_non_empty_str(row, "document_id"),
            col_str(row, "title"),
            col_non_empty_str(row, "slot_id"),
            col_str(row, "file_name"),
        ) else {
            continue;
        };
        items.push(PendingDownloadQueueItem::Attachment {
            local_id,
            document_id,
            title,
            last_error: col_str(row, "last_error"),
            slot_id,
            file_name,
        });
    }
    Ok(items)
}

/// Lists all durable pending content downloads (discovered unhydrated document
/// and container-metadata shells plus active pull continuations) followed by
/// first-time pending attachment downloads (`listPendingDownloads`).
///
/// # Errors
/// Returns [`EditingError::Repo`] on SQLite query failure.
pub fn list_pending_downloads<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<PendingDownloadQueueItem>, EditingError> {
    let empty_vv = empty_version_vector();
    let empty_frontier = format!(
        "(stored.snapshot_end_version = '' OR (stored.app_kind = 'container-metadata' AND stored.snapshot_end_version = '{empty_vv}'))"
    );
    let mut items = load_pending_content_downloads(storage, &empty_frontier)?;
    items.extend(load_pending_attachment_downloads(storage, &empty_frontier)?);
    Ok(items)
}

fn read_count_col(rows: &[tearleads_client::ports::SqlRow]) -> usize {
    rows.first()
        .and_then(|r| r.columns.get("cnt"))
        .and_then(|v| match v {
            SqlValue::Integer(n) => usize::try_from(*n).ok(),
            _ => None,
        })
        .unwrap_or(0)
}

/// Counts durable pending content and attachment downloads via SQL `COUNT(*)`
/// without materializing the full queue. When `organization_id` is `Some`,
/// scopes the count to that organization to match `recoveryFolderCount`.
///
/// # Errors
/// Returns [`EditingError::Repo`] on SQLite query failure.
pub fn count_pending_downloads<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: Option<&str>,
) -> Result<usize, EditingError> {
    let empty_vv = empty_version_vector();
    let empty_frontier = format!(
        "(stored.snapshot_end_version = '' OR (stored.app_kind = 'container-metadata' AND stored.snapshot_end_version = '{empty_vv}'))"
    );
    let org_bind = organization_id.map_or(SqlValue::Null, |id| SqlValue::Text(id.to_owned()));
    let doc_org_match = r#"(?1 IS NULL OR d.organization_id = ?1 OR EXISTS (
        SELECT 1 FROM "containers" c WHERE c.id = d.container_id AND c.organization_id = ?1
    ))"#;
    let content_rows = query_rows(
        storage,
        &format!(
            r#"SELECT COUNT(*) AS cnt
               FROM "documents" stored
               LEFT JOIN "document_projection" d
                 ON stored.app_kind = 'documents' AND d.local_id = stored.local_id
               LEFT JOIN "containers" folder
                 ON stored.app_kind = 'container-metadata' AND folder.id = stored.local_id
               WHERE stored.document_id IS NOT NULL
                 AND ({empty_frontier} OR stored.pull_continuation IS NOT NULL)
                 AND ((stored.app_kind = 'documents' AND d.local_id IS NOT NULL AND {doc_org_match})
                   OR (stored.app_kind = 'container-metadata' AND folder.id IS NOT NULL AND (?1 IS NULL OR folder.organization_id = ?1)))"#
        ),
        vec![org_bind.clone()],
    )?;
    let attachment_rows = query_rows(
        storage,
        &format!(
            r#"SELECT COUNT(*) AS cnt
               FROM "documents" stored
               JOIN "document_projection" d ON d.local_id = stored.local_id
               JOIN "document_projection_text" projected ON projected.local_id = stored.local_id
               JOIN json_each(projected.attachment_names) recorded
               WHERE stored.app_kind = 'documents'
                 AND stored.document_id IS NOT NULL
                 AND NOT {empty_frontier}
                 AND projected.attachment_names IS NOT NULL
                 AND {doc_org_match}
                 AND NOT EXISTS (
                   SELECT 1 FROM "document_attachment_blob_projection" held
                   WHERE held.local_id = stored.local_id
                     AND held.slot_id = substr(recorded.key, instr(recorded.key, ':') + 1)
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM "document_pending_attachments" upload
                   WHERE upload.local_id = stored.local_id
                     AND upload.slot_id = substr(recorded.key, instr(recorded.key, ':') + 1)
                 )"#
        ),
        vec![org_bind],
    )?;
    Ok(read_count_col(&content_rows).saturating_add(read_count_col(&attachment_rows)))
}
