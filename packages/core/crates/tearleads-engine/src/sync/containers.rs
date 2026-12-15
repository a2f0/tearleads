//! Container parent-lane and document-lane discovery crawlers over SQLite
//! repositories (`containers`, `container_hydration_tombstones`,
//! `container_sync_watermarks`, `document_lane_revalidations`, `documents`).
//!
//! Enforces:
//! - `ContainerTombstoneRecovery.tla`: unsigned listing tombstones and unsigned
//!   `404 container_not_found` responses quarantine the root and every cached
//!   descendant with `AccessRevoked` fences while strictly preserving
//!   `local_intents`, `documents` metadata, and `container_restoration` receipts;
//!   explicit `Deleted` tombstones never resurrect; `AccessRevoked` fences clear
//!   via generation-checked `clear_container_tombstone_if_generation` when an
//!   item carries a `restorationId` distinct from its last applied receipt, or
//!   when a pure descendant's single-use generation-bound `QuarantineParent`
//!   marker matches a now-cleared parent quarantine generation.
//!   Single-watermark deduplication matches TS `restorationReceipt.ts`;
//!   multi-generation freshness across arbitrary historical IDs requires signed
//!   writer-projection destination verification in the coordinator.
//! - `DiscoveryLaneResumption.tla`: discovered containers record owed
//!   `document_lane_revalidations` BEFORE advancing the parent watermark
//!   (`UnappliedLaneIsOwed`), and document lanes settle their revalidation
//!   revision atomically with the final page (`SettledLaneIsApplied`).

use std::collections::BTreeSet;

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::containers::{
    get_container_tombstone, quarantine_containers_discovery,
};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};

use super::SyncError;
use super::containers_apply::{ParentLanePageApplyOptions, apply_parent_lane_page};
pub use super::containers_docs::{
    DocumentLaneBatchEntry, crawl_container_document_lane, step_container_document_lane_page,
    step_container_document_lanes_batch,
};
use super::containers_membership::validate_root_ids_page_items;
pub use super::containers_membership::{
    ParentLaneMode, ROOT_MEMBERSHIP_FULL_LANE_ID, ROOT_MEMBERSHIP_LANE_ID, RootMembershipSweep,
    RootMembershipSweepEvent, RootMembershipSweepPhase, needs_full_root_fallback_for_ids_item,
    transition_root_membership_sweep,
};
pub use super::containers_root_crawl::{
    MembershipLanePageAction, RootMembershipStepCtx, apply_reconcile_outcome_to_crawl,
    crawl_root_parent_lane_with_membership,
    crawl_root_parent_lane_with_membership_with_fenced_cache, merge_parent_lane_crawl_outcome,
    record_fenced_root_fallback_results, step_root_membership_lane_page,
};
pub use super::containers_types::{
    DocumentLaneCrawlOutcome, MAX_LANE_CRAWL_PAGES, ParentLaneCrawlOutcome,
};
pub use super::containers_wire::{
    ContainerDocumentHeadWire, ContainerDocumentLaneRequest, ContainerDocumentLaneResult,
    ContainerDocumentSummaryWire, ContainerDocumentTombstoneWire, ContainerLaneFailure,
    ContainerParentIdItemWire, ContainerParentLaneRequest, ContainerParentLaneResult,
    ContainerSummaryWire, ContainerTombstoneWire, DEFAULT_CONTAINER_READ_LANE_LIMIT,
    MAX_CONTAINER_READ_BATCH_LIMIT, MAX_CONTAINER_READ_LANES, SyncWatermarkWire,
    query_container_document_lanes, query_container_parent_lanes,
};
use super::http::SyncHttpClient;

pub(super) fn quarantine_authoritative_404<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    let _ = quarantine_containers_discovery(storage, &[(container_id, now_iso)])?;
    Ok(())
}

/// Single-page outcome returned by [`step_container_parent_lane_page`] and
/// [`step_container_document_lane_page`] for step-driven async hosts (`wasm32`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerLanePageStep {
    /// Whether the page was applied without a terminal lane failure or tombstone abort.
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

    match first {
        ContainerParentLaneResult::Failure {
            lane_id: resp_lane,
            failure,
        } => {
            if resp_lane != lane_id {
                return Err(SyncError::Protocol(format!(
                    "parent-lane response laneId {resp_lane} != requested {lane_id}"
                )));
            }
            if failure.is_authoritative_not_found()
                && let Some(pid) = parent_id
            {
                quarantine_authoritative_404(storage, pid, now_iso)?;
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
            let empty_paused = BTreeSet::new();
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
                },
                &items,
                &tombstones,
                outcome,
                &mut ignored_root_items,
            )?;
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

/// Input state for one container parent lane in [`step_container_parent_lanes_batch`].
#[derive(Debug, Clone)]
pub struct ParentLaneBatchEntry {
    /// Parent container ID (`None` for root lane).
    pub parent_id: Option<String>,
    /// Stable wire `laneId` (`"root"`, `"root:membership"`, or `"parent:<id>"`).
    pub lane_id: String,
    /// Current persisted watermark, if any.
    pub watermark: Option<SyncWatermarkWire>,
    /// Active revalidation revision recorded for discovered children.
    pub revalidation_revision: String,
    /// Closed execution mode (`Delta`, `MembershipIds`, or `MembershipFull`).
    pub mode: ParentLaneMode,
    /// Organizations currently paused locally (excluded from access propagation).
    pub paused_org_ids: BTreeSet<String>,
    /// Live root IDs already observed by a paired membership sweep across earlier
    /// rounds (preserved when an ancestor tombstone lands on a later `"root"` page).
    pub preserved_root_ids: BTreeSet<String>,
    /// Compact root items observed on the most recent applied root-lane page.
    pub last_page_root_items: Vec<ContainerParentIdItemWire>,
    /// Container IDs tombstoned on the most recent applied parent-lane page.
    pub last_page_tombstoned_ids: Vec<String>,
    /// Accumulated crawl outcome across pages.
    pub outcome: ParentLaneCrawlOutcome,
}

impl ParentLaneBatchEntry {
    /// Creates a standard full-page parent-lane batch entry.
    #[must_use]
    pub fn new(
        parent_id: Option<String>,
        lane_id: String,
        watermark: Option<SyncWatermarkWire>,
        revalidation_revision: String,
        paused_org_ids: BTreeSet<String>,
    ) -> Self {
        Self {
            parent_id,
            lane_id,
            watermark,
            revalidation_revision,
            mode: ParentLaneMode::Delta,
            paused_org_ids,
            preserved_root_ids: BTreeSet::new(),
            last_page_root_items: Vec::new(),
            last_page_tombstoned_ids: Vec::new(),
            outcome: ParentLaneCrawlOutcome::default(),
        }
    }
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
    extra_preserved_root_ids: &BTreeSet<String>,
    now_iso: &str,
) -> Result<ContainerLanePageStep, SyncError> {
    entry.outcome.pages_fetched += 1;
    entry.last_page_root_items.clear();
    entry.last_page_tombstoned_ids.clear();
    let lane_key = ContainerSyncLane::Parent(entry.parent_id.clone());
    match res {
        ContainerParentLaneResult::Failure { failure, .. } => {
            if failure.is_authoritative_not_found()
                && let Some(ref pid) = entry.parent_id
            {
                quarantine_authoritative_404(storage, pid, now_iso)?;
            }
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
                },
                &items,
                &tombstones,
                &mut entry.outcome,
                &mut entry.last_page_root_items,
            )?;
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
    let results = query_container_parent_lanes(client, &requests)?;
    let mut by_lane = tearleads_core::canonical::StringMap::new();
    let mut batch_live_root_ids = BTreeSet::new();
    for res in results {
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
    let empty_preserved = BTreeSet::new();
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
                combined_preserved = tearleads_core::canonical::collect_btree_set(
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
