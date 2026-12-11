//! Bounded incremental FTS5 search, calendar, and container-search lazy
//! backfill coordinator (`run_index_backfill_batch`).

use tearleads_client::persistence::projections::{
    DOCUMENT_SEARCH_MAX_TITLE_CHARS, normalize_document_search_text,
};
use tearleads_client::ports::{SqlValue, StoragePort};
use tearleads_client::repos::calendar::{
    DocumentCalendarIndexEntry, DocumentCalendarItem, delete_document_calendar,
    replace_document_calendar,
};
use tearleads_client::repos::search::{
    CONTAINER_SEARCH_TYPE_TEXT, DocumentSearchEntry, delete_container_search_entry,
    delete_document_search_entry, upsert_container_search_entry, upsert_document_search_entry,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::crdt::document_shape::{
    list_document_attachments, list_document_rows, to_projector_rows,
};
use crate::materializer::{DOCUMENT_CALENDAR_INDEX_VERSION, DOCUMENT_SEARCH_INDEX_VERSION};
use crate::projectors::{
    ORGANIZATION_PROFILE_DOCUMENT_KIND, extract_document_calendar_projection,
    extract_document_search_projection, project_loro_document_with_projector_rows,
};
use crate::sync::SyncError;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

pub use super::backfill_queries::{
    CALENDAR_INDEXABLE_DOCUMENT_KINDS, IndexBackfillProgress, is_calendar_indexable_kind,
};
use super::backfill_queries::{
    CALENDAR_KINDS_SQL, RESOLVED_CONTAINER_NAME_SQL, StaleDocumentCandidate,
    count_remaining_stale_containers, count_remaining_stale_documents, list_stale_documents,
    query_rows, read_progress_rows, row_text,
};
use super::error::EditingError;

/// Default per-batch document and container backfill cap matching TS
/// `BACKFILL_BATCH_SIZE` (`16`).
pub const DEFAULT_BACKFILL_BATCH_LIMIT: usize = 16;

/// Result returned by [`run_index_backfill_batch`] and
/// [`run_index_backfill_batch_with_cursor`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct IndexBackfillBatchResult {
    /// Number of stale/missing documents rebuilt in this batch.
    pub processed_documents: usize,
    /// Number of stale/missing documents skipped because their history failed to decode.
    pub failed_documents: usize,
    /// Number of stale/missing containers rebuilt in this batch.
    pub processed_containers: usize,
    /// Number of orphaned document search/calendar rows pruned in this batch.
    pub pruned_document_orphans: usize,
    /// Number of orphaned container search rows pruned in this batch.
    pub pruned_container_orphans: usize,
    /// Remaining stale documents after the batch cursor + remaining document orphan rows.
    pub remaining_documents: usize,
    /// Remaining stale containers + remaining container orphan rows.
    pub remaining_containers: usize,
    /// Exclusive keyset cursor (`local_id`) for the next batch when work remains.
    pub next_document_cursor: Option<String>,
    /// `true` iff both `remaining_documents == 0` and `remaining_containers == 0`.
    pub done: bool,
}

/// Reads exact coverage and orphan counts across document search, document
/// calendar, and container search indexes without mutating SQLite.
///
/// # Errors
/// Returns [`EditingError::Repo`] if any SQLite query fails.
pub fn read_index_backfill_progress<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<IndexBackfillProgress, EditingError> {
    Ok(read_progress_rows(storage)?)
}

fn prune_document_orphans_bounded<S: StoragePort + ?Sized>(
    storage: &mut S,
    limit: usize,
) -> Result<usize, RepoError> {
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let mut pruned = 0_usize;

    let search_orphans = query_rows(
        storage,
        r#"SELECT s.local_id AS local_id
           FROM "document_search_content" s
           WHERE NOT EXISTS (
             SELECT 1
             FROM "document_projection" d
             INNER JOIN "documents" doc
               ON doc.app_kind = 'documents' AND doc.local_id = d.local_id
             WHERE d.local_id = s.local_id
               AND d.document_kind <> ?1
               AND NOT (doc.document_id IS NOT NULL AND doc.snapshot_end_version = '')
           )
           ORDER BY s.local_id ASC
           LIMIT ?2"#,
        vec![
            SqlValue::Text(ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned()),
            SqlValue::Integer(limit_i64),
        ],
    )?;
    for row in &search_orphans {
        if let Some(lid) = row_text(row, "local_id")
            && delete_document_search_entry(storage, &lid)?
        {
            pruned += 1;
        }
    }

    let remaining = limit.saturating_sub(pruned);
    if remaining == 0 {
        return Ok(pruned);
    }
    let cal_orphans = query_rows(
        storage,
        &format!(
            r#"SELECT ci.local_id AS local_id
               FROM "document_calendar_index" ci
               WHERE NOT EXISTS (
                 SELECT 1
                 FROM "document_projection" d
                 INNER JOIN "documents" doc
                   ON doc.app_kind = 'documents' AND doc.local_id = d.local_id
                 WHERE d.local_id = ci.local_id
                   AND d.document_kind IN ({CALENDAR_KINDS_SQL})
                   AND NOT (doc.document_id IS NOT NULL AND doc.snapshot_end_version = '')
               )
               ORDER BY ci.local_id ASC
               LIMIT ?1"#
        ),
        vec![SqlValue::Integer(
            i64::try_from(remaining).unwrap_or(i64::MAX),
        )],
    )?;
    for row in &cal_orphans {
        if let Some(lid) = row_text(row, "local_id") {
            delete_document_calendar(storage, &lid)?;
            pruned += 1;
        }
    }
    Ok(pruned)
}

fn write_calendar_backfill<S: StoragePort + ?Sized>(
    tx: &mut S,
    candidate: &StaleDocumentCandidate,
    cal_proj: Option<&tearleads_client::persistence::calendar::NormalizedCalendarProjection>,
) -> Result<(), RepoError> {
    if let Some(cal) = cal_proj {
        let items: Vec<DocumentCalendarItem> = cal
            .items
            .iter()
            .map(|item| DocumentCalendarItem {
                local_id: candidate.local_id.clone(),
                item_key: item.item_key.clone(),
                category: item.category.clone(),
                title: item.title.clone(),
                all_day: item.all_day,
                start_date: item.start_date.clone(),
                start_time: item.start_time.clone(),
                end_date: item.end_date.clone(),
                end_time: item.end_time.clone(),
                time_zone: item.time_zone.clone(),
                location: item.location.clone(),
                notes: item.notes.clone(),
                repeat: item.repeat.clone(),
                repeat_interval: i64::from(item.repeat_interval),
                repeat_until: item.repeat_until.clone(),
                exdates: item.exdates.join(","),
                row_id: item.row_id.clone(),
            })
            .collect();
        replace_document_calendar(
            tx,
            &DocumentCalendarIndexEntry {
                local_id: candidate.local_id.clone(),
                index_version: DOCUMENT_CALENDAR_INDEX_VERSION,
                snapshot_end_version: candidate.snapshot_end_version.clone(),
                is_calendar_source: cal.source.is_some(),
                calendar_color: cal.source.as_ref().and_then(|s| s.color.clone()),
                calendar_description: cal.source.as_ref().and_then(|s| s.description.clone()),
                calendar_time_zone: cal.source.as_ref().and_then(|s| s.time_zone.clone()),
            },
            &items,
        )
    } else {
        replace_document_calendar(
            tx,
            &DocumentCalendarIndexEntry {
                local_id: candidate.local_id.clone(),
                index_version: DOCUMENT_CALENDAR_INDEX_VERSION,
                snapshot_end_version: candidate.snapshot_end_version.clone(),
                is_calendar_source: false,
                calendar_color: None,
                calendar_description: None,
                calendar_time_zone: None,
            },
            &[],
        )
    }
}

fn backfill_one_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    candidate: &StaleDocumentCandidate,
) -> Result<bool, EditingError> {
    let reconstructed =
        reconstruct_document_from_storage(storage, "documents", &candidate.local_id, 1)?;
    let doc = &reconstructed.doc;
    let rows = to_projector_rows(&list_document_rows(doc));
    let state = project_loro_document_with_projector_rows(doc, &rows);
    let attachments = list_document_attachments(doc);
    let attachment_names: Vec<String> = attachments.iter().map(|a| a.name.clone()).collect();
    let search_proj = if candidate.needs_search {
        extract_document_search_projection(&state, &attachment_names, &rows)
    } else {
        None
    };
    let cal_proj = if candidate.needs_calendar {
        extract_document_calendar_projection(&state, &rows)
    } else {
        None
    };

    run_in_savepoint(storage, "backfill_doc_index", |tx| {
        if candidate.needs_search {
            if let Some(proj) = &search_proj {
                let _ = upsert_document_search_entry(
                    tx,
                    &DocumentSearchEntry {
                        local_id: candidate.local_id.clone(),
                        title: proj.title.clone(),
                        structured_text: proj.structured_text.clone(),
                        attachment_text: proj.attachment_text.clone(),
                        body_text: proj.body_text.clone(),
                        type_text: proj.type_text.clone(),
                        index_version: DOCUMENT_SEARCH_INDEX_VERSION,
                        snapshot_end_version: candidate.snapshot_end_version.clone(),
                    },
                )?;
            } else {
                let _ = delete_document_search_entry(tx, &candidate.local_id)?;
            }
        }
        if candidate.needs_calendar && is_calendar_indexable_kind(&candidate.document_kind) {
            write_calendar_backfill(tx, candidate, cal_proj.as_ref())?;
        }
        Ok(())
    })?;
    Ok(true)
}

fn backfill_containers_bounded<S: StoragePort + ?Sized>(
    storage: &mut S,
    limit: usize,
) -> Result<(usize, usize), RepoError> {
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let mut pruned = 0_usize;
    let orphan_rows = query_rows(
        storage,
        r#"SELECT cs.container_id AS container_id
           FROM "container_search_content" cs
           WHERE NOT EXISTS (SELECT 1 FROM "containers" c WHERE c.id = cs.container_id)
           ORDER BY cs.container_id ASC
           LIMIT ?1"#,
        vec![SqlValue::Integer(limit_i64)],
    )?;
    for row in &orphan_rows {
        if let Some(cid) = row_text(row, "container_id")
            && delete_container_search_entry(storage, &cid)?
        {
            pruned += 1;
        }
    }

    let stale_rows = query_rows(
        storage,
        &format!(
            r#"SELECT
                 c.id AS container_id,
                 {RESOLVED_CONTAINER_NAME_SQL} AS source_name
               FROM "containers" c
               LEFT JOIN "container_search_content" cs
                 ON cs.container_id = c.id
               WHERE cs.container_id IS NULL
                  OR cs.source_name <> {RESOLVED_CONTAINER_NAME_SQL}
                  OR cs.type_text <> ?1
               ORDER BY c.id ASC
               LIMIT ?2"#
        ),
        vec![
            SqlValue::Text(CONTAINER_SEARCH_TYPE_TEXT.to_owned()),
            SqlValue::Integer(limit_i64),
        ],
    )?;
    let mut processed = 0_usize;
    for row in &stale_rows {
        let Some(cid) = row_text(row, "container_id") else {
            continue;
        };
        let source_name = row_text(row, "source_name").unwrap_or_default();
        let normalized =
            normalize_document_search_text(&source_name, DOCUMENT_SEARCH_MAX_TITLE_CHARS);
        let _ = upsert_container_search_entry(storage, &cid, &source_name, &normalized)?;
        processed += 1;
    }

    Ok((processed, pruned))
}

fn is_backfill_document_decode_error(err: &EditingError) -> bool {
    matches!(
        err,
        EditingError::Crdt(_)
            | EditingError::Repo(RepoError::CorruptRow { .. })
            | EditingError::Sync(
                SyncError::Crdt(_)
                    | SyncError::Protocol(_)
                    | SyncError::Repo(RepoError::CorruptRow { .. })
            )
    )
}

/// Executes one bounded incremental backfill batch from the start of the
/// stale-document ordering across `document_search_content`,
/// `document_calendar_index`, and `container_search_content`.
///
/// # Errors
/// Returns [`EditingError`] on SQLite query failure.
pub fn run_index_backfill_batch<S: StoragePort + ?Sized>(
    storage: &mut S,
    batch_limit: usize,
) -> Result<IndexBackfillBatchResult, EditingError> {
    run_index_backfill_batch_with_cursor(storage, batch_limit, None)
}

/// Executes one bounded incremental backfill batch resuming after
/// `after_document_local_id` so an undecodable/corrupt document is skipped
/// cleanly instead of aborting the batch or wedging convergence.
///
/// When `batch_limit == 0`, performs no writes and returns exact remaining
/// counts (`processed_* = 0`).
///
/// # Errors
/// Returns [`EditingError`] on SQLite query failure.
pub fn run_index_backfill_batch_with_cursor<S: StoragePort + ?Sized>(
    storage: &mut S,
    batch_limit: usize,
    after_document_local_id: Option<&str>,
) -> Result<IndexBackfillBatchResult, EditingError> {
    let mut processed_documents = 0_usize;
    let mut failed_documents = 0_usize;
    let mut processed_containers = 0_usize;
    let mut pruned_document_orphans = 0_usize;
    let mut pruned_container_orphans = 0_usize;
    let mut last_visited_local_id: Option<String> = after_document_local_id.map(str::to_owned);

    if batch_limit > 0 {
        pruned_document_orphans = prune_document_orphans_bounded(storage, batch_limit)?;
        let candidates = list_stale_documents(storage, batch_limit, after_document_local_id)?;
        for candidate in &candidates {
            match backfill_one_document(storage, candidate) {
                Ok(true) => {
                    processed_documents += 1;
                    last_visited_local_id = Some(candidate.local_id.clone());
                }
                Ok(false) => {
                    last_visited_local_id = Some(candidate.local_id.clone());
                }
                Err(err) if is_backfill_document_decode_error(&err) => {
                    failed_documents += 1;
                    last_visited_local_id = Some(candidate.local_id.clone());
                }
                Err(err) => return Err(err),
            }
        }
        let (ctr_processed, ctr_pruned) = backfill_containers_bounded(storage, batch_limit)?;
        processed_containers = ctr_processed;
        pruned_container_orphans = ctr_pruned;
    }

    let cursor_for_count = if failed_documents > 0 || after_document_local_id.is_some() {
        last_visited_local_id.as_deref()
    } else {
        None
    };
    let remaining_documents = count_remaining_stale_documents(storage, cursor_for_count)?;
    let remaining_containers = count_remaining_stale_containers(storage)?;
    let next_document_cursor = if remaining_documents > 0 {
        last_visited_local_id
    } else {
        None
    };
    Ok(IndexBackfillBatchResult {
        processed_documents,
        failed_documents,
        processed_containers,
        pruned_document_orphans,
        pruned_container_orphans,
        remaining_documents,
        remaining_containers,
        next_document_cursor,
        done: remaining_documents == 0 && remaining_containers == 0,
    })
}
