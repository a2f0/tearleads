//! Parent-lane page delivery and container-tree completion handlers for
//! [`super::sync_runtime::WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_client::subsystems::containers::ReconnectRefreshOutcome;
use tearleads_core::canonical::StringSet;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::{
    ParentLaneBatchEntry, ParentLaneCrawlOutcome, step_container_parent_lanes_batch,
};
use tearleads_engine::sync::coordinator::{SyncEngineDeps, load_interest_nodes};

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostBlobStore, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::slice_dirty::DOCUMENT_ACCESS_SLICES;
use crate::sync::recovery::sync_root_membership::{
    ParentLaneAdmittedEntry, ParentLanePageState, ParentLaneSlotKind, RootDeltaLaneState,
    WasmRootMembershipState,
};
use crate::sync::sync_effects::{EffectWebSocketPort, PendingHttpOp, StepHttpPort};
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::DriverEvent;

impl WasmSyncRuntime {
    pub(crate) fn enqueue_parent_lane_outcome_followups<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        outcome: &ParentLaneCrawlOutcome,
        batch_crawled_parents: &StringSet,
    ) {
        if !outcome.hydrated_container_ids.is_empty() {
            self.engine.replay_parked_lanes();
        }
        if outcome.woken_create_intents {
            self.resume_writes_after_moves(host);
            self.engine.request_local_intents_replay();
        }
        let remaining_child_crawls: Vec<String> = outcome
            .child_crawl_container_ids
            .iter()
            .filter(|cid| !batch_crawled_parents.contains(cid.as_str()))
            .cloned()
            .collect();
        self.enqueue_hydrated_container_followups(
            host,
            &outcome.hydrated_container_ids,
            &remaining_child_crawls,
            &outcome.metadata_sync_container_ids,
        );
        for cid in &outcome.roster_profile_admin_promoted_ids {
            self.engine.request_document_lane_crawl(cid.clone());
        }
        if outcome.owes_restoration {
            self.engine.request_container_restorations();
        }
        if outcome.access_changed || outcome.updated_document_count > 0 {
            if let Some(exec) = self.executor.as_mut() {
                exec.clear_prefetched_doc_caches();
            }
            let mut storage = HostStoragePort::new(host);
            let mut rng = HostRng::new(host);
            self.enqueue_durable_outbound_syncs(&mut storage, &mut rng, false);
        }
    }

    pub(crate) fn flush_committed_parent_lane_outcome<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        outcome: &ParentLaneCrawlOutcome,
        batch_crawled_parents: &StringSet,
        effects: &mut Vec<HostEffect>,
    ) -> bool {
        self.enqueue_parent_lane_outcome_followups(host, outcome, batch_crawled_parents);
        let has_doc_updates = outcome.access_changed || outcome.updated_document_count > 0;
        let has_visible_change = !outcome.hydrated_container_ids.is_empty()
            || !outcome.tombstoned_container_ids.is_empty()
            || has_doc_updates;
        if has_visible_change {
            let mut slice_keys = vec!["containers".to_owned(), "explorer".to_owned()];
            if has_doc_updates {
                slice_keys.extend(DOCUMENT_ACCESS_SLICES.map(str::to_owned));
            }
            if !outcome.tombstoned_container_ids.is_empty() || outcome.woken_create_intents {
                slice_keys.push("sync-queues".to_owned());
            }
            effects.push(HostEffect::InvalidateSlices { slice_keys });
        }
        has_visible_change
    }

    pub(crate) fn fail_parent_page_state<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        page: &ParentLanePageState,
        now_ms: u64,
        err: &SyncError,
        effects: &mut Vec<HostEffect>,
    ) {
        self.fail_parent_lanes_with_root(
            host,
            &page.lanes,
            page.root_membership.as_ref(),
            now_ms,
            err,
            effects,
        );
    }

    pub(crate) fn outcome_committed_pages(outcome: &ParentLaneCrawlOutcome) -> bool {
        outcome.pages_fetched > 0
            || !outcome.hydrated_container_ids.is_empty()
            || !outcome.roster_profile_admin_promoted_ids.is_empty()
    }

    pub(crate) fn fail_parent_lanes_with_root<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        lanes: &[ParentLaneAdmittedEntry],
        root_membership: Option<&WasmRootMembershipState>,
        now_ms: u64,
        err: &SyncError,
        effects: &mut Vec<HostEffect>,
    ) {
        let empty_parents = StringSet::new();
        let mut any_committed = false;
        for lane in lanes {
            any_committed |= Self::outcome_committed_pages(&lane.entry.outcome);
            let _ = self.flush_committed_parent_lane_outcome(
                host,
                &lane.entry.outcome,
                &empty_parents,
                effects,
            );
        }
        self.fail_parent_lanes(lanes, now_ms, err);
        if let Some(rm) = root_membership {
            any_committed |= Self::outcome_committed_pages(&rm.accumulated_outcome);
            let _ = self.flush_committed_parent_lane_outcome(
                host,
                &rm.accumulated_outcome,
                &empty_parents,
                effects,
            );
            if let RootDeltaLaneState::Drained(root_lane) = &rm.delta_state {
                any_committed |= Self::outcome_committed_pages(&root_lane.entry.outcome);
                let _ = self.flush_committed_parent_lane_outcome(
                    host,
                    &root_lane.entry.outcome,
                    &empty_parents,
                    effects,
                );
                self.fail_single_parent_lane(root_lane, now_ms, err);
            }
        }
        if any_committed {
            self.enqueue_owed_document_lanes(host);
        }
    }

    fn requeue_parent_lane(&mut self, lane: ParentLaneAdmittedEntry, now_ms: u64) {
        if let ParentLaneSlotKind::Admitted {
            admitted_key,
            admitted_token,
            root_crawl_id,
        } = lane.kind
        {
            if let Some(crawl_id) = root_crawl_id {
                self.engine
                    .realtime_mut()
                    .record_reconnect_crawl_interrupted(crawl_id);
                self.note_root_crawl_settled(crawl_id, now_ms);
            }
            self.engine
                .scheduler_mut()
                .settle_interrupted(&admitted_key, admitted_token);
            self.engine.request_container_crawl(lane.entry.parent_id);
        }
    }

    pub(crate) fn requeue_parent_lane_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        page: ParentLanePageState,
        effects: &mut Vec<HostEffect>,
    ) {
        let now_ms = host.now_ms();
        let empty_parents = StringSet::new();
        let mut any_committed = false;
        for lane in page.lanes {
            any_committed |= Self::outcome_committed_pages(&lane.entry.outcome);
            let _ = self.flush_committed_parent_lane_outcome(
                host,
                &lane.entry.outcome,
                &empty_parents,
                effects,
            );
            self.requeue_parent_lane(lane, now_ms);
        }
        if let Some(rm) = page.root_membership {
            any_committed |= Self::outcome_committed_pages(&rm.accumulated_outcome);
            let _ = self.flush_committed_parent_lane_outcome(
                host,
                &rm.accumulated_outcome,
                &empty_parents,
                effects,
            );
            if let RootDeltaLaneState::Drained(root_lane) = rm.delta_state {
                any_committed |= Self::outcome_committed_pages(&root_lane.entry.outcome);
                let _ = self.flush_committed_parent_lane_outcome(
                    host,
                    &root_lane.entry.outcome,
                    &empty_parents,
                    effects,
                );
                self.requeue_parent_lane(*root_lane, now_ms);
            }
        }
        if any_committed {
            self.enqueue_owed_document_lanes(host);
        }
    }

    pub(crate) fn enqueue_owed_document_lanes<H: EngineHostCallbacks>(&mut self, host: &H) {
        let mut storage = HostStoragePort::new(host);
        if let Ok(owed) = list_owed_document_lane_containers(&mut storage) {
            for cid in owed {
                self.engine.request_document_lane_crawl(cid);
            }
        }
    }

    pub(crate) fn finish_parent_lane_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        page: ParentLanePageState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let now_ms = host.now_ms();
        let now_iso = format_epoch_ms_iso(now_ms);
        let mut storage = HostStoragePort::new(host);
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::replay(response);
        let mut client = match self.engine.http_client(&mut http, &clock) {
            Ok(c) => c,
            Err(err) => {
                self.fail_parent_page_state(host, &page, now_ms, &err, effects);
                return;
            }
        };
        let mut entries: Vec<ParentLaneBatchEntry> =
            page.lanes.iter().map(|l| l.entry.clone()).collect();
        let batch_res =
            step_container_parent_lanes_batch(&mut storage, &mut client, &now_iso, &mut entries);
        drop(client);
        // The page is stored, whatever becomes of the rest of its listing.
        self.note_claimed_roles(host);

        let steps = match batch_res {
            Ok(steps) => steps,
            Err(err) => {
                self.fail_parent_page_state(host, &page, now_ms, &err, effects);
                return;
            }
        };
        if entries.iter().any(|e| e.outcome.access_changed) {
            let citations = self.engine.held_citations_mut();
            citations.bundles.clear();
            citations.kek_levels.clear();
            if let Some(exec) = self.executor.as_mut() {
                exec.clear_prefetched_doc_caches();
            }
        }

        let round = self
            .advance_parent_lane_batch_round(host, page, entries, steps, now_ms, &now_iso, effects);
        let any_completed =
            !round.completed_children.is_empty() || !round.completed_root.is_empty();
        let batch_crawled_parents: tearleads_core::canonical::StringSet =
            tearleads_core::canonical::StringSet::from_iter(
                round
                    .completed_children
                    .iter()
                    .filter(|lane| lane.entry.outcome.lane_failure.is_none())
                    .filter_map(|lane| lane.entry.parent_id.clone()),
            );
        // If `"root"` drained while its paired membership sweep or fallback is
        // still paging, immediately flush its already-committed follow-ups and
        // slice invalidations so a later fallback failure or offline transition
        // can never orphan child crawls, metadata syncs, or UI updates.
        let mut flushed_invalidation = false;
        let mut root_membership = round.root_membership;
        if round.root_just_drained
            && round.completed_root.is_empty()
            && let Some(rm) = root_membership.as_mut()
            && let RootDeltaLaneState::Drained(root_lane) = &mut rm.delta_state
        {
            flushed_invalidation = self.flush_committed_parent_lane_outcome(
                host,
                &root_lane.entry.outcome,
                &batch_crawled_parents,
                effects,
            );
            // Clear follow-up lists already dispatched against this round's
            // `batch_crawled_parents` so `complete_parent_lane` in a later
            // round does not re-queue children crawled alongside `"root"`.
            root_lane.entry.outcome.child_crawl_container_ids.clear();
            root_lane.entry.outcome.metadata_sync_container_ids.clear();
            root_lane
                .entry
                .outcome
                .roster_profile_admin_promoted_ids
                .clear();
        }
        // Complete child parent-lanes BEFORE the root lane so `RootListingRefreshState`
        // records completed child roots before evaluating `discovered_root_ids` and
        // `on_local_tree_hydrated` observes the full hydrated batch.
        for lane in round
            .completed_children
            .into_iter()
            .chain(round.completed_root)
        {
            self.complete_parent_lane(host, &lane, &batch_crawled_parents, now_ms, effects);
        }
        if round.any_partial_progress && !any_completed && !flushed_invalidation {
            let mut slice_keys = vec!["containers".to_owned()];
            if round.any_partial_doc_updates {
                slice_keys.push("documents".to_owned());
            }
            effects.push(HostEffect::InvalidateSlices { slice_keys });
        }
        if !round.next_lanes.is_empty() {
            self.dispatch_next_parent_lanes_page(
                host,
                now_ms,
                round.next_lanes,
                root_membership,
                effects,
            );
        }
    }

    fn dispatch_next_parent_lanes_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        mut next_lanes: Vec<ParentLaneAdmittedEntry>,
        root_membership: Option<WasmRootMembershipState>,
        effects: &mut Vec<HostEffect>,
    ) {
        let request = match self.capture_parent_lanes_request(host, now_ms, &mut next_lanes) {
            Ok(req) => req,
            Err((code, msg)) => {
                let err = SyncError::Protocol(format!("{code}: {msg}"));
                self.fail_parent_lanes_with_root(
                    host,
                    &next_lanes,
                    root_membership.as_ref(),
                    now_ms,
                    &err,
                    effects,
                );
                return;
            }
        };
        let request_id = self.driver.alloc_request_id();
        self.driver.transition(
            DriverEvent::StartHttp(PendingHttpOp::ParentLanePage(Box::new(
                ParentLanePageState {
                    request_id,
                    lanes: next_lanes,
                    root_membership,
                },
            ))),
            effects,
        );
        effects.push(HostEffect::SendHttp {
            request_id,
            request,
        });
    }

    fn complete_parent_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        lane: &ParentLaneAdmittedEntry,
        batch_crawled_parents: &tearleads_core::canonical::StringSet,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let ParentLaneSlotKind::Admitted {
            admitted_key,
            admitted_token,
            root_crawl_id,
        } = &lane.kind
        else {
            return;
        };
        self.enqueue_parent_lane_outcome_followups(
            host,
            &lane.entry.outcome,
            batch_crawled_parents,
        );
        if let Some(crawl_id) = *root_crawl_id {
            let complete = lane.entry.outcome.lane_failure.is_none();
            let refresh_out = if complete {
                ReconnectRefreshOutcome::Complete
            } else {
                ReconnectRefreshOutcome::Retry
            };
            self.engine.realtime_mut().record_reconnect_crawl_finished(
                crawl_id,
                refresh_out,
                complete,
                now_ms,
            );
            self.note_root_crawl_settled(crawl_id, now_ms);
        }
        let tree_became_complete = root_crawl_id.is_some()
            && lane.entry.outcome.lane_failure.is_none()
            && !self.engine.is_tree_ready();
        self.declare_tree_interest(host, now_ms, tree_became_complete, effects);
        let mut slice_keys = vec!["containers".to_owned(), "explorer".to_owned()];
        if lane.entry.outcome.access_changed || lane.entry.outcome.updated_document_count > 0 {
            slice_keys.extend(DOCUMENT_ACCESS_SLICES.map(str::to_owned));
        }
        if !lane.entry.outcome.tombstoned_container_ids.is_empty()
            || lane.entry.outcome.woken_create_intents
        {
            slice_keys.push("sync-queues".to_owned());
        }
        effects.push(HostEffect::InvalidateSlices { slice_keys });
        self.on_parent_lane_completed(host, lane, now_ms);
        self.engine.settle_lane(admitted_key, *admitted_token);
        if lane.started_refresh_epoch < self.root_refresh_epoch
            && self.root_listing_refresh.is_refresh_in_progress()
        {
            self.engine
                .request_container_crawl(lane.entry.parent_id.clone());
        }
    }

    /// Tells the realtime connection which folders to report on.
    pub(crate) fn declare_tree_interest<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        tree_became_complete: bool,
        effects: &mut Vec<HostEffect>,
    ) {
        let mut storage = HostStoragePort::new(host);
        let mut ws = EffectWebSocketPort::new(self.driver.ws_state());
        let interest_res = if tree_became_complete {
            let mut http = StepHttpPort::capture();
            let mut blobs = HostBlobStore::new(host);
            let mut rng = HostRng::new(host);
            let clock = FixedClock(now_ms);
            let mut deps = SyncEngineDeps {
                storage: &mut storage,
                http: &mut http,
                ws: &mut ws,
                blob_store: &mut blobs,
                crypto: &PureRustBulkCrypto,
                clock: &clock,
                rng: &mut rng,
            };
            self.engine.on_local_tree_hydrated(&mut deps)
        } else {
            load_interest_nodes(&mut storage).and_then(|nodes| {
                let ready = self.engine.is_tree_ready();
                self.engine
                    .realtime_mut()
                    .sync_interest(&mut ws, &nodes, ready)
            })
        };
        let (ws_state, ws_effects) = ws.into_parts();
        self.driver
            .transition(DriverEvent::WsStateChanged(ws_state), effects);
        effects.extend(ws_effects);
        match interest_res {
            Ok(()) => self.engine.clear_lane_failure("realtime:interest"),
            Err(err) => self.engine.record_interest_sync_error(&err),
        }
    }
}
