//! Step-driven paired root-membership sweep (`idsOnly: true` with full-listing
//! fallback) and local effective-access reconciliation helpers for
//! [`super::sync_runtime::WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_core::canonical::StringSet;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::{
    ContainerLanePageStep, MAX_LANE_CRAWL_PAGES, MembershipLanePageAction, ParentLaneBatchEntry,
    ParentLaneCrawlOutcome, RootMembershipStepCtx, RootMembershipSweep,
    apply_reconcile_outcome_to_crawl, merge_parent_lane_crawl_outcome,
    step_root_membership_lane_page,
};

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync::sync_runtime::WasmSyncRuntime;

/// Ownership kind for a lane inside a batched parent-lane page request.
#[derive(Debug)]
pub(crate) enum ParentLaneSlotKind {
    Admitted {
        admitted_key: String,
        admitted_token: u64,
        root_crawl_id: Option<u64>,
    },
    Membership,
}

/// One lane (either scheduler-admitted or a paired root-membership sweep)
/// inside a batched parent-lane page request.
#[derive(Debug)]
pub(crate) struct ParentLaneAdmittedEntry {
    pub(crate) kind: ParentLaneSlotKind,
    pub(crate) started_refresh_epoch: u64,
    pub(crate) entry: ParentLaneBatchEntry,
}

impl ParentLaneAdmittedEntry {
    pub(crate) const fn is_membership(&self) -> bool {
        matches!(self.kind, ParentLaneSlotKind::Membership)
    }
}

/// In-flight state for a step-driven batched multi-page container parent-lane crawl.
#[derive(Debug)]
pub(crate) struct ParentLanePageState {
    pub(crate) request_id: u64,
    pub(crate) lanes: Vec<ParentLaneAdmittedEntry>,
    pub(crate) root_membership: Option<WasmRootMembershipState>,
}

/// Whether the root crawl runs a cold full sweep or a warm paired `idsOnly`
/// membership sweep.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RootSweepPairing {
    ColdFull,
    WarmPairedIds,
}

/// Lifecycle of the primary `"root"` delta lane while a paired membership
/// sweep or fallback may still be paging.
#[derive(Debug)]
pub(crate) enum RootDeltaLaneState {
    Running,
    Drained(Box<ParentLaneAdmittedEntry>),
}

/// Closed lifecycle for the paired root-membership sweep in WASM: an error is
/// only representable in the `Failed` variant (never alongside an active sweep).
#[derive(Debug)]
pub(crate) enum WasmSweepLifecycle {
    Active(RootMembershipSweep),
    Failed(Option<SyncError>),
}

impl WasmSweepLifecycle {
    fn active_mut(&mut self) -> Option<&mut RootMembershipSweep> {
        match self {
            Self::Active(sweep) => Some(sweep),
            Self::Failed(_) => None,
        }
    }

    fn fail(&mut self, err: Option<SyncError>) {
        if matches!(self, Self::Active(_)) {
            *self = Self::Failed(err);
        }
    }
}

/// Paired unwatermarked root-membership sweep state carried across multi-page
/// batched parent-lane HTTP steps in [`WasmSyncRuntime`].
#[derive(Debug)]
pub(crate) struct WasmRootMembershipState {
    pub(crate) sweep: WasmSweepLifecycle,
    pub(crate) pairing: RootSweepPairing,
    pub(crate) revalidation_revision: String,
    pub(crate) delta_state: RootDeltaLaneState,
    pub(crate) accumulated_outcome: ParentLaneCrawlOutcome,
}

pub(crate) struct ParentBatchRoundResult {
    pub(crate) next_lanes: Vec<ParentLaneAdmittedEntry>,
    pub(crate) completed_children: Vec<ParentLaneAdmittedEntry>,
    pub(crate) completed_root: Vec<ParentLaneAdmittedEntry>,
    pub(crate) root_membership: Option<WasmRootMembershipState>,
    pub(crate) root_just_drained: bool,
    pub(crate) any_partial_progress: bool,
    pub(crate) any_partial_doc_updates: bool,
}

#[derive(Default)]
struct RoundDeltaObservations {
    tombstoned: Vec<String>,
    items: Vec<tearleads_engine::sync::containers::ContainerParentIdItemWire>,
    root_lane_failed: bool,
    root_just_drained: bool,
}

impl WasmSyncRuntime {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn advance_parent_lane_batch_round<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut page: ParentLanePageState,
        entries: Vec<ParentLaneBatchEntry>,
        steps: Vec<Result<ContainerLanePageStep, SyncError>>,
        now_ms: u64,
        now_iso: &str,
        effects: &mut Vec<HostEffect>,
    ) -> ParentBatchRoundResult {
        let paused_org_ids = self.engine.paused_organization_ids();
        let mut next_lanes = Vec::new();
        let mut completed_children = Vec::new();
        let mut completed_root = Vec::new();
        let mut any_partial_progress = false;
        let mut any_partial_doc_updates = false;
        let mut delta = RoundDeltaObservations::default();

        for (mut lane, (entry, step_res)) in
            page.lanes.drain(..).zip(entries.into_iter().zip(steps))
        {
            lane.entry = entry;
            if lane.is_membership() {
                let mut storage = HostStoragePort::new(host);
                self.advance_synthetic_membership_lane(
                    &mut storage,
                    lane,
                    step_res,
                    &paused_org_ids,
                    page.root_membership.as_mut(),
                    &mut next_lanes,
                    &mut any_partial_progress,
                    &mut any_partial_doc_updates,
                );
                continue;
            }
            self.advance_admitted_parent_lane(
                host,
                lane,
                step_res,
                now_ms,
                page.root_membership.as_mut(),
                &mut next_lanes,
                &mut completed_children,
                &mut completed_root,
                &mut any_partial_progress,
                &mut any_partial_doc_updates,
                &mut delta,
                effects,
            );
        }

        if delta.root_lane_failed {
            next_lanes.retain(|lane| !lane.is_membership());
        } else if let Some(rm) = page.root_membership.as_mut()
            && rm.pairing == RootSweepPairing::WarmPairedIds
            && let Some(sweep) = rm.sweep.active_mut()
        {
            sweep.remove_observed_roots(&delta.tombstoned);
            sweep.merge_delta_root_items(&delta.items);
            for next in &mut next_lanes {
                if !next.is_membership() && next.entry.parent_id.is_none() {
                    next.entry
                        .preserved_root_ids
                        .extend(sweep.preserved_live_root_ids().map(str::to_owned));
                }
            }
        }

        let still_running_root_or_sweep = next_lanes
            .iter()
            .any(|lane| lane.is_membership() || lane.entry.parent_id.is_none());
        if !still_running_root_or_sweep
            && let Some(rm) = page.root_membership.take()
            && let Some(root_lane) = self.finalize_completed_root_sweep(
                host,
                rm,
                &paused_org_ids,
                now_ms,
                now_iso,
                effects,
            )
        {
            completed_root.push(root_lane);
        }

        ParentBatchRoundResult {
            next_lanes,
            completed_children,
            completed_root,
            root_membership: page.root_membership,
            root_just_drained: delta.root_just_drained,
            any_partial_progress,
            any_partial_doc_updates,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn advance_admitted_parent_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut lane: ParentLaneAdmittedEntry,
        step_res: Result<ContainerLanePageStep, SyncError>,
        now_ms: u64,
        root_membership: Option<&mut WasmRootMembershipState>,
        next_lanes: &mut Vec<ParentLaneAdmittedEntry>,
        completed_children: &mut Vec<ParentLaneAdmittedEntry>,
        completed_root: &mut Vec<ParentLaneAdmittedEntry>,
        any_partial_progress: &mut bool,
        any_partial_doc_updates: &mut bool,
        delta: &mut RoundDeltaObservations,
        effects: &mut Vec<HostEffect>,
    ) {
        let is_delta_root = lane.entry.parent_id.is_none();
        let page_items = std::mem::take(&mut lane.entry.last_page_root_items);
        let page_tombstoned = std::mem::take(&mut lane.entry.last_page_tombstoned_ids);
        match step_res {
            Ok(step)
                if step.has_more && lane.entry.outcome.pages_fetched < MAX_LANE_CRAWL_PAGES =>
            {
                *any_partial_progress = true;
                *any_partial_doc_updates |= lane.entry.outcome.access_changed
                    || lane.entry.outcome.updated_document_count > 0;
                if is_delta_root && let Some(rm) = root_membership {
                    if rm.pairing == RootSweepPairing::WarmPairedIds {
                        delta.tombstoned.extend(page_tombstoned);
                        delta.items.extend(page_items);
                    } else if let Some(sweep) = rm.sweep.active_mut() {
                        sweep.record_full_page_items(&page_items);
                    }
                }
                lane.entry.watermark = step.next_watermark;
                next_lanes.push(lane);
            }
            Ok(step) if step.has_more => {
                let err = SyncError::Protocol(format!(
                    "parent lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
                ));
                self.abort_admitted_parent_lane(
                    host,
                    &lane,
                    is_delta_root,
                    now_ms,
                    &err,
                    root_membership,
                    delta,
                    effects,
                );
            }
            Ok(step) => {
                if !is_delta_root {
                    completed_children.push(lane);
                } else if lane.entry.outcome.lane_failure.is_some() || !step.applied {
                    delta.root_lane_failed = true;
                    if let Some(rm) = root_membership {
                        rm.sweep.fail(None);
                    }
                    completed_root.push(lane);
                } else if let Some(rm) = root_membership {
                    if rm.pairing == RootSweepPairing::WarmPairedIds {
                        delta.tombstoned.extend(page_tombstoned);
                        delta.items.extend(page_items);
                    } else if let Some(sweep) = rm.sweep.active_mut() {
                        sweep.record_full_page_items(&page_items);
                        sweep.mark_complete();
                    }
                    rm.delta_state = RootDeltaLaneState::Drained(Box::new(lane));
                    delta.root_just_drained = true;
                } else {
                    completed_root.push(lane);
                }
            }
            Err(err) => {
                self.abort_admitted_parent_lane(
                    host,
                    &lane,
                    is_delta_root,
                    now_ms,
                    &err,
                    root_membership,
                    delta,
                    effects,
                );
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn abort_admitted_parent_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        lane: &ParentLaneAdmittedEntry,
        is_delta_root: bool,
        now_ms: u64,
        err: &SyncError,
        root_membership: Option<&mut WasmRootMembershipState>,
        delta: &mut RoundDeltaObservations,
        effects: &mut Vec<HostEffect>,
    ) {
        if is_delta_root {
            delta.root_lane_failed = true;
            if let Some(rm) = root_membership {
                rm.sweep.fail(None);
            }
        }
        let empty_parents = StringSet::new();
        let _ = self.flush_committed_parent_lane_outcome(
            host,
            &lane.entry.outcome,
            &empty_parents,
            effects,
        );
        self.fail_single_parent_lane(lane, now_ms, err);
        if Self::outcome_committed_pages(&lane.entry.outcome) {
            self.enqueue_owed_document_lanes(host);
        }
    }

    fn finalize_completed_root_sweep<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        rm: WasmRootMembershipState,
        paused_org_ids: &StringSet,
        now_ms: u64,
        now_iso: &str,
        effects: &mut Vec<HostEffect>,
    ) -> Option<ParentLaneAdmittedEntry> {
        let RootDeltaLaneState::Drained(mut root_lane) = rm.delta_state else {
            let mut storage = HostStoragePort::new(host);
            let _ = self.engine.record_fenced_root_fallback_results(
                &mut storage,
                &rm.accumulated_outcome.hydrated_container_ids,
                &rm.accumulated_outcome.fenced_container_ids,
            );
            if rm.accumulated_outcome.access_changed {
                let citations = self.engine.held_citations_mut();
                citations.bundles.clear();
                citations.kek_levels.clear();
            }
            let empty_parents = StringSet::new();
            let _ = self.flush_committed_parent_lane_outcome(
                host,
                &rm.accumulated_outcome,
                &empty_parents,
                effects,
            );
            if Self::outcome_committed_pages(&rm.accumulated_outcome) {
                self.enqueue_owed_document_lanes(host);
            }
            return None;
        };
        merge_parent_lane_crawl_outcome(&mut root_lane.entry.outcome, rm.accumulated_outcome);
        let mut storage = HostStoragePort::new(host);
        let sweep_err = match rm.sweep {
            WasmSweepLifecycle::Active(sweep) if sweep.is_completed() => {
                match sweep.finish_and_reconcile(
                    &mut storage,
                    paused_org_ids,
                    &rm.revalidation_revision,
                    now_iso,
                ) {
                    Ok(Some(reconciled)) => {
                        apply_reconcile_outcome_to_crawl(&mut root_lane.entry.outcome, reconciled);
                        None
                    }
                    Ok(None) => None,
                    Err(err) => Some(SyncError::Repo(err)),
                }
            }
            WasmSweepLifecycle::Active(_) => None,
            WasmSweepLifecycle::Failed(err) => err,
        };
        let _ = self.engine.record_fenced_root_fallback_results(
            &mut storage,
            &root_lane.entry.outcome.hydrated_container_ids,
            &root_lane.entry.outcome.fenced_container_ids,
        );
        if root_lane.entry.outcome.access_changed {
            let citations = self.engine.held_citations_mut();
            citations.bundles.clear();
            citations.kek_levels.clear();
            if let Some(exec) = self.executor.as_mut() {
                exec.clear_prefetched_doc_caches();
            }
        }
        if let Some(err) = sweep_err {
            let empty_parents = StringSet::new();
            let _ = self.flush_committed_parent_lane_outcome(
                host,
                &root_lane.entry.outcome,
                &empty_parents,
                effects,
            );
            self.fail_single_parent_lane(&root_lane, now_ms, &err);
            if Self::outcome_committed_pages(&root_lane.entry.outcome) {
                self.enqueue_owed_document_lanes(host);
            }
            return None;
        }
        Some(*root_lane)
    }

    #[allow(clippy::too_many_arguments)]
    fn advance_synthetic_membership_lane<H: EngineHostCallbacks>(
        &self,
        storage: &mut HostStoragePort<'_, H>,
        mut lane: ParentLaneAdmittedEntry,
        step_res: Result<ContainerLanePageStep, SyncError>,
        paused_org_ids: &StringSet,
        root_membership: Option<&mut WasmRootMembershipState>,
        next_lanes: &mut Vec<ParentLaneAdmittedEntry>,
        any_partial_progress: &mut bool,
        any_partial_doc_updates: &mut bool,
    ) {
        let Some(rm) = root_membership else {
            return;
        };
        let Some(sweep) = rm.sweep.active_mut() else {
            let entry_outcome = std::mem::take(&mut lane.entry.outcome);
            *any_partial_doc_updates |=
                entry_outcome.access_changed || entry_outcome.updated_document_count > 0;
            merge_parent_lane_crawl_outcome(&mut rm.accumulated_outcome, entry_outcome);
            return;
        };
        let prev_access_changed = rm.accumulated_outcome.access_changed;
        let prev_doc_count = rm.accumulated_outcome.updated_document_count;
        let step_ctx = RootMembershipStepCtx {
            paused_org_ids,
            attempted_fenced_generations: self.engine.attempted_fenced_root_fallbacks(),
            revalidation_revision: &rm.revalidation_revision,
        };
        let action = step_root_membership_lane_page(
            storage,
            lane.entry,
            step_res,
            &step_ctx,
            &mut rm.accumulated_outcome,
            sweep,
        );
        *any_partial_doc_updates |= (rm.accumulated_outcome.access_changed && !prev_access_changed)
            || rm.accumulated_outcome.updated_document_count > prev_doc_count;
        match action {
            MembershipLanePageAction::Continue(next_entry) => {
                *any_partial_progress = true;
                next_lanes.push(ParentLaneAdmittedEntry {
                    kind: ParentLaneSlotKind::Membership,
                    started_refresh_epoch: lane.started_refresh_epoch,
                    entry: *next_entry,
                });
            }
            MembershipLanePageAction::Completed => {}
            MembershipLanePageAction::Failed(err) => rm.sweep.fail(err),
        }
    }
}
