//! Container parent-lane and document-lane discovery crawlers over SQLite
//! repositories (`containers`, `container_hydration_tombstones`,
//! `container_sync_watermarks`, `document_lane_revalidations`, `documents`).
//!
//! Enforces:
//! - `ContainerTombstoneRecovery.tla`: unsigned parent-lane listing tombstones
//!   quarantine the root and every cached descendant with `AccessRevoked`
//!   fences while strictly preserving `local_intents` and `documents` metadata;
//!   explicit `Deleted` tombstones never resurrect; standalone
//!   `404 container_not_found` lane failures never tear down local containers
//!   without an explicit parent-lane tombstone (matching TS discovery semantics
//!   so billing-purged local folders survive until replacement recovery); a
//!   listing that names a folder behind an `AccessRevoked` fence only asks for
//!   its signed state (`step_container_restore`), which alone lifts the fence.
//! - `DiscoveryLaneResumption.tla`: discovered containers record owed
//!   `document_lane_revalidations` BEFORE advancing the parent watermark
//!   (`UnappliedLaneIsOwed`), and document lanes settle their revalidation
//!   revision atomically with the final page (`SettledLaneIsApplied`).

/// What a listing may say about a folder's role and name.
#[path = "container_roles.rs"]
pub(in crate::sync) mod container_roles;

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::container_restorations::count_container_removals;
use tearleads_client::repos::containers::get_container_tombstone;
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::crawl::container_restorations::containers_batch_entry::LatePages;
pub use crate::sync::crawl::container_restorations::containers_batch_entry::ParentLaneBatchEntry;
use crate::sync::crawl::container_restorations::containers_fence::drop_left_folders;
use crate::sync::crawl::containers_apply::PageApplication;
use crate::sync::crawl::containers_apply::{ParentLanePageApplyOptions, apply_parent_lane_page};
pub use crate::sync::crawl::containers_docs::{
    DocumentLaneBatchEntry, crawl_container_document_lane, step_container_document_lane_page,
    step_container_document_lanes_batch,
};
use crate::sync::crawl::containers_membership::validate_root_ids_page_items;
pub use crate::sync::crawl::containers_membership::{
    ParentLaneMode, ROOT_MEMBERSHIP_FULL_LANE_ID, ROOT_MEMBERSHIP_LANE_ID, RootMembershipSweep,
    RootMembershipSweepEvent, RootMembershipSweepPhase, RootSweepReconcileOutcome,
    needs_full_root_fallback_for_ids_item, transition_root_membership_sweep,
};
pub use crate::sync::crawl::containers_root_crawl::{
    MembershipLanePageAction, RootMembershipStepCtx, apply_reconcile_outcome_to_crawl,
    crawl_root_parent_lane_with_membership,
    crawl_root_parent_lane_with_membership_with_fenced_cache, merge_parent_lane_crawl_outcome,
    record_fenced_root_fallback_results, step_root_membership_lane_page,
};
pub use crate::sync::crawl::containers_types::{
    DocumentLaneCrawlOutcome, MAX_LANE_CRAWL_PAGES, ParentLaneCrawlOutcome,
};
pub use crate::sync::crawl::containers_wire::{
    ContainerDocumentHeadWire, ContainerDocumentLaneRequest, ContainerDocumentLaneResult,
    ContainerDocumentSummaryWire, ContainerDocumentTombstoneWire, ContainerLaneFailure,
    ContainerParentIdItemWire, ContainerParentLaneRequest, ContainerParentLaneResult,
    ContainerSummaryWire, ContainerTombstoneWire, DEFAULT_CONTAINER_READ_LANE_LIMIT,
    MAX_CONTAINER_READ_BATCH_LIMIT, MAX_CONTAINER_READ_LANES, SyncWatermarkWire,
    query_container_document_lanes, query_container_parent_lanes,
};
use crate::sync::transport::http::SyncHttpClient;

/// Single-page outcome returned by [`step_container_parent_lane_page`] and
/// [`step_container_document_lane_page`] for step-driven async hosts (`wasm32`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerLanePageStep {
    /// Whether the crawl may go on, which a lane failure or a removed parent ends.
    pub applied: bool,
    /// Whether the server advertised additional pages beyond `next_watermark`.
    pub has_more: bool,
    /// Watermark cursor for the subsequent page when `has_more` is `true`.
    pub next_watermark: Option<SyncWatermarkWire>,
}

/// Fetches and atomically applies one page of a container parent lane
/// (`POST /containers/parent-lanes/query`).
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, protocol violation, watermark stall,
/// or repository error.
#[allow(clippy::too_many_arguments)]
pub fn step_container_parent_lane_page<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    parent_id: Option<&str>,
    lane_id: &str,
    watermark: Option<&SyncWatermarkWire>,
    revalidation_revision: &str,
    now_iso: &str,
    outcome: &mut ParentLaneCrawlOutcome,
) -> Result<ContainerLanePageStep, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let lane_key = ContainerSyncLane::Parent(parent_id.map(str::to_owned));
    let results = query_container_parent_lanes(
        client,
        &[ContainerParentLaneRequest {
            lane_id: lane_id.to_owned(),
            parent_id: parent_id.map(str::to_owned),
            watermark: watermark.cloned(),
            limit: Some(DEFAULT_CONTAINER_READ_LANE_LIMIT),
            ids_only: false,
        }],
    )?;
    let Some(first) = results.into_iter().next() else {
        return Err(SyncError::protocol(
            "parent-lanes query returned empty results",
        ));
    };
    outcome.pages_fetched += 1;

    match drop_left_folders(storage, first)? {
        ContainerParentLaneResult::Failure {
            lane_id: resp_lane,
            failure,
        } => {
            if resp_lane != lane_id {
                return Err(SyncError::Protocol(format!(
                    "parent-lane response laneId {resp_lane} != requested {lane_id}"
                )));
            }
            outcome.lane_failure = Some(failure);
            Ok(ContainerLanePageStep {
                applied: false,
                has_more: false,
                next_watermark: None,
            })
        }
        ContainerParentLaneResult::IdsPage { .. } => Err(SyncError::protocol(
            "unexpected idsPage during full parent-lane crawl",
        )),
        ContainerParentLaneResult::Page {
            lane_id: resp_lane,
            items,
            tombstones,
            has_more,
            next_watermark,
        } => {
            if resp_lane != lane_id {
                return Err(SyncError::Protocol(format!(
                    "parent-lane response laneId {resp_lane} != requested {lane_id}"
                )));
            }
            let empty_paused = StringSet::new();
            let mut ignored_root_items = Vec::new();
            let applied = apply_parent_lane_page(
                storage,
                &ParentLanePageApplyOptions {
                    lane_key: &lane_key,
                    expected_parent_id: parent_id,
                    next_watermark: next_watermark.as_ref(),
                    revalidation_revision,
                    now_iso,
                    skip_watermark_write: false,
                    paused_org_ids: &empty_paused,
                    extra_preserved_root_ids: &empty_paused,
                    // Nothing else runs here while the answer is on its way.
                    removals_at_request: None,
                    late_pages: LatePages::AskAgain(0),
                },
                &items,
                &tombstones,
                outcome,
                &mut ignored_root_items,
            )? == PageApplication::Applied;
            if applied && has_more {
                let Some(ref next) = next_watermark else {
                    return Err(SyncError::protocol(
                        "parent lane returned hasMore: true without nextWatermark",
                    ));
                };
                if watermark == Some(next) {
                    return Err(SyncError::protocol(
                        "parent lane watermark failed to advance across pages",
                    ));
                }
            }
            Ok(ContainerLanePageStep {
                applied,
                has_more: applied && has_more,
                next_watermark,
            })
        }
    }
}

/// Crawls one container parent lane (`None` = root lane, `Some(id)` = child lane)
/// to exhaustion from its persisted watermark, enforcing tombstone fences and
/// recording owed document-lane revalidations atomically with watermark updates.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, protocol violation, pagination overflow,
/// or SQLite repository error (such as cross-org ownership mismatch).
pub fn crawl_container_parent_lane<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    parent_id: Option<&str>,
    revalidation_revision: &str,
    now_iso: &str,
) -> Result<ParentLaneCrawlOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if let Some(pid) = parent_id
        && get_container_tombstone(storage, pid)?.is_some_and(|t| !t.cleared)
    {
        return Ok(ParentLaneCrawlOutcome::default());
    }
    let lane_key = ContainerSyncLane::Parent(parent_id.map(str::to_owned));
    let mut watermark =
        get_container_sync_watermark(storage, &lane_key)?.map(|wm| SyncWatermarkWire {
            id: wm.watermark_id,
            updated_at: wm.watermark_updated_at,
        });
    let lane_id = parent_id.map_or_else(|| "root".to_owned(), |p| format!("parent:{p}"));
    let mut outcome = ParentLaneCrawlOutcome::default();

    for _ in 0..MAX_LANE_CRAWL_PAGES {
        let step = step_container_parent_lane_page(
            storage,
            client,
            parent_id,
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
        "parent lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
    )))
}

fn check_parent_lane_next_step(
    applied: bool,
    has_more: bool,
    current_watermark: Option<&SyncWatermarkWire>,
    next_watermark: Option<SyncWatermarkWire>,
) -> Result<ContainerLanePageStep, SyncError> {
    if applied && has_more {
        match next_watermark.as_ref() {
            None => Err(SyncError::protocol(
                "parent lane returned hasMore: true without nextWatermark",
            )),
            Some(next) if current_watermark == Some(next) => Err(SyncError::protocol(
                "parent lane watermark failed to advance across pages",
            )),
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

fn apply_parent_lane_batch_result<S: StoragePort + ?Sized>(
    storage: &mut S,
    entry: &mut ParentLaneBatchEntry,
    res: ContainerParentLaneResult,
    extra_preserved_root_ids: &StringSet,
    now_iso: &str,
) -> Result<ContainerLanePageStep, SyncError> {
    entry.outcome.pages_fetched += 1;
    entry.last_page_root_items.clear();
    entry.last_page_tombstoned_ids.clear();
    let removals_at_request = entry.removals_at_request.take();
    let lane_key = ContainerSyncLane::Parent(entry.parent_id.clone());
    match res {
        ContainerParentLaneResult::Failure { failure, .. } => {
            entry.outcome.lane_failure = Some(failure);
            Ok(ContainerLanePageStep {
                applied: false,
                has_more: false,
                next_watermark: None,
            })
        }
        ContainerParentLaneResult::IdsPage {
            items,
            has_more,
            next_watermark,
            ..
        } => {
            if !entry.mode.is_ids_only() {
                return Err(SyncError::protocol(
                    "unexpected idsPage during full parent-lane crawl",
                ));
            }
            validate_root_ids_page_items(&items)?;
            entry.last_page_root_items = items;
            check_parent_lane_next_step(true, has_more, entry.watermark.as_ref(), next_watermark)
        }
        ContainerParentLaneResult::Page {
            items,
            tombstones,
            has_more,
            next_watermark,
            ..
        } => {
            if entry.mode.is_ids_only() {
                return Err(SyncError::protocol(
                    "unexpected full page during idsOnly parent-lane crawl",
                ));
            }
            entry.respect_cleared_position(storage, &lane_key)?;
            let prev_tomb_len = entry.outcome.tombstoned_container_ids.len();
            let applied = apply_parent_lane_page(
                storage,
                &ParentLanePageApplyOptions {
                    lane_key: &lane_key,
                    expected_parent_id: entry.parent_id.as_deref(),
                    next_watermark: next_watermark.as_ref(),
                    revalidation_revision: &entry.revalidation_revision,
                    now_iso,
                    skip_watermark_write: entry.mode.skips_watermark_write(),
                    paused_org_ids: &entry.paused_org_ids,
                    extra_preserved_root_ids,
                    removals_at_request,
                    late_pages: entry.late_pages,
                },
                &items,
                &tombstones,
                &mut entry.outcome,
                &mut entry.last_page_root_items,
            )?;
            match applied {
                PageApplication::Overtaken => return Ok(entry.ask_again()),
                PageApplication::LeftOut => entry.late_pages = LatePages::LeftOut,
                PageApplication::Applied | PageApplication::ParentRemoved => {}
            }
            let applied = applied != PageApplication::ParentRemoved;
            if applied {
                entry.last_page_tombstoned_ids = entry
                    .outcome
                    .tombstoned_container_ids
                    .get(prev_tomb_len..)
                    .unwrap_or_default()
                    .to_vec();
            }
            check_parent_lane_next_step(applied, has_more, entry.watermark.as_ref(), next_watermark)
        }
    }
}

/// Fetches and atomically applies one batched page for 1..=32 container parent
/// lanes in a single `POST /containers/parent-lanes/query` call.
///
/// # Errors
/// Returns [`SyncError`] on HTTP/transport failure or empty batch input.
pub fn step_container_parent_lanes_batch<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    now_iso: &str,
    entries: &mut [ParentLaneBatchEntry],
) -> Result<Vec<Result<ContainerLanePageStep, SyncError>>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let lane_count = u32::try_from(entries.len()).unwrap_or(1).max(1);
    let per_lane_limit =
        (MAX_CONTAINER_READ_BATCH_LIMIT / lane_count).clamp(1, DEFAULT_CONTAINER_READ_LANE_LIMIT);
    let requests: Vec<ContainerParentLaneRequest> = entries
        .iter()
        .map(|entry| ContainerParentLaneRequest {
            lane_id: entry.lane_id.clone(),
            parent_id: entry.parent_id.clone(),
            watermark: entry.watermark.clone(),
            limit: Some(per_lane_limit),
            ids_only: entry.mode.is_ids_only(),
        })
        .collect();
    if entries.iter().any(|e| e.removals_at_request.is_none()) {
        let removals = count_container_removals(storage)?;
        for entry in entries.iter_mut() {
            let _ = entry.removals_at_request.get_or_insert(removals);
        }
    }
    let results = query_container_parent_lanes(client, &requests)?;
    let mut by_lane = tearleads_core::canonical::StringMap::new();
    let mut batch_live_root_ids = StringSet::new();
    for res in results {
        let res = drop_left_folders(storage, res)?;
        let key = match &res {
            ContainerParentLaneResult::IdsPage { lane_id, items, .. } => {
                if lane_id == ROOT_MEMBERSHIP_LANE_ID && validate_root_ids_page_items(items).is_ok()
                {
                    batch_live_root_ids.extend(items.iter().map(|i| i.id.clone()));
                }
                lane_id.clone()
            }
            ContainerParentLaneResult::Page { lane_id, items, .. } => {
                if lane_id == ROOT_MEMBERSHIP_FULL_LANE_ID {
                    batch_live_root_ids.extend(items.iter().map(|i| i.id.clone()));
                }
                lane_id.clone()
            }
            ContainerParentLaneResult::Failure { lane_id, .. } => lane_id.clone(),
        };
        let _ = by_lane.insert(key, res);
    }
    let empty_preserved = StringSet::new();
    let mut steps = Vec::with_capacity(entries.len());
    for entry in entries.iter_mut() {
        let Some(res) = by_lane.remove(&entry.lane_id) else {
            steps.push(Err(SyncError::Protocol(format!(
                "parent-lanes query omitted laneId {}",
                entry.lane_id
            ))));
            continue;
        };
        let combined_preserved;
        let preserved = if entry.parent_id.is_none() {
            if entry.preserved_root_ids.is_empty() {
                &batch_live_root_ids
            } else {
                combined_preserved = tearleads_core::canonical::StringSet::from_iter(
                    batch_live_root_ids
                        .iter()
                        .chain(entry.preserved_root_ids.iter())
                        .cloned(),
                );
                &combined_preserved
            }
        } else {
            &empty_preserved
        };
        steps.push(apply_parent_lane_batch_result(
            storage, entry, res, preserved, now_iso,
        ));
    }
    Ok(steps)
}
