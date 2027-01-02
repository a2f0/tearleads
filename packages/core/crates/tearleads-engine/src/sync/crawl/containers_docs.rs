//! Container document-lane single-page stepping, full crawling, and atomic
//! SQLite page application (`POST /containers/documents/query`).

use tearleads_core::canonical::StringMap;

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::containers::get_container_tombstone;
use tearleads_client::repos::document_runtime::mark_document_attachment_repair_requested;
use tearleads_client::repos::documents::upsert_document;
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, get_container_sync_watermark, is_full_rescan_revalidation,
};

use crate::sync::SyncError;
use crate::sync::crawl::containers::ContainerLanePageStep;
use crate::sync::crawl::containers_types::{DocumentLaneCrawlOutcome, MAX_LANE_CRAWL_PAGES};
use crate::sync::crawl::containers_wire::{
    ContainerDocumentLaneRequest, ContainerDocumentLaneResult, ContainerDocumentSummaryWire,
    ContainerDocumentTombstoneWire, DEFAULT_CONTAINER_READ_LANE_LIMIT,
    MAX_CONTAINER_READ_BATCH_LIMIT, SyncWatermarkWire, query_container_document_lanes,
};
use crate::sync::crawl::listing_reads::owe_listed_document_read;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::ids::ContainerId;
use crate::sync::placements::held_placements::{hold_listed_tombstones, show_listed_placement};
use crate::sync::runner::executor_doc_adopt::{
    ResolvedDiscoveredDoc, resolve_discovered_doc_record,
};
use crate::sync::runner::executor_doc_adopt_move::{
    finish_document_lane_page_state, has_replayable_placement_intent,
};
use crate::sync::transport::http::SyncHttpClient;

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

fn apply_document_lane_batch_result<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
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
                rng,
                &DocumentLanePageApplyInput {
                    container_id: ContainerId::new(&entry.container_id),
                    lane_key: &lane_key,
                    app_kind,
                    items: &items,
                    tombstones: &tombstones,
                    next_watermark: next_watermark.as_ref(),
                    settle_revision: settle_rev,
                    now_iso,
                },
                &mut entry.outcome,
            )?;
            if applied {
                entry.outcome.applied_pages += 1;
            }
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
pub fn step_container_document_lanes_batch<S, R, H, K>(
    storage: &mut S,
    rng: &mut R,
    client: &mut SyncHttpClient<'_, H, K>,
    app_kind: &str,
    now_iso: &str,
    entries: &mut [DocumentLaneBatchEntry],
) -> Result<Vec<Result<ContainerLanePageStep, SyncError>>, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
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
            storage, rng, entry, res, app_kind, now_iso,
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

pub(in crate::sync) struct DocumentLanePageApplyInput<'a> {
    pub(in crate::sync) container_id: ContainerId<'a>,
    pub(in crate::sync) lane_key: &'a ContainerSyncLane,
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) items: &'a [ContainerDocumentSummaryWire],
    pub(in crate::sync) tombstones: &'a [ContainerDocumentTombstoneWire],
    pub(in crate::sync) next_watermark: Option<&'a SyncWatermarkWire>,
    pub(in crate::sync) settle_revision: Option<&'a str>,
    pub(in crate::sync) now_iso: &'a str,
}

pub(in crate::sync) fn apply_document_lane_page<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    input: &DocumentLanePageApplyInput<'_>,
    outcome: &mut DocumentLaneCrawlOutcome,
) -> Result<bool, SyncError> {
    let container_id = input.container_id.as_str();
    let (items, tombstones, app_kind, now_iso) =
        (input.items, input.tombstones, input.app_kind, input.now_iso);
    validate_document_lane_entries(container_id, items, tombstones)?;
    // This device may have written a listed note before and lost its history with the
    // database. Its writer number is then known to the server, and the count behind
    // it is gone, so a new row never goes on under that number.
    let new_row_salt = random_uuid_v4(rng)?;
    let mut page_discovered = Vec::new();
    let mut page_repair = Vec::new();
    let mut page_unplaced = Vec::new();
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
            let listed = match resolve_discovered_doc_record(
                tx,
                app_kind,
                container_id,
                item,
                &new_row_salt,
                now_iso,
            )? {
                ResolvedDiscoveredDoc::Upsert(listed) => listed,
                ResolvedDiscoveredDoc::DeferredCreateRetry => {
                    // The folder is listed again once the create has settled.
                    skipped_for_placement = true;
                    wake_local_intents = true;
                    continue;
                }
                ResolvedDiscoveredDoc::Ignore => continue,
            };
            let record = &listed.record;
            let _ = upsert_document(tx, record)?;
            if listed.is_current && has_replayable_placement_intent(tx, &item.id)? {
                skipped_for_placement = true;
                if record.local_id != item.id {
                    wake_local_intents = true;
                }
            }
            if show_listed_placement(tx, container_id, &listed, item, now_iso)? {
                page_unplaced.push(item.id.clone());
            }
            if owe_listed_document_read(tx, app_kind, &listed, item, now_iso)? {
                page_discovered.push(item.id.clone());
            }
            if item.has_missing_blob_bytes {
                let repair_token = format!("{now_iso}#{new_row_salt}");
                mark_document_attachment_repair_requested(
                    tx,
                    app_kind,
                    &record.local_id,
                    &repair_token,
                )?;
                page_repair.push(item.id.clone());
            }
        }
        let held =
            hold_listed_tombstones(tx, app_kind, tombstones, &item_updated_at_by_id, now_iso)?;
        page_discovered.extend(held.owed);
        page_unplaced.extend(held.held);
        skipped_for_placement |= held.skipped_for_placement;
        settled = finish_document_lane_page_state(
            tx,
            container_id,
            input.lane_key,
            input.next_watermark,
            input.settle_revision,
            skipped_for_placement,
            now_iso,
        )?;
        Ok(true)
    })?;

    if applied {
        outcome.discovered_document_ids.extend(page_discovered);
        outcome.repair_attachment_document_ids.extend(page_repair);
        outcome.unplaced_document_ids.extend(page_unplaced);
        outcome.skipped_for_placement = skipped_for_placement;
        outcome.wake_local_intents = wake_local_intents;
        if input.settle_revision.is_some() {
            outcome.revalidation_settled = settled;
        }
    }
    Ok(applied)
}

/// Crawls one container's document listing lane to exhaustion from its persisted
/// watermark, noting which documents owe a read, hiding those with a tombstone,
/// advancing the lane watermark, and settling `revalidation_revision` via CAS
/// upon completion (`DiscoveryLaneResumption.tla`: `SettledLaneIsApplied`).
///
/// Refuses without issuing HTTP requests if `container_id` currently has an
/// uncleared hydration tombstone fence.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, protocol violation, pagination overflow,
/// or repository error.
pub fn crawl_container_document_lane<S, R, H, K>(
    storage: &mut S,
    rng: &mut R,
    client: &mut SyncHttpClient<'_, H, K>,
    container_id: &str,
    app_kind: &str,
    revalidation_revision: Option<&str>,
    now_iso: &str,
) -> Result<DocumentLaneCrawlOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut outcome = DocumentLaneCrawlOutcome::default();
    let input = DocumentLaneCrawlInput {
        container_id: ContainerId::new(container_id),
        app_kind,
        revalidation_revision,
        now_iso,
    };
    crawl_document_lane_pages(storage, rng, client, &input, &mut outcome)?;
    Ok(outcome)
}

pub(in crate::sync) struct DocumentLaneCrawlInput<'a> {
    pub(in crate::sync) container_id: ContainerId<'a>,
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) revalidation_revision: Option<&'a str>,
    pub(in crate::sync) now_iso: &'a str,
}

/// The same for a caller that needs what the pages before a failure did: the
/// watermark is past them, so the next crawl does not see them again.
pub(in crate::sync) fn crawl_document_lane_pages<S, R, H, K>(
    storage: &mut S,
    rng: &mut R,
    client: &mut SyncHttpClient<'_, H, K>,
    input: &DocumentLaneCrawlInput<'_>,
    outcome: &mut DocumentLaneCrawlOutcome,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let container_id = input.container_id.as_str();
    if get_container_tombstone(storage, container_id)?.is_some_and(|t| !t.cleared) {
        return Ok(());
    }
    let lane_key = ContainerSyncLane::Documents(container_id.to_owned());
    let watermark = if is_full_rescan_revalidation(input.revalidation_revision) {
        None
    } else {
        get_container_sync_watermark(storage, &lane_key)?.map(|wm| SyncWatermarkWire {
            id: wm.watermark_id,
            updated_at: wm.watermark_updated_at,
        })
    };
    let mut entries = [DocumentLaneBatchEntry {
        container_id: container_id.to_owned(),
        lane_id: format!("docs:{container_id}"),
        watermark,
        revalidation_revision: input.revalidation_revision.map(str::to_owned),
        outcome: std::mem::take(outcome),
    }];

    let mut crawl_err = None;
    for _ in 0..MAX_LANE_CRAWL_PAGES {
        let step_res = step_container_document_lanes_batch(
            storage,
            rng,
            client,
            input.app_kind,
            input.now_iso,
            &mut entries,
        )
        .and_then(|res| {
            res.into_iter()
                .next()
                .ok_or_else(|| SyncError::protocol("document-lanes query returned empty results"))?
        });
        match step_res {
            Ok(step) if !step.has_more => {
                *outcome = std::mem::take(&mut entries[0].outcome);
                return Ok(());
            }
            Ok(step) => {
                entries[0].watermark = step.next_watermark;
            }
            Err(err) => {
                crawl_err = Some(err);
                break;
            }
        }
    }
    *outcome = std::mem::take(&mut entries[0].outcome);
    Err(crawl_err.unwrap_or_else(|| {
        SyncError::Protocol(format!(
            "document lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
        ))
    }))
}
