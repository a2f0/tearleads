//! Parent-lane page delivery and container-tree completion handlers for
//! [`super::sync_runtime::WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::subsystems::containers::ReconnectRefreshOutcome;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::{
    MAX_LANE_CRAWL_PAGES, ParentLaneBatchEntry, step_container_parent_lanes_batch,
};
use tearleads_engine::sync::coordinator::{SyncEngineDeps, load_interest_nodes};

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostBlobStore, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::sync_effects::{
    EffectWebSocketPort, ParentLaneAdmittedEntry, ParentLanePageState, PendingHttpOp, StepHttpPort,
};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;

impl WasmSyncRuntime {
    pub(crate) fn finish_parent_lane_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut page: ParentLanePageState,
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
                self.fail_parent_lanes(&page.lanes, now_ms, &err);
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
                self.fail_parent_lanes(&page.lanes, now_ms, &err);
                return;
            }
        };
        if entries.iter().any(|e| e.outcome.access_changed) {
            let citations = self.engine.held_citations_mut();
            citations.bundles.clear();
            citations.kek_levels.clear();
        }

        let mut next_lanes = Vec::new();
        let mut completed_children = Vec::new();
        let mut completed_root = Vec::new();
        let mut any_partial_progress = false;
        let mut any_partial_doc_updates = false;

        for (mut lane, (entry, step_res)) in
            page.lanes.drain(..).zip(entries.into_iter().zip(steps))
        {
            lane.entry = entry;
            match step_res {
                Ok(step)
                    if step.has_more && lane.entry.outcome.pages_fetched < MAX_LANE_CRAWL_PAGES =>
                {
                    any_partial_progress = true;
                    any_partial_doc_updates |= lane.entry.outcome.access_changed
                        || lane.entry.outcome.updated_document_count > 0;
                    lane.entry.watermark = step.next_watermark;
                    next_lanes.push(lane);
                }
                Ok(step) if step.has_more => {
                    let err = SyncError::Protocol(format!(
                        "parent lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
                    ));
                    self.fail_single_parent_lane(&lane, now_ms, &err);
                }
                Ok(_) => {
                    if lane.entry.parent_id.is_some() {
                        completed_children.push(lane);
                    } else {
                        completed_root.push(lane);
                    }
                }
                Err(err) => self.fail_single_parent_lane(&lane, now_ms, &err),
            }
        }

        let any_completed = !completed_children.is_empty() || !completed_root.is_empty();
        let batch_crawled_parents: std::collections::BTreeSet<String> =
            tearleads_core::canonical::collect_btree_set(
                completed_children
                    .iter()
                    .filter(|lane| lane.entry.outcome.lane_failure.is_none())
                    .filter_map(|lane| lane.entry.parent_id.clone()),
            );
        // Complete child parent-lanes BEFORE the root lane so `RootListingRefreshState`
        // records completed child roots before evaluating `discovered_root_ids` and
        // `on_local_tree_hydrated` observes the full hydrated batch.
        for lane in completed_children.into_iter().chain(completed_root) {
            self.complete_parent_lane(host, &lane, &batch_crawled_parents, now_ms, effects);
        }
        if any_partial_progress && !any_completed {
            let mut slice_keys = vec!["containers".to_owned()];
            if any_partial_doc_updates {
                slice_keys.push("documents".to_owned());
            }
            effects.push(HostEffect::InvalidateSlices { slice_keys });
        }
        if !next_lanes.is_empty() {
            self.dispatch_next_parent_lanes_page(host, now_ms, next_lanes, effects);
        }
    }

    fn dispatch_next_parent_lanes_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        next_lanes: Vec<ParentLaneAdmittedEntry>,
        effects: &mut Vec<HostEffect>,
    ) {
        let request = match self.capture_parent_lanes_request(host, now_ms, &next_lanes) {
            Ok(req) => req,
            Err((code, msg)) => {
                let err = SyncError::Protocol(format!("{code}: {msg}"));
                self.fail_parent_lanes(&next_lanes, now_ms, &err);
                return;
            }
        };
        let request_id = self.driver.alloc_request_id();
        self.driver.transition(
            DriverEvent::StartHttp(PendingHttpOp::ParentLanePage(Box::new(
                ParentLanePageState {
                    request_id,
                    lanes: next_lanes,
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
