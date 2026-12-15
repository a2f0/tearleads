//! Unwatermarked root-lane membership sweep (`idsOnly: true` with full-listing
//! fallback) and local container/document effective-access reconciliation.
//!
//! When a root parent lane has a saved watermark, pairing the watermarked
//! `"root"` delta lane with an unwatermarked `idsOnly: true` `"root:membership"`
//! lane inside the same `POST /containers/parent-lanes/query` batch detects
//! principal-policy and ancestor-grant access changes without re-listing
//! unchanged child or document lanes. Once the membership sweep drains cleanly,
//! [`reconcile_root_membership_and_effective_access`] derives every synced
//! container's and linked document's exact `effective_access_level` in one
//! SQLite savepoint.

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_access::{
    RootAccessReconcileOutcome, normalize_effective_access_level,
    reconcile_root_membership_and_effective_access,
};
use tearleads_client::repos::containers::{
    TombstoneReason, get_container, get_container_tombstone,
};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};

use super::SyncError;
use super::containers::{ParentLaneBatchEntry, step_container_parent_lanes_batch};
use super::containers_types::{
    ContainerParentIdItemWire, MAX_LANE_CRAWL_PAGES, ParentLaneCrawlOutcome, SyncWatermarkWire,
};
use super::http::SyncHttpClient;

/// Stable wire `laneId` for the compact unwatermarked `idsOnly` root-membership lane.
pub const ROOT_MEMBERSHIP_LANE_ID: &str = "root:membership";
/// Stable wire `laneId` for the unwatermarked full-summary root-membership fallback lane.
pub const ROOT_MEMBERSHIP_FULL_LANE_ID: &str = "root:membership-full";

/// Returns `true` when an `idsOnly` root-membership item requires falling back
/// to one unwatermarked full root-lane listing (`idsOnly: false`,
/// `skip_watermark_write: true`) to hydrate or structurally refresh it.
///
/// Pure `effective_access_level` changes on already-held synced containers do
/// **not** require a full fallback because
/// [`reconcile_root_membership_and_effective_access`] derives and persists
/// container and document access levels locally from the verified `idsOnly`
/// sweep.
///
/// # Errors
/// Returns [`RepoError`] on SQLite query failure.
pub fn needs_full_root_fallback_for_ids_item<S: StoragePort + ?Sized>(
    storage: &mut S,
    item: &ContainerParentIdItemWire,
    paused_org_ids: &BTreeSet<String>,
) -> Result<bool, RepoError> {
    if paused_org_ids.contains(&item.organization_id) {
        return Ok(false);
    }
    if let Some(held) = get_container(storage, &item.id)? {
        return Ok(held.server_created_at.is_none()
            || held.metadata_document_id.is_none()
            || held.organization_id != item.organization_id
            || held.parent_id != item.parent_id
            || held.system_slot != item.system_slot);
    }
    let deleted_fence = get_container_tombstone(storage, &item.id)?
        .is_some_and(|t| !t.cleared && t.reason == TombstoneReason::Deleted);
    Ok(!deleted_fence)
}

/// Validates that no root `idsPage` item cites itself as `parentId`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] on a self-parenting item.
pub(super) fn validate_root_ids_page_items(
    items: &[ContainerParentIdItemWire],
) -> Result<(), SyncError> {
    for item in items {
        if item.parent_id.as_deref() == Some(item.id.as_str()) {
            return Err(SyncError::Protocol(format!(
                "root-lane idsPage container {} cites itself as parentId",
                item.id
            )));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum RootMembershipSweepPhase {
    #[default]
    Collecting,
    FallbackNeeded,
    FallbackRunning,
    Completed,
    Failed,
}

/// Explicit state machine tracking one unwatermarked root-lane membership sweep
/// across paginated `idsPage` or full root-lane pages.
#[derive(Debug, Clone, Default)]
pub struct RootMembershipSweep {
    observed_access_by_id: BTreeMap<String, String>,
    phase: RootMembershipSweepPhase,
}

impl RootMembershipSweep {
    /// Creates a new uncompleted root-membership sweep accumulator.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns `true` when an `idsOnly` page requested a full-listing fallback
    /// that has not started yet.
    #[must_use]
    pub const fn is_fallback_needed(&self) -> bool {
        matches!(self.phase, RootMembershipSweepPhase::FallbackNeeded)
    }

    /// Returns `true` after [`Self::start_fallback`] transferred ownership to
    /// the unwatermarked full-summary fallback sweep.
    #[must_use]
    pub const fn is_fallback_started(&self) -> bool {
        matches!(self.phase, RootMembershipSweepPhase::FallbackRunning)
    }

    /// Returns `true` if any page in the active sweep failed.
    #[must_use]
    pub const fn is_failed(&self) -> bool {
        matches!(self.phase, RootMembershipSweepPhase::Failed)
    }

    /// Returns `true` when the active sweep drained cleanly without failure.
    #[must_use]
    pub const fn is_completed(&self) -> bool {
        matches!(self.phase, RootMembershipSweepPhase::Completed)
    }

    /// Records one `idsOnly` page and inspects SQLite to decide whether a full
    /// unwatermarked fallback sweep is required.
    ///
    /// Returns `Ok(true)` when the caller should transition to
    /// [`ROOT_MEMBERSHIP_FULL_LANE_ID`].
    ///
    /// # Errors
    /// Returns [`SyncError`] on self-parenting wire items or SQLite failure.
    pub fn record_ids_page<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        items: &[ContainerParentIdItemWire],
        paused_org_ids: &BTreeSet<String>,
    ) -> Result<bool, SyncError> {
        validate_root_ids_page_items(items)?;
        for item in items {
            let level = normalize_effective_access_level(&item.effective_access_level);
            let _ = self
                .observed_access_by_id
                .insert(item.id.clone(), level.to_owned());
            if matches!(self.phase, RootMembershipSweepPhase::Collecting)
                && needs_full_root_fallback_for_ids_item(storage, item, paused_org_ids)?
            {
                self.phase = RootMembershipSweepPhase::FallbackNeeded;
            }
        }
        Ok(self.is_fallback_needed())
    }

    /// Records compact root items extracted from a full unwatermarked root page.
    pub fn record_full_page_items(&mut self, items: &[ContainerParentIdItemWire]) {
        for item in items {
            let level = normalize_effective_access_level(&item.effective_access_level);
            let _ = self
                .observed_access_by_id
                .insert(item.id.clone(), level.to_owned());
        }
    }

    /// Transfers sweep ownership to the unwatermarked full-summary fallback,
    /// clearing partial `idsOnly` observations.
    pub fn start_fallback(&mut self) {
        self.observed_access_by_id.clear();
        self.phase = RootMembershipSweepPhase::FallbackRunning;
    }

    /// Marks the active sweep failed so reconciliation will not run from partial data.
    pub const fn mark_failed(&mut self) {
        self.phase = RootMembershipSweepPhase::Failed;
    }

    /// Marks the active sweep complete if no prior failure occurred.
    pub const fn mark_complete(&mut self) {
        if !matches!(self.phase, RootMembershipSweepPhase::Failed) {
            self.phase = RootMembershipSweepPhase::Completed;
        }
    }

    /// Reconciles local SQLite container/document effective access levels and
    /// `root_lane_member` flags when the sweep completed cleanly without failure.
    ///
    /// # Errors
    /// Returns [`RepoError`] on SQLite persistence failure.
    pub fn finish_and_reconcile<S: StoragePort + ?Sized>(
        self,
        storage: &mut S,
        paused_org_ids: &BTreeSet<String>,
        revalidation_revision: &str,
        now_iso: &str,
    ) -> Result<Option<RootAccessReconcileOutcome>, RepoError> {
        if !self.is_completed() {
            return Ok(None);
        }
        reconcile_root_membership_and_effective_access(
            storage,
            &self.observed_access_by_id,
            paused_org_ids,
            revalidation_revision,
            now_iso,
        )
        .map(Some)
    }
}

/// Merges `source` crawl counters and discovered IDs into `target`.
pub fn merge_parent_lane_crawl_outcome(
    target: &mut ParentLaneCrawlOutcome,
    source: ParentLaneCrawlOutcome,
) {
    target
        .hydrated_container_ids
        .extend(source.hydrated_container_ids);
    target
        .child_crawl_container_ids
        .extend(source.child_crawl_container_ids);
    target
        .metadata_sync_container_ids
        .extend(source.metadata_sync_container_ids);
    target
        .fenced_container_ids
        .extend(source.fenced_container_ids);
    target
        .tombstoned_container_ids
        .extend(source.tombstoned_container_ids);
    target.access_changed |= source.access_changed;
    target.updated_document_count = target
        .updated_document_count
        .saturating_add(source.updated_document_count);
    for cid in source.roster_profile_admin_promoted_ids {
        if !target.roster_profile_admin_promoted_ids.contains(&cid) {
            target.roster_profile_admin_promoted_ids.push(cid);
        }
    }
    if target.lane_failure.is_none() {
        target.lane_failure = source.lane_failure;
    }
    target.pages_fetched = target.pages_fetched.saturating_add(source.pages_fetched);
}

/// Merges a [`RootAccessReconcileOutcome`] into `target`.
pub fn apply_reconcile_outcome_to_crawl(
    target: &mut ParentLaneCrawlOutcome,
    reconciled: RootAccessReconcileOutcome,
) {
    if reconciled.any_changed() {
        target.access_changed = true;
    }
    target.updated_document_count = target
        .updated_document_count
        .saturating_add(reconciled.updated_document_count);
    for cid in reconciled.roster_profile_admin_promoted_ids {
        if !target.roster_profile_admin_promoted_ids.contains(&cid) {
            target.roster_profile_admin_promoted_ids.push(cid);
        }
    }
}

fn make_root_batch_entry(
    lane_id: &str,
    watermark: Option<SyncWatermarkWire>,
    ids_only: bool,
    skip_watermark_write: bool,
    paused_org_ids: &BTreeSet<String>,
    revalidation_revision: &str,
) -> ParentLaneBatchEntry {
    ParentLaneBatchEntry {
        parent_id: None,
        lane_id: lane_id.to_owned(),
        watermark,
        revalidation_revision: revalidation_revision.to_owned(),
        ids_only,
        skip_watermark_write,
        paused_org_ids: paused_org_ids.clone(),
        last_page_root_items: Vec::new(),
        outcome: ParentLaneCrawlOutcome::default(),
    }
}

struct RootCrawlRoundCtx<'a> {
    paired_ids_only: bool,
    paused_org_ids: &'a BTreeSet<String>,
    revalidation_revision: &'a str,
}

fn advance_root_crawl_round<S: StoragePort + ?Sized>(
    storage: &mut S,
    entries: Vec<ParentLaneBatchEntry>,
    steps: Vec<Result<super::containers::ContainerLanePageStep, SyncError>>,
    ctx: &RootCrawlRoundCtx<'_>,
    combined: &mut ParentLaneCrawlOutcome,
    sweep: &mut RootMembershipSweep,
) -> Result<(Vec<ParentLaneBatchEntry>, bool), SyncError> {
    let mut next_entries = Vec::new();
    let mut abort_sweep = false;

    for (mut entry, step_res) in entries.into_iter().zip(steps) {
        let step = step_res?;
        let page_items = std::mem::take(&mut entry.last_page_root_items);
        let lane_failed = entry.outcome.lane_failure.is_some() || !step.applied;
        let entry_outcome = std::mem::take(&mut entry.outcome);
        merge_parent_lane_crawl_outcome(combined, entry_outcome);

        let is_delta_root = entry.lane_id == "root";
        if lane_failed {
            sweep.mark_failed();
            if is_delta_root {
                abort_sweep = true;
            }
            continue;
        }

        if is_delta_root {
            if !ctx.paired_ids_only {
                sweep.record_full_page_items(&page_items);
                if !step.has_more {
                    sweep.mark_complete();
                }
            }
            if step.has_more {
                entry.watermark = step.next_watermark;
                next_entries.push(entry);
            }
        } else if entry.ids_only {
            if sweep.record_ids_page(storage, &page_items, ctx.paused_org_ids)? {
                sweep.start_fallback();
                next_entries.push(make_root_batch_entry(
                    ROOT_MEMBERSHIP_FULL_LANE_ID,
                    None,
                    false,
                    true,
                    ctx.paused_org_ids,
                    ctx.revalidation_revision,
                ));
            } else if step.has_more {
                entry.watermark = step.next_watermark;
                next_entries.push(entry);
            } else {
                sweep.mark_complete();
            }
        } else {
            sweep.record_full_page_items(&page_items);
            if step.has_more {
                entry.watermark = step.next_watermark;
                next_entries.push(entry);
            } else {
                sweep.mark_complete();
            }
        }
    }
    Ok((next_entries, abort_sweep))
}

/// Crawls the root container parent lane paired with an unwatermarked
/// root-membership sweep and reconciles local container/document effective
/// access levels once the sweep drains cleanly.
///
/// - When no root watermark is saved (cold start), crawls only the unwatermarked
///   full `"root"` lane and reconciles from its observed rows directly.
/// - When a root watermark is saved (warm catch-up), pairs `"root"` (watermarked)
///   and `"root:membership"` (`idsOnly: true`, unwatermarked) inside the same
///   batched `POST /containers/parent-lanes/query` request, falling back to one
///   unwatermarked full `"root:membership-full"` pass only if an `idsPage` cites
///   a missing or structurally changed non-paused container.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, protocol violation, pagination
/// overflow, or SQLite repository error.
pub fn crawl_root_parent_lane_with_membership<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    paused_org_ids: &BTreeSet<String>,
    revalidation_revision: &str,
    now_iso: &str,
) -> Result<ParentLaneCrawlOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let saved_watermark = get_container_sync_watermark(storage, &ContainerSyncLane::Parent(None))?
        .map(|wm| SyncWatermarkWire {
            id: wm.watermark_id,
            updated_at: wm.watermark_updated_at,
        });
    let paired_ids_only = saved_watermark.is_some();

    let mut active_entries = Vec::with_capacity(if paired_ids_only { 2 } else { 1 });
    active_entries.push(make_root_batch_entry(
        "root",
        saved_watermark,
        false,
        false,
        paused_org_ids,
        revalidation_revision,
    ));
    if paired_ids_only {
        active_entries.push(make_root_batch_entry(
            ROOT_MEMBERSHIP_LANE_ID,
            None,
            true,
            true,
            paused_org_ids,
            revalidation_revision,
        ));
    }

    let ctx = RootCrawlRoundCtx {
        paired_ids_only,
        paused_org_ids,
        revalidation_revision,
    };
    let mut combined = ParentLaneCrawlOutcome::default();
    let mut sweep = RootMembershipSweep::new();

    for _ in 0..MAX_LANE_CRAWL_PAGES {
        let steps =
            step_container_parent_lanes_batch(storage, client, now_iso, &mut active_entries)?;
        let (next_entries, abort_sweep) = advance_root_crawl_round(
            storage,
            active_entries,
            steps,
            &ctx,
            &mut combined,
            &mut sweep,
        )?;
        if abort_sweep || next_entries.is_empty() {
            if !abort_sweep
                && let Some(reconciled) = sweep.finish_and_reconcile(
                    storage,
                    paused_org_ids,
                    revalidation_revision,
                    now_iso,
                )?
            {
                apply_reconcile_outcome_to_crawl(&mut combined, reconciled);
            }
            return Ok(combined);
        }
        active_entries = next_entries;
    }

    Err(SyncError::Protocol(format!(
        "parent lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
    )))
}

#[cfg(test)]
mod iso_tests {
    use super::super::containers_types::{
        iso_timestamp_is_strictly_newer, parse_iso8601_utc_nanos,
    };

    #[test]
    fn parse_iso8601_validates_calendar_leap_days_signs_and_fractions() {
        assert!(parse_iso8601_utc_nanos("2024-02-29T23:59:59.123456789123Z").is_some());
        assert_eq!(parse_iso8601_utc_nanos("2026-02-29T00:00:00Z"), None);
        assert_eq!(parse_iso8601_utc_nanos("2026-02-31T00:00:00Z"), None);
        assert_eq!(parse_iso8601_utc_nanos("2026-04-31T00:00:00Z"), None);
        assert_eq!(parse_iso8601_utc_nanos("2026-04-01T+1:00:00Z"), None);
        assert_eq!(
            parse_iso8601_utc_nanos("2026-04-01T02:00:01+02:00"),
            parse_iso8601_utc_nanos("2026-04-01T00:00:01.000Z")
        );
        assert!(!iso_timestamp_is_strictly_newer(
            "2026-04-01T00:00:01.000Z",
            "2026-04-01T02:00:01+02:00"
        ));
        assert!(iso_timestamp_is_strictly_newer(
            "2026-04-01T00:00:01.001Z",
            "2026-04-01T00:00:01Z"
        ));
        assert!(iso_timestamp_is_strictly_newer("not-iso-b", "not-iso-a"));
    }
}
