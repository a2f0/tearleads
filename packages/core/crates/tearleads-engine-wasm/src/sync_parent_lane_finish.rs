//! Parent-lane page delivery and container-tree completion handlers for
//! [`super::sync_runtime::WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::subsystems::containers::ReconnectRefreshOutcome;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::{ParentLaneBatchEntry, step_container_parent_lanes_batch};
use tearleads_engine::sync::coordinator::{SyncEngineDeps, load_interest_nodes};

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostBlobStore, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::sync_effects::{
    EffectWebSocketPort, ParentLaneAdmittedEntry, ParentLanePageState, PendingHttpOp, StepHttpPort,
};
use crate::sync_root_membership::WasmRootMembershipState;
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;

impl WasmSyncRuntime {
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
                self.fail_parent_page_state(host, &page, now_ms, &err);
                return;
            }
        };
        let mut entries: Vec<ParentLaneBatchEntry> =
            page.lanes.iter().map(|l| l.entry.clone()).collect();
        let batch_res =
            step_container_parent_lanes_batch(&mut storage, &mut client, &now_iso, &mut entries);
        drop(client);

        let steps = match batch_res {
            Ok(steps) => steps,
            Err(err) => {
                self.fail_parent_page_state(host, &page, now_ms, &err);
                return;
            }
        };
        if entries.iter().any(|e| e.outcome.access_changed) {
            let citations = self.engine.held_citations_mut();
            citations.bundles.clear();
            citations.kek_levels.clear();
        }

        let round =
            self.advance_parent_lane_batch_round(host, page, entries, steps, now_ms, &now_iso);
        let any_completed =
            !round.completed_children.is_empty() || !round.completed_root.is_empty();
        let batch_crawled_parents: std::collections::BTreeSet<String> =
            tearleads_core::canonical::collect_btree_set(
                round
                    .completed_children
                    .iter()
                    .filter(|lane| lane.entry.outcome.lane_failure.is_none())
                    .filter_map(|lane| lane.entry.parent_id.clone()),
            );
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
        if round.any_partial_progress && !any_completed {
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
                round.root_membership,
                effects,
            );
        }
    }

    fn dispatch_next_parent_lanes_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        next_lanes: Vec<ParentLaneAdmittedEntry>,
        root_membership: Option<WasmRootMembershipState>,
        effects: &mut Vec<HostEffect>,
    ) {
        let request = match self.capture_parent_lanes_request(host, now_ms, &next_lanes) {
            Ok(req) => req,
            Err((code, msg)) => {
                let err = SyncError::Protocol(format!("{code}: {msg}"));
                self.fail_parent_lanes_with_root(
                    host,
                    &next_lanes,
                    root_membership.as_ref(),
                    now_ms,
                    &err,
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
        batch_crawled_parents: &std::collections::BTreeSet<String>,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        if !lane.entry.outcome.hydrated_container_ids.is_empty() {
            self.engine.replay_parked_lanes();
        }
        let remaining_child_crawls: Vec<String> = lane
            .entry
            .outcome
            .child_crawl_container_ids
            .iter()
            .filter(|cid| !batch_crawled_parents.contains(cid.as_str()))
            .cloned()
            .collect();
        self.enqueue_hydrated_container_followups(
            host,
            &lane.entry.outcome.hydrated_container_ids,
            &remaining_child_crawls,
            &lane.entry.outcome.metadata_sync_container_ids,
        );
        for cid in &lane.entry.outcome.roster_profile_admin_promoted_ids {
            self.engine.request_document_lane_crawl(cid.clone());
        }
        if let Some(crawl_id) = lane.root_crawl_id {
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
        }
        let mut storage = HostStoragePort::new(host);
        let mut ws = EffectWebSocketPort::new(self.driver.ws_state());
        let interest_res = if lane.root_crawl_id.is_some()
            && lane.entry.outcome.lane_failure.is_none()
            && !self.engine.is_tree_ready()
        {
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
            Ok(()) => self.engine.record_lane_refusal("realtime:interest", None),
            Err(err) => self.engine.record_interest_sync_error(&err),
        }
        let mut slice_keys = vec!["containers".to_owned(), "explorer".to_owned()];
        if lane.entry.outcome.access_changed || lane.entry.outcome.updated_document_count > 0 {
            slice_keys.push("documents".to_owned());
        }
        effects.push(HostEffect::InvalidateSlices { slice_keys });
        self.on_parent_lane_completed(host, lane, now_ms);
        self.engine
            .scheduler_mut()
            .settle_success(&lane.admitted_key, lane.admitted_token);
        self.engine.record_lane_refusal(&lane.admitted_key, None);
        if lane.started_refresh_epoch < self.root_refresh_epoch
            && self.root_listing_refresh.is_refresh_in_progress()
        {
            self.engine
                .request_container_crawl(lane.entry.parent_id.clone());
        }
    }
}
