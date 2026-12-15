//! Step-driven paired root-membership sweep (`idsOnly: true` with full-listing
//! fallback) and local effective-access reconciliation helpers for
//! [`super::sync_runtime::WasmSyncRuntime`].

use std::collections::BTreeSet;

use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::{
    ContainerLanePageStep, MAX_LANE_CRAWL_PAGES, ParentLaneBatchEntry, ParentLaneCrawlOutcome,
    ParentLaneMode, ROOT_MEMBERSHIP_FULL_LANE_ID, RootMembershipSweep,
    apply_reconcile_outcome_to_crawl, merge_parent_lane_crawl_outcome,
};

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync_effects::{ParentLaneAdmittedEntry, ParentLanePageState};
use crate::sync_runtime::WasmSyncRuntime;

/// Paired unwatermarked root-membership sweep state carried across multi-page
/// batched parent-lane HTTP steps in [`WasmSyncRuntime`].
#[derive(Debug)]
pub(crate) struct WasmRootMembershipState {
    pub(crate) sweep: RootMembershipSweep,
    pub(crate) paired_ids_only: bool,
    pub(crate) revalidation_revision: String,
    pub(crate) deferred_root_lane: Option<ParentLaneAdmittedEntry>,
    pub(crate) accumulated_outcome: ParentLaneCrawlOutcome,
}

pub(crate) struct ParentBatchRoundResult {
    pub(crate) next_lanes: Vec<ParentLaneAdmittedEntry>,
    pub(crate) completed_children: Vec<ParentLaneAdmittedEntry>,
    pub(crate) completed_root: Vec<ParentLaneAdmittedEntry>,
    pub(crate) root_membership: Option<WasmRootMembershipState>,
    pub(crate) any_partial_progress: bool,
    pub(crate) any_partial_doc_updates: bool,
}

#[derive(Default)]
struct RoundDeltaObservations {
    tombstoned: Vec<String>,
    items: Vec<tearleads_engine::sync::containers::ContainerParentIdItemWire>,
    root_lane_failed: bool,
}

impl WasmSyncRuntime {
    pub(crate) fn fail_parent_page_state<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        page: &ParentLanePageState,
        now_ms: u64,
        err: &SyncError,
    ) {
        self.fail_parent_lanes_with_root(
            host,
            &page.lanes,
            page.root_membership.as_ref(),
            now_ms,
            err,
        );
    }

    pub(crate) fn fail_parent_lanes_with_root<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        lanes: &[ParentLaneAdmittedEntry],
        root_membership: Option<&WasmRootMembershipState>,
        now_ms: u64,
        err: &SyncError,
    ) {
        self.fail_parent_lanes(lanes, now_ms, err);
        if let Some(root_lane) = root_membership.and_then(|rm| rm.deferred_root_lane.as_ref()) {
            self.fail_single_parent_lane(root_lane, now_ms, err);
        }
        self.enqueue_owed_document_lanes(host);
    }

    pub(crate) fn enqueue_owed_document_lanes<H: EngineHostCallbacks>(&mut self, host: &H) {
        let mut storage = HostStoragePort::new(host);
        if let Ok(owed) = list_owed_document_lane_containers(&mut storage) {
            for cid in owed {
                self.engine.request_document_lane_crawl(cid);
            }
        }
    }

    pub(crate) fn advance_parent_lane_batch_round<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut page: ParentLanePageState,
        entries: Vec<ParentLaneBatchEntry>,
        steps: Vec<Result<ContainerLanePageStep, SyncError>>,
        now_ms: u64,
        now_iso: &str,
    ) -> ParentBatchRoundResult {
        let paused_org_ids = self.engine.paused_organization_ids();
        let mut storage = HostStoragePort::new(host);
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
            if lane.synthetic_membership {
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
            );
        }

        if delta.root_lane_failed {
            next_lanes.retain(|lane| !lane.synthetic_membership);
        } else if let Some(rm) = page.root_membership.as_mut()
            && rm.paired_ids_only
        {
            rm.sweep.remove_observed_roots(&delta.tombstoned);
            rm.sweep.merge_delta_root_items(&delta.items);
        }

        let still_running_root_or_sweep = next_lanes
            .iter()
            .any(|lane| lane.synthetic_membership || lane.entry.parent_id.is_none());
        if !still_running_root_or_sweep
            && let Some(rm) = page.root_membership.take()
            && let Some(root_lane) =
                self.finalize_completed_root_sweep(&mut storage, rm, &paused_org_ids, now_iso)
        {
            completed_root.push(root_lane);
        }

        ParentBatchRoundResult {
            next_lanes,
            completed_children,
            completed_root,
            root_membership: page.root_membership,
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
    ) {
        let is_delta_root = lane.entry.parent_id.is_none();
        let page_items = std::mem::take(&mut lane.entry.last_page_root_items);
        let page_tombstoned = lane.entry.outcome.tombstoned_container_ids.clone();
        match step_res {
            Ok(step)
                if step.has_more && lane.entry.outcome.pages_fetched < MAX_LANE_CRAWL_PAGES =>
            {
                *any_partial_progress = true;
                *any_partial_doc_updates |= lane.entry.outcome.access_changed
                    || lane.entry.outcome.updated_document_count > 0;
                if is_delta_root && let Some(rm) = root_membership {
                    if rm.paired_ids_only {
                        delta.tombstoned.extend(page_tombstoned);
                        delta.items.extend(page_items);
                    } else {
                        rm.sweep.record_full_page_items(&page_items);
                    }
                }
                lane.entry.watermark = step.next_watermark;
                next_lanes.push(lane);
            }
            Ok(step) if step.has_more => {
                let err = SyncError::Protocol(format!(
                    "parent lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
                ));
                if is_delta_root {
                    delta.root_lane_failed = true;
                    if let Some(rm) = root_membership {
                        rm.sweep.mark_failed();
                    }
                }
                self.fail_single_parent_lane(&lane, now_ms, &err);
                self.enqueue_owed_document_lanes(host);
            }
            Ok(step) => {
                if !is_delta_root {
                    completed_children.push(lane);
                } else if lane.entry.outcome.lane_failure.is_some() || !step.applied {
                    delta.root_lane_failed = true;
                    if let Some(rm) = root_membership {
                        rm.sweep.mark_failed();
                    }
                    completed_root.push(lane);
                } else if let Some(rm) = root_membership {
                    if rm.paired_ids_only {
                        delta.tombstoned.extend(page_tombstoned);
                        delta.items.extend(page_items);
                    } else {
                        rm.sweep.record_full_page_items(&page_items);
                        rm.sweep.mark_complete();
                    }
                    rm.deferred_root_lane = Some(lane);
                } else {
                    completed_root.push(lane);
                }
            }
            Err(err) => {
                if is_delta_root {
                    delta.root_lane_failed = true;
                    if let Some(rm) = root_membership {
                        rm.sweep.mark_failed();
                    }
                }
                self.fail_single_parent_lane(&lane, now_ms, &err);
                self.enqueue_owed_document_lanes(host);
            }
        }
    }

    fn finalize_completed_root_sweep<H: EngineHostCallbacks>(
        &mut self,
        storage: &mut HostStoragePort<'_, H>,
        mut rm: WasmRootMembershipState,
        paused_org_ids: &BTreeSet<String>,
        now_iso: &str,
    ) -> Option<ParentLaneAdmittedEntry> {
        let mut root_lane = rm.deferred_root_lane.take()?;
        merge_parent_lane_crawl_outcome(&mut root_lane.entry.outcome, rm.accumulated_outcome);
        if rm.sweep.is_completed()
            && let Ok(Some(reconciled)) = rm.sweep.finish_and_reconcile(
                storage,
                paused_org_ids,
                &rm.revalidation_revision,
                now_iso,
            )
        {
            apply_reconcile_outcome_to_crawl(&mut root_lane.entry.outcome, reconciled);
        }
        let _ = self.engine.record_fenced_root_fallback_results(
            storage,
            &root_lane.entry.outcome.hydrated_container_ids,
            &root_lane.entry.outcome.fenced_container_ids,
        );
        if root_lane.entry.outcome.access_changed {
            let citations = self.engine.held_citations_mut();
            citations.bundles.clear();
            citations.kek_levels.clear();
        }
        Some(root_lane)
    }

    #[allow(clippy::too_many_arguments)]
    fn advance_synthetic_membership_lane<H: EngineHostCallbacks>(
        &self,
        storage: &mut HostStoragePort<'_, H>,
        mut lane: ParentLaneAdmittedEntry,
        step_res: Result<ContainerLanePageStep, SyncError>,
        paused_org_ids: &BTreeSet<String>,
        root_membership: Option<&mut WasmRootMembershipState>,
        next_lanes: &mut Vec<ParentLaneAdmittedEntry>,
        any_partial_progress: &mut bool,
        any_partial_doc_updates: &mut bool,
    ) {
        let Some(rm) = root_membership else {
            return;
        };
        let Ok(step) = step_res else {
            rm.sweep.mark_failed();
            return;
        };
        let page_items = std::mem::take(&mut lane.entry.last_page_root_items);
        let lane_failed = lane.entry.outcome.lane_failure.is_some() || !step.applied;
        let pages_fetched = lane.entry.outcome.pages_fetched;
        let mode = lane.entry.mode;
        let entry_outcome = std::mem::take(&mut lane.entry.outcome);
        *any_partial_doc_updates |=
            entry_outcome.access_changed || entry_outcome.updated_document_count > 0;
        merge_parent_lane_crawl_outcome(&mut rm.accumulated_outcome, entry_outcome);
        if lane_failed {
            rm.sweep.mark_failed();
            return;
        }

        if mode == ParentLaneMode::MembershipIds {
            match rm.sweep.record_ids_page(
                storage,
                &page_items,
                paused_org_ids,
                self.engine.attempted_fenced_root_fallbacks(),
            ) {
                Ok(true) => {
                    rm.sweep.start_fallback();
                    *any_partial_progress = true;
                    let mut fb_entry = ParentLaneBatchEntry::new(
                        None,
                        ROOT_MEMBERSHIP_FULL_LANE_ID.to_owned(),
                        None,
                        rm.revalidation_revision.clone(),
                        paused_org_ids.clone(),
                    );
                    fb_entry.mode = ParentLaneMode::MembershipFull;
                    next_lanes.push(ParentLaneAdmittedEntry {
                        admitted_key: String::new(),
                        admitted_token: 0,
                        root_crawl_id: None,
                        started_refresh_epoch: lane.started_refresh_epoch,
                        synthetic_membership: true,
                        entry: fb_entry,
                    });
                }
                Ok(false) if step.has_more && pages_fetched < MAX_LANE_CRAWL_PAGES => {
                    *any_partial_progress = true;
                    lane.entry.watermark = step.next_watermark;
                    next_lanes.push(lane);
                }
                Ok(false) if !step.has_more => rm.sweep.mark_complete(),
                Ok(false) | Err(_) => rm.sweep.mark_failed(),
            }
        } else {
            rm.sweep.record_full_page_items(&page_items);
            if step.has_more && pages_fetched < MAX_LANE_CRAWL_PAGES {
                *any_partial_progress = true;
                lane.entry.watermark = step.next_watermark;
                next_lanes.push(lane);
            } else if !step.has_more {
                rm.sweep.mark_complete();
            } else {
                rm.sweep.mark_failed();
            }
        }
    }
}
