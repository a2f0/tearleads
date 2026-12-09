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

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::containers::{
    get_container_tombstone, quarantine_containers_discovery,
};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};

use super::SyncError;
use super::containers_apply::{apply_document_lane_page, apply_parent_lane_page};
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

fn quarantine_authoritative_404<S: StoragePort + ?Sized>(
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
        return Err(SyncError::Protocol(
            "parent-lanes query returned empty results".to_owned(),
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
        ContainerParentLaneResult::IdsPage { .. } => Err(SyncError::Protocol(
            "unexpected idsPage during full parent-lane crawl".to_owned(),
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
            let applied = apply_parent_lane_page(
                storage,
                &lane_key,
                parent_id,
                &items,
                &tombstones,
                next_watermark.as_ref(),
                revalidation_revision,
                now_iso,
                outcome,
            )?;
            if applied && has_more {
                let Some(ref next) = next_watermark else {
                    return Err(SyncError::Protocol(
                        "parent lane returned hasMore: true without nextWatermark".to_owned(),
                    ));
                };
                if watermark == Some(next) {
                    return Err(SyncError::Protocol(
                        "parent lane watermark failed to advance across pages".to_owned(),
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
    let lane_key = ContainerSyncLane::Documents(container_id.to_owned());
    let results = query_container_document_lanes(
        client,
        &[ContainerDocumentLaneRequest {
            lane_id: lane_id.to_owned(),
            container_id: container_id.to_owned(),
            watermark: watermark.cloned(),
            limit: Some(DEFAULT_CONTAINER_READ_LANE_LIMIT),
            heads_only: false,
        }],
        None,
    )?;
    let Some(first) = results.into_iter().next() else {
        return Err(SyncError::Protocol(
            "document-lanes query returned empty results".to_owned(),
        ));
    };
    outcome.pages_fetched += 1;

    match first {
        ContainerDocumentLaneResult::Failure {
            lane_id: resp_lane,
            failure,
        } => {
            if resp_lane != lane_id {
                return Err(SyncError::Protocol(format!(
                    "document-lane response laneId {resp_lane} != requested {lane_id}"
                )));
            }
            if failure.is_authoritative_not_found() {
                quarantine_authoritative_404(storage, container_id, now_iso)?;
            }
            outcome.lane_failure = Some(failure);
            Ok(ContainerLanePageStep {
                applied: false,
                has_more: false,
                next_watermark: None,
            })
        }
        ContainerDocumentLaneResult::Page {
            lane_id: resp_lane,
            items,
            tombstones,
            has_more,
            next_watermark,
            ..
        } => {
            if resp_lane != lane_id {
                return Err(SyncError::Protocol(format!(
                    "document-lane response laneId {resp_lane} != requested {lane_id}"
                )));
            }
            let settle_rev = (!has_more).then_some(revalidation_revision).flatten();
            let applied = apply_document_lane_page(
                storage,
                container_id,
                &lane_key,
                app_kind,
                &items,
                &tombstones,
                next_watermark.as_ref(),
                settle_rev,
                now_iso,
                outcome,
            )?;
            if applied && has_more {
                let Some(ref next) = next_watermark else {
                    return Err(SyncError::Protocol(
                        "document lane returned hasMore: true without nextWatermark".to_owned(),
                    ));
                };
                if watermark == Some(next) {
                    return Err(SyncError::Protocol(
                        "document lane watermark failed to advance across pages".to_owned(),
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

/// Crawls one container's document listing lane to exhaustion from its persisted
/// watermark, upserting discovered document heads, applying unlink tombstones,
/// advancing the lane watermark, and settling `revalidation_revision` via CAS
/// upon completion (`DiscoveryLaneResumption.tla`: `SettledLaneIsApplied`).
///
/// Caller contract: `app_kind` is the single local document-store scope key
/// (matching `documents.app_kind`, e.g. `"workspace"` or `"note"`) under which
/// all documents discovered on `container_id`'s lane are indexed; callers using
/// distinct app scopes per container must pass that container's consistent
/// `app_kind`.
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
        get_container_sync_watermark(storage, &lane_key)?.map(|wm| SyncWatermarkWire {
            id: wm.watermark_id,
            updated_at: wm.watermark_updated_at,
        });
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
