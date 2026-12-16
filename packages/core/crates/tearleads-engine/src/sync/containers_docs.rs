//! Container document-lane single-page stepping, full crawling, and atomic
//! SQLite page application (`POST /containers/documents/query`).

use tearleads_core::canonical::StringMap;

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::container_access::recompute_documents_effective_access_for_server_ids;
use tearleads_client::repos::containers::get_container_tombstone;
use tearleads_client::repos::documents::{
    DocumentRecord, find_document_by_server_id, get_document_projection,
    list_document_container_links, replace_document_container_links, unlink_document_container,
    update_document_projection_container, upsert_document,
};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::verdicts::get_document_sync_progress;
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::editing::document_relink_intent::{
    FULL_RESCAN_REVALIDATION_PREFIX, mark_parked_placement_reconciled_for_doc,
};

use super::SyncError;
use super::containers::ContainerLanePageStep;
use super::containers_apply::frontier_covers_through_version;
use super::containers_types::{
    DocumentLaneCrawlOutcome, MAX_LANE_CRAWL_PAGES, iso_timestamp_is_strictly_newer,
};
use super::containers_wire::{
    ContainerDocumentLaneRequest, ContainerDocumentLaneResult, ContainerDocumentSummaryWire,
    ContainerDocumentTombstoneWire, DEFAULT_CONTAINER_READ_LANE_LIMIT,
    MAX_CONTAINER_READ_BATCH_LIMIT, SyncWatermarkWire, query_container_document_lanes,
};
use super::executor_doc_adopt_move::{
    finish_document_lane_page_state, has_replayable_placement_intent,
};
use super::http::SyncHttpClient;

/// Input state for one container lane in [`step_container_document_lanes_batch`].
#[derive(Debug, Clone)]
pub struct DocumentLaneBatchEntry {
    /// Target container ID.
    pub container_id: String,
    /// Stable wire `laneId` (`docs:<container_id>`).
    pub lane_id: String,
    /// Current persisted watermark, if any.
    pub watermark: Option<SyncWatermarkWire>,
    /// Active revalidation revision to settle on the final page, if any.
    pub revalidation_revision: Option<String>,
    /// Accumulated crawl outcome across pages.
    pub outcome: DocumentLaneCrawlOutcome,
}

fn apply_document_lane_batch_result<S: StoragePort + ?Sized>(
    storage: &mut S,
    entry: &mut DocumentLaneBatchEntry,
    res: ContainerDocumentLaneResult,
    app_kind: &str,
    now_iso: &str,
) -> Result<ContainerLanePageStep, SyncError> {
    entry.outcome.pages_fetched += 1;
    let lane_key = ContainerSyncLane::Documents(entry.container_id.clone());
    match res {
        ContainerDocumentLaneResult::Failure { failure, .. } => {
            entry.outcome.lane_failure = Some(failure);
            Ok(ContainerLanePageStep {
                applied: false,
                has_more: false,
                next_watermark: None,
            })
        }
        ContainerDocumentLaneResult::Page {
            items,
            tombstones,
            has_more,
            next_watermark,
            ..
        } => {
            let settle_rev = (!has_more)
                .then_some(entry.revalidation_revision.as_deref())
                .flatten();
            let applied = apply_document_lane_page(
                storage,
                &entry.container_id,
                &lane_key,
                app_kind,
                &items,
                &tombstones,
                next_watermark.as_ref(),
                settle_rev,
                now_iso,
                &mut entry.outcome,
            )?;
            if applied && has_more {
                match next_watermark.as_ref() {
                    None => Err(SyncError::protocol(
                        "document lane returned hasMore: true without nextWatermark",
                    )),
                    Some(next) if entry.watermark.as_ref() == Some(next) => {
                        Err(SyncError::protocol(
                            "document lane watermark failed to advance across pages",
                        ))
                    }
                    Some(_) => Ok(ContainerLanePageStep {
                        applied,
                        has_more: true,
                        next_watermark,
                    }),
                }
            } else {
                Ok(ContainerLanePageStep {
                    applied,
                    has_more: false,
                    next_watermark,
                })
            }
        }
    }
}

/// Fetches and atomically applies one batched page for 1..=32 container
/// document listing lanes in a single `POST /containers/documents/query` call.
///
/// # Errors
/// Returns [`SyncError`] on HTTP/transport failure or empty batch input.
pub fn step_container_document_lanes_batch<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    app_kind: &str,
    now_iso: &str,
    entries: &mut [DocumentLaneBatchEntry],
) -> Result<Vec<Result<ContainerLanePageStep, SyncError>>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let lane_count = u32::try_from(entries.len()).unwrap_or(1).max(1);
    let per_lane_limit =
        (MAX_CONTAINER_READ_BATCH_LIMIT / lane_count).clamp(1, DEFAULT_CONTAINER_READ_LANE_LIMIT);
    let requests: Vec<ContainerDocumentLaneRequest> = entries
        .iter()
        .map(|entry| ContainerDocumentLaneRequest {
            lane_id: entry.lane_id.clone(),
            container_id: entry.container_id.clone(),
            watermark: entry.watermark.clone(),
            limit: Some(per_lane_limit),
            heads_only: false,
        })
        .collect();
    let results = query_container_document_lanes(client, &requests, None)?;
    let mut by_lane = tearleads_core::canonical::StringMap::new();
    for res in results {
        let key = match &res {
            ContainerDocumentLaneResult::Failure { lane_id, .. }
            | ContainerDocumentLaneResult::Page { lane_id, .. } => lane_id.clone(),
        };
        let _ = by_lane.insert(key, res);
    }
    let mut steps = Vec::with_capacity(entries.len());
    for entry in entries.iter_mut() {
        let Some(res) = by_lane.remove(&entry.lane_id) else {
            steps.push(Err(SyncError::Protocol(format!(
                "document-lanes query omitted laneId {}",
                entry.lane_id
            ))));
            continue;
        };
        steps.push(apply_document_lane_batch_result(
            storage, entry, res, app_kind, now_iso,
        ));
    }
    Ok(steps)
}

fn validate_document_lane_entries(
    container_id: &str,
    items: &[ContainerDocumentSummaryWire],
    tombstones: &[ContainerDocumentTombstoneWire],
) -> Result<(), SyncError> {
    for item in items {
        if !item.linked_container_ids.iter().any(|c| c == container_id) {
            return Err(SyncError::Protocol(format!(
                "document {} on container lane {container_id} omitted {container_id} from linkedContainerIds",
                item.id
            )));
        }
    }
    for tomb in tombstones {
        if tomb.container_id != container_id {
            return Err(SyncError::Protocol(format!(
                "document tombstone {} containerId {} disagrees with requested document lane {container_id}",
                tomb.document_id, tomb.container_id
            )));
        }
    }
    Ok(())
}

fn is_discovered_doc_caught_up<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    record: &DocumentRecord,
    item: &ContainerDocumentSummaryWire,
) -> Result<bool, RepoError> {
    if record.snapshot_end_version.is_empty() {
        return Ok(false);
    }
    if item.update_count == 0 {
        return Ok(true);
    }
    Ok(
        get_document_sync_progress(tx, app_kind, &record.local_id)?.is_some_and(|prog| {
            prog.document_id == item.id
                && prog
                    .through_update_count
                    .is_some_and(|c| c >= item.update_count)
                && frontier_covers_through_version(
                    &record.snapshot_end_version,
                    prog.through_version.as_deref(),
                )
        }) && list_queued_history_updates(tx, app_kind, &record.local_id)?.is_empty(),
    )
}

fn apply_document_lane_tombstones<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    tombstones: &[ContainerDocumentTombstoneWire],
    item_updated_at_by_id: &StringMap<&str>,
    now_iso: &str,
) -> Result<(Vec<String>, bool), RepoError> {
    let mut unlinked = Vec::new();
    let mut skipped_for_placement = false;
    // Commit-ordered unlink tombstones on the requested lane keep live items
    // on earlier or equal normalized UTC instants (`documentDiscoveryInputs.ts`).
    for tomb in tombstones {
        if item_updated_at_by_id
            .get(tomb.document_id.as_str())
            .is_some_and(|&item_ts| !iso_timestamp_is_strictly_newer(&tomb.updated_at, item_ts))
        {
            continue;
        }
        if has_replayable_placement_intent(tx, &tomb.document_id)? {
            skipped_for_placement = true;
            continue;
        }
        if let Some(doc) = find_document_by_server_id(tx, app_kind, &tomb.document_id)? {
            unlink_document_container(tx, &tomb.document_id, &tomb.container_id)?;
            let remaining = list_document_container_links(tx, &tomb.document_id)?;
            let next_primary = remaining.first().map(String::as_str);
            if let Some(proj) = get_document_projection(tx, &doc.local_id)?
                && proj.container_id.as_deref() == Some(tomb.container_id.as_str())
            {
                update_document_projection_container(tx, &doc.local_id, next_primary, now_iso)?;
            }
            unlinked.push(tomb.document_id.clone());
        }
    }
    if !unlinked.is_empty() {
        let doc_refs: Vec<&str> = unlinked.iter().map(String::as_str).collect();
        let _ = recompute_documents_effective_access_for_server_ids(tx, &doc_refs)?;
    }
    Ok((unlinked, skipped_for_placement))
}

fn reconcile_discovered_item_links<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
    local_id: &str,
    item: &ContainerDocumentSummaryWire,
    now_iso: &str,
) -> Result<(), RepoError> {
    let link_refs: Vec<&str> = item
        .linked_container_ids
        .iter()
        .map(String::as_str)
        .collect();
    replace_document_container_links(tx, &item.id, &link_refs, now_iso)?;
    mark_parked_placement_reconciled_for_doc(tx, &item.id, now_iso)?;
    if let Some(proj) = get_document_projection(tx, local_id)? {
        let proj_still_linked = proj
            .container_id
            .as_deref()
            .is_some_and(|cid| item.linked_container_ids.iter().any(|l| l == cid));
        if !proj_still_linked {
            update_document_projection_container(tx, local_id, Some(container_id), now_iso)?;
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn apply_document_lane_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    lane_key: &ContainerSyncLane,
    app_kind: &str,
    items: &[ContainerDocumentSummaryWire],
    tombstones: &[ContainerDocumentTombstoneWire],
    next_watermark: Option<&SyncWatermarkWire>,
    settle_revision: Option<&str>,
    now_iso: &str,
    outcome: &mut DocumentLaneCrawlOutcome,
) -> Result<bool, SyncError> {
    validate_document_lane_entries(container_id, items, tombstones)?;
    let mut page_discovered = Vec::new();
    let mut page_unlinked = Vec::new();
    let mut settled = false;
    let mut skipped_for_placement = outcome.skipped_for_placement;
    let mut wake_local_intents = outcome.wake_local_intents;
    let item_updated_at_by_id = StringMap::from_pairs(
        items
            .iter()
            .map(|item| (item.id.clone(), item.updated_at.as_str())),
    );

    let applied = run_in_savepoint(storage, "apply_doc_lane", |tx| {
        if get_container_tombstone(tx, container_id)?.is_some_and(|t| !t.cleared) {
            return Ok(false);
        }
        for item in items {
            if get_document_purge_checkpoint(tx, &item.id)?.is_some() {
                continue;
            }
            let (record, update_links) =
                match super::executor_doc_adopt::resolve_discovered_doc_record(
                    tx,
                    app_kind,
                    container_id,
                    item,
                    now_iso,
                )? {
                    super::executor_doc_adopt::ResolvedDiscoveredDoc::Upsert(rec, upd) => {
                        (*rec, upd)
                    }
                    super::executor_doc_adopt::ResolvedDiscoveredDoc::DeferredCreateRetry => {
                        wake_local_intents = true;
                        continue;
                    }
                    super::executor_doc_adopt::ResolvedDiscoveredDoc::Ignore => continue,
                };
            let _ = upsert_document(tx, &record)?;
            if update_links {
                if has_replayable_placement_intent(tx, &item.id)? {
                    skipped_for_placement = true;
                    if record.local_id != item.id {
                        wake_local_intents = true;
                    }
                } else {
                    reconcile_discovered_item_links(
                        tx,
                        container_id,
                        &record.local_id,
                        item,
                        now_iso,
                    )?;
                }
                if !is_discovered_doc_caught_up(tx, app_kind, &record, item)? {
                    page_discovered.push(item.id.clone());
                }
            }
        }
        let (tomb_unlinked, tomb_skipped) = apply_document_lane_tombstones(
            tx,
            app_kind,
            tombstones,
            &item_updated_at_by_id,
            now_iso,
        )?;
        page_unlinked.extend(tomb_unlinked);
        skipped_for_placement |= tomb_skipped;
        settled = finish_document_lane_page_state(
            tx,
            container_id,
            lane_key,
            next_watermark,
            settle_revision,
            skipped_for_placement,
            now_iso,
        )?;
        Ok(true)
    })?;

    if applied {
        outcome.discovered_document_ids.extend(page_discovered);
        outcome.unlinked_document_ids.extend(page_unlinked);
        outcome.skipped_for_placement = skipped_for_placement;
        outcome.wake_local_intents = wake_local_intents;
        if settle_revision.is_some() {
            outcome.revalidation_settled = settled;
        }
    }
    Ok(applied)
}

/// Fetches and atomically applies one page of a container document listing lane
/// (`POST /containers/documents/query`).
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, protocol violation, watermark stall,
/// or repository error.
#[allow(clippy::too_many_arguments)]
pub fn step_container_document_lane_page<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    container_id: &str,
    app_kind: &str,
    lane_id: &str,
    watermark: Option<&SyncWatermarkWire>,
    revalidation_revision: Option<&str>,
    now_iso: &str,
    outcome: &mut DocumentLaneCrawlOutcome,
) -> Result<ContainerLanePageStep, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut entries = [DocumentLaneBatchEntry {
        container_id: container_id.to_owned(),
        lane_id: lane_id.to_owned(),
        watermark: watermark.cloned(),
        revalidation_revision: revalidation_revision.map(str::to_owned),
        outcome: std::mem::take(outcome),
    }];
    let results =
        step_container_document_lanes_batch(storage, client, app_kind, now_iso, &mut entries);
    *outcome = std::mem::take(&mut entries[0].outcome);
    results?
        .into_iter()
        .next()
        .ok_or_else(|| SyncError::protocol("document-lanes query returned empty results"))?
}

/// Crawls one container's document listing lane to exhaustion from its persisted
/// watermark, upserting discovered document heads, applying unlink tombstones,
/// advancing the lane watermark, and settling `revalidation_revision` via CAS
/// upon completion (`DiscoveryLaneResumption.tla`: `SettledLaneIsApplied`).
///
/// Refuses without issuing HTTP requests if `container_id` currently has an
/// uncleared hydration tombstone fence.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, protocol violation, pagination overflow,
/// or repository error.
pub fn crawl_container_document_lane<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    container_id: &str,
    app_kind: &str,
    revalidation_revision: Option<&str>,
    now_iso: &str,
) -> Result<DocumentLaneCrawlOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if get_container_tombstone(storage, container_id)?.is_some_and(|t| !t.cleared) {
        return Ok(DocumentLaneCrawlOutcome::default());
    }
    let lane_key = ContainerSyncLane::Documents(container_id.to_owned());
    let mut watermark =
        if revalidation_revision.is_some_and(|r| r.starts_with(FULL_RESCAN_REVALIDATION_PREFIX)) {
            None
        } else {
            get_container_sync_watermark(storage, &lane_key)?.map(|wm| SyncWatermarkWire {
                id: wm.watermark_id,
                updated_at: wm.watermark_updated_at,
            })
        };
    let lane_id = format!("docs:{container_id}");
    let mut outcome = DocumentLaneCrawlOutcome::default();

    for _ in 0..MAX_LANE_CRAWL_PAGES {
        let step = step_container_document_lane_page(
            storage,
            client,
            container_id,
            app_kind,
            &lane_id,
            watermark.as_ref(),
            revalidation_revision,
            now_iso,
            &mut outcome,
        )?;
        if !step.has_more {
            return Ok(outcome);
        }
        watermark = step.next_watermark;
    }

    Err(SyncError::Protocol(format!(
        "document lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
    )))
}
