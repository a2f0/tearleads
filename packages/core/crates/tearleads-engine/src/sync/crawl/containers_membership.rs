//! Pure state machine for unwatermarked root-lane membership sweeps
//! (`idsOnly: true` with full-listing fallback) and local container/document
//! effective-access reconciliation.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::container_access::{
    RootAccessReconcileOutcome, normalize_effective_access_level,
    reconcile_root_membership_and_effective_access,
};
use tearleads_client::repos::container_reconcile::{
    ContainerMetadataRevalidation, request_container_metadata_revalidation,
};
use tearleads_client::repos::containers::{
    TombstoneReason, get_container, get_container_tombstone, get_unsynced_container_move_source,
    has_unsynced_container_structural_intent,
};
use tearleads_client::repos::listed_places::{
    compare_listed_access, find_listed_place, find_signed_access, is_listed_access_known,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::crawl::containers::container_roles::is_listed_role_known;
use crate::sync::crawl::containers_types::ContainerParentIdItemWire;
use crate::sync::crawl::refused_moves;

/// Result of reconciling a completed root-membership sweep, including whether
/// any parked refused folder move was woken by restored effective access.
#[derive(Debug, Default)]
pub struct RootSweepReconcileOutcome {
    /// Underlying root-membership and effective-access reconciliation summary.
    pub access: RootAccessReconcileOutcome,
    /// `true` when restored effective access woke at least one refused folder move.
    pub woken_folder_moves: bool,
    /// Verified containers dropped from root membership whose signed heads must
    /// be re-read (`(container_id, metadata_document_id)`).
    pub metadata_sync_container_ids: Vec<(String, String)>,
}

/// Closed execution mode for one container parent lane in `step_container_parent_lanes_batch`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ParentLaneMode {
    /// Standard watermarked or cold-start full-summary crawl (`idsOnly: false`, persists watermark).
    #[default]
    Delta,
    /// Unwatermarked compact root-membership sweep (`idsOnly: true`, never touches watermark).
    MembershipIds,
    /// Unwatermarked full-summary root-membership fallback (`idsOnly: false`, never touches
    /// watermark or replays historical tombstones).
    MembershipFull,
}

impl ParentLaneMode {
    /// Whether this mode requests compact `idsPage` responses (`idsOnly: true`).
    #[must_use]
    pub const fn is_ids_only(self) -> bool {
        matches!(self, Self::MembershipIds)
    }

    /// Whether this mode skips persisting parent watermarks and replaying historical tombstones.
    #[must_use]
    pub const fn skips_watermark_write(self) -> bool {
        matches!(self, Self::MembershipIds | Self::MembershipFull)
    }
}

/// Stable wire `laneId` for the compact unwatermarked `idsOnly` root-membership lane.
pub const ROOT_MEMBERSHIP_LANE_ID: &str = "root:membership";
/// Stable wire `laneId` for the unwatermarked full-summary root-membership fallback lane.
pub const ROOT_MEMBERSHIP_FULL_LANE_ID: &str = "root:membership-full";

/// Returns `true` when an `idsOnly` root-membership item requires falling back
/// to one unwatermarked full root-lane listing (`idsOnly: false`,
/// `ParentLaneMode::MembershipFull`) to hydrate or structurally refresh it.
///
/// Pure `effective_access_level` changes on already-held synced containers do
/// **not** require a full fallback because
/// [`reconcile_root_membership_and_effective_access`] derives and persists
/// container and document access levels locally from the verified `idsOnly`
/// sweep. Local optimistic moves (`container.create` / `container.move`
/// intents) also suppress false structural mismatches until settled.
///
/// # Errors
/// Returns [`RepoError`] on SQLite query failure.
pub fn needs_full_root_fallback_for_ids_item<S: StoragePort + ?Sized>(
    storage: &mut S,
    item: &ContainerParentIdItemWire,
    paused_org_ids: &StringSet,
    attempted_fenced_generations: &StringMap<i64>,
) -> Result<bool, RepoError> {
    if paused_org_ids.contains(&item.organization_id) {
        return Ok(false);
    }
    if let Some(held) = get_container(storage, &item.id)? {
        // A folder that was listed outside its signed place stays there until its head is read.
        // The same listing asks for nothing more, and any other one takes that back.
        let parent_mismatch = if let Some(listed) = find_listed_place(storage, &item.id)? {
            listed != item.parent_id
        } else if let Some(move_source) = get_unsynced_container_move_source(storage, &item.id)? {
            move_source != item.parent_id
        } else {
            held.parent_id != item.parent_id
                && !has_unsynced_container_structural_intent(storage, &item.id)?
        };
        return Ok(held.server_created_at.is_none()
            || held.metadata_document_id.is_none()
            || held.organization_id != item.organization_id
            || parent_mismatch
            || !is_listed_role_known(storage, &held, item.system_slot.as_deref())?
            || !is_listed_access_known(storage, &held.id, &item.effective_access_level)?);
    }
    let suppress_fallback = get_container_tombstone(storage, &item.id)?.is_some_and(|t| {
        !t.cleared
            && (t.reason == TombstoneReason::Deleted
                || (t.reason == TombstoneReason::AccessRevoked
                    && attempted_fenced_generations.get(&item.id) == Some(&t.generation)))
    });
    Ok(!suppress_fallback)
}

/// Validates that no root `idsPage` item cites itself as `parentId`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] on a self-parenting item.
pub(in crate::sync) fn validate_root_ids_page_items(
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

/// Closed lifecycle phase for one unwatermarked root-lane membership sweep.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RootMembershipSweepPhase {
    /// Collecting pages from the initial `idsOnly` or cold-start full sweep.
    #[default]
    Collecting,
    /// An `idsOnly` item requires transferring ownership to a full fallback pass.
    FallbackNeeded,
    /// Collecting pages from the unwatermarked full-summary fallback pass.
    FallbackRunning,
    /// Sweep drained cleanly and is eligible to reconcile local access levels.
    Completed,
    /// Sweep aborted due to lane or HTTP failure; reconciliation is forbidden.
    Failed,
}

/// Typed transition events for [`RootMembershipSweepPhase`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootMembershipSweepEvent {
    /// An `idsOnly` page cited a container requiring full-summary fallback.
    RequireFallback,
    /// Caller started the full-summary fallback lane.
    StartFallback,
    /// Active sweep lane drained cleanly (`hasMore == false`).
    Complete,
    /// Any lane in the sweep failed.
    Fail,
}

/// Pure transition function for [`RootMembershipSweepPhase`].
#[must_use]
pub const fn transition_root_membership_sweep(
    phase: RootMembershipSweepPhase,
    event: RootMembershipSweepEvent,
) -> RootMembershipSweepPhase {
    match (phase, event) {
        (_, RootMembershipSweepEvent::Fail) => RootMembershipSweepPhase::Failed,
        (RootMembershipSweepPhase::Collecting, RootMembershipSweepEvent::RequireFallback) => {
            RootMembershipSweepPhase::FallbackNeeded
        }
        (
            RootMembershipSweepPhase::Collecting | RootMembershipSweepPhase::FallbackNeeded,
            RootMembershipSweepEvent::StartFallback,
        ) => RootMembershipSweepPhase::FallbackRunning,
        (
            RootMembershipSweepPhase::Collecting | RootMembershipSweepPhase::FallbackRunning,
            RootMembershipSweepEvent::Complete,
        ) => RootMembershipSweepPhase::Completed,
        (state, _) => state,
    }
}

/// Explicit state machine tracking one unwatermarked root-lane membership sweep
/// across paginated `idsPage` or full root-lane pages.
#[derive(Debug, Clone, Default)]
pub struct RootMembershipSweep {
    observed_access_by_id: StringMap<String>,
    /// Live root IDs observed across `idsOnly`, fallback, and paired delta
    /// pages; intentionally retained across `start_fallback()` so later delta
    /// pages never quarantine a directly granted child observed before fallback.
    preserved_live_ids: StringSet,
    phase: RootMembershipSweepPhase,
    pages_fetched: usize,
}

impl RootMembershipSweep {
    /// Creates a new uncompleted root-membership sweep accumulator.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Current closed sweep phase.
    #[must_use]
    pub const fn phase(&self) -> RootMembershipSweepPhase {
        self.phase
    }

    /// Returns `true` when an `idsOnly` page requested a full-listing fallback
    /// that has not started yet.
    #[must_use]
    pub const fn is_fallback_needed(&self) -> bool {
        matches!(self.phase, RootMembershipSweepPhase::FallbackNeeded)
    }

    /// Returns `true` when the active sweep drained cleanly without failure.
    #[must_use]
    pub const fn is_completed(&self) -> bool {
        matches!(self.phase, RootMembershipSweepPhase::Completed)
    }

    /// Iterates live root IDs observed so far (surviving `start_fallback()`).
    pub fn preserved_live_root_ids(&self) -> impl Iterator<Item = &str> {
        self.preserved_live_ids.iter().map(String::as_str)
    }

    fn record_live_root(&mut self, id: &str, raw_level: &str) {
        let level = normalize_effective_access_level(raw_level);
        let _ = self
            .observed_access_by_id
            .insert(id.to_owned(), level.to_owned());
        let _ = self.preserved_live_ids.insert(id.to_owned());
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
        paused_org_ids: &StringSet,
        attempted_fenced_generations: &StringMap<i64>,
    ) -> Result<bool, SyncError> {
        validate_root_ids_page_items(items)?;
        for item in items {
            self.record_live_root(&item.id, &item.effective_access_level);
            if matches!(self.phase, RootMembershipSweepPhase::Collecting)
                && needs_full_root_fallback_for_ids_item(
                    storage,
                    item,
                    paused_org_ids,
                    attempted_fenced_generations,
                )?
            {
                self.phase = transition_root_membership_sweep(
                    self.phase,
                    RootMembershipSweepEvent::RequireFallback,
                );
            }
        }
        Ok(self.is_fallback_needed())
    }

    /// Records compact root items extracted from a full unwatermarked root page.
    pub fn record_full_page_items(&mut self, items: &[ContainerParentIdItemWire]) {
        for item in items {
            self.record_live_root(&item.id, &item.effective_access_level);
        }
    }

    /// Merges live root observations from the paired watermarked `"root"` delta
    /// lane so grants delivered on later delta pages are not overwritten by an
    /// earlier `idsOnly` sweep snapshot.
    pub fn merge_delta_root_items(&mut self, items: &[ContainerParentIdItemWire]) {
        self.record_full_page_items(items);
    }

    /// Removes root IDs tombstoned by the paired watermarked `"root"` delta lane
    /// after an earlier sweep page observed them.
    pub fn remove_observed_roots(&mut self, container_ids: &[String]) {
        for cid in container_ids {
            let _ = self.observed_access_by_id.remove(cid);
            let _ = self.preserved_live_ids.remove(cid);
        }
    }

    /// Records one applied page in the current sweep phase and returns the new
    /// page count (reset when transitioning into fallback).
    pub const fn record_page_fetched(&mut self) -> usize {
        self.pages_fetched = self.pages_fetched.saturating_add(1);
        self.pages_fetched
    }

    /// Transfers sweep ownership to the unwatermarked full-summary fallback,
    /// clearing partial `idsOnly` observations and resetting the phase page count.
    pub fn start_fallback(&mut self) {
        let next =
            transition_root_membership_sweep(self.phase, RootMembershipSweepEvent::StartFallback);
        if matches!(next, RootMembershipSweepPhase::FallbackRunning) {
            self.observed_access_by_id.clear();
            self.pages_fetched = 0;
        }
        self.phase = next;
    }

    /// Marks the active sweep failed so reconciliation will not run from partial data.
    pub const fn mark_failed(&mut self) {
        self.phase = transition_root_membership_sweep(self.phase, RootMembershipSweepEvent::Fail);
    }

    /// Marks the active sweep complete only from an active collecting or
    /// fallback-running phase (never from `FallbackNeeded` or `Failed`).
    pub const fn mark_complete(&mut self) {
        self.phase =
            transition_root_membership_sweep(self.phase, RootMembershipSweepEvent::Complete);
    }

    /// Reconciles local SQLite container/document effective access levels and
    /// `root_lane_member` flags when the sweep completed cleanly without failure.
    ///
    /// # Errors
    /// Returns [`RepoError`] on SQLite persistence failure.
    pub fn finish_and_reconcile<S: StoragePort + ?Sized>(
        self,
        storage: &mut S,
        paused_org_ids: &StringSet,
        revalidation_revision: &str,
        now_iso: &str,
    ) -> Result<Option<RootSweepReconcileOutcome>, RepoError> {
        if !self.is_completed() {
            return Ok(None);
        }
        run_in_savepoint(storage, "reconcile_root_membership_and_wakes", |tx| {
            let waiting = refused_moves::list_moves_without_access(tx, paused_org_ids)?;
            let access = reconcile_root_membership_and_effective_access(
                tx,
                &self.observed_access_by_id,
                paused_org_ids,
                revalidation_revision,
                now_iso,
            )?;
            let metadata_sync_container_ids = self.owe_withdrawn_verified_access_reads(
                tx,
                &access.root_member_changed_ids,
                paused_org_ids,
                now_iso,
            )?;
            let woken_folder_moves =
                refused_moves::wake_for_restored_access(tx, &waiting, paused_org_ids, now_iso)?;
            Ok(Some(RootSweepReconcileOutcome {
                access,
                woken_folder_moves,
                metadata_sync_container_ids,
            }))
        })
    }

    fn owe_withdrawn_verified_access_reads<S: StoragePort + ?Sized>(
        &self,
        tx: &mut S,
        root_member_changed_ids: &[String],
        paused_org_ids: &StringSet,
        now_iso: &str,
    ) -> Result<Vec<(String, String)>, RepoError> {
        let mut owed = Vec::new();
        for cid in root_member_changed_ids {
            if self.observed_access_by_id.contains_key(cid.as_str())
                || find_signed_access(tx, cid)?.is_none()
            {
                continue;
            }
            let Some(ctr) = get_container(tx, cid)? else {
                continue;
            };
            if ctr.server_created_at.is_none() || paused_org_ids.contains(&ctr.organization_id) {
                continue;
            }
            let Some(meta_id) = ctr.metadata_document_id.filter(|id| !id.is_empty()) else {
                continue;
            };
            let parent_id = if let Some(listed) = find_listed_place(tx, cid)? {
                listed
            } else if let Some(move_source) = get_unsynced_container_move_source(tx, cid)? {
                move_source
            } else {
                ctr.parent_id
            };
            let implied_level = match parent_id.as_deref() {
                Some(pid) => match get_container(tx, pid)? {
                    Some(parent)
                        if parent.server_created_at.is_some()
                            && parent.organization_id == ctr.organization_id
                            && !paused_org_ids.contains(&parent.organization_id) =>
                    {
                        normalize_effective_access_level(&parent.effective_access_level)
                    }
                    _ => "read",
                },
                None => "read",
            };
            let _ = compare_listed_access(tx, cid, implied_level)?;
            request_container_metadata_revalidation(
                tx,
                &ContainerMetadataRevalidation {
                    document_id: meta_id.clone(),
                    advertised_update_count: 0,
                    revision: format!("access-withdraw:{now_iso}"),
                    requested_at: now_iso.to_owned(),
                },
            )?;
            owed.push((cid.clone(), meta_id));
        }
        Ok(owed)
    }
}
