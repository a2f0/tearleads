//! Step-driven batched container document-lane crawl handlers for
//! [`super::sync_runtime::WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError, StoragePort};
use tearleads_client::repos::containers::get_container_tombstone;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, get_container_sync_watermark, get_document_lane_revalidation,
    is_full_rescan_revalidation,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::{
    DocumentLaneBatchEntry, DocumentLaneCrawlOutcome, MAX_LANE_CRAWL_PAGES, SyncWatermarkWire,
    step_container_document_lanes_batch,
};
use tearleads_engine::sync::coordinator::{AdmittedLane, SyncLaneKind};

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::slice_dirty::DOCUMENT_ACCESS_SLICES;
use crate::sync::sync_effects::{
    DocumentLaneAdmittedEntry, DocumentLanePageState, PendingHttpOp, StepHttpPort,
};
use crate::sync::sync_lanes::LaneStartOutcome;
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::DriverEvent;

const MAX_DOCUMENT_LANE_BATCH_SIZE: usize = 32;

impl WasmSyncRuntime {
    pub(crate) fn start_document_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        admitted: &AdmittedLane,
        container_id: &str,
        effects: &mut Vec<HostEffect>,
    ) -> Result<LaneStartOutcome, (&'static str, String)> {
        let mut batch_admitted = Vec::with_capacity(MAX_DOCUMENT_LANE_BATCH_SIZE);
        batch_admitted.push((admitted.clone(), container_id.to_owned()));
        let extras = self
            .engine
            .scheduler_mut()
            .admit_ready_container_documents(now_ms, MAX_DOCUMENT_LANE_BATCH_SIZE - 1);
        for extra in extras {
            if let SyncLaneKind::ContainerDocuments { container_id: cid } = extra.kind.clone() {
                batch_admitted.push((extra, cid));
            }
        }

        let mut storage = HostStoragePort::new(host);
        let mut active_lanes = Vec::with_capacity(batch_admitted.len());
        for (lane_admitted, cid) in batch_admitted {
            if self
                .engine
                .is_container_org_blocked(&mut storage, &cid)
                .map_err(crate::cmd_errors::sync_err)?
            {
                self.engine
                    .park_lane(lane_admitted.key.clone(), lane_admitted.kind.clone());
                self.engine
                    .settle_lane(&lane_admitted.key, lane_admitted.token);
                continue;
            }
            if get_container_tombstone(&mut storage, &cid)
                .map_err(crate::cmd_errors::repo_err)?
                .is_some_and(|t| !t.cleared)
            {
                self.engine
                    .settle_lane(&lane_admitted.key, lane_admitted.token);
                continue;
            }
            let lane_key = ContainerSyncLane::Documents(cid.clone());
            let revalidation_revision = get_document_lane_revalidation(&mut storage, &cid)
                .map_err(crate::cmd_errors::repo_err)?
                .map(|r| r.revision);
            let watermark = if is_full_rescan_revalidation(revalidation_revision.as_deref()) {
                None
            } else {
                get_container_sync_watermark(&mut storage, &lane_key)
                    .map_err(crate::cmd_errors::repo_err)?
                    .map(|wm| SyncWatermarkWire {
                        id: wm.watermark_id,
                        updated_at: wm.watermark_updated_at,
                    })
            };
            let lane_id = format!("docs:{cid}");
            active_lanes.push(DocumentLaneAdmittedEntry {
                admitted_key: lane_admitted.key,
                admitted_token: lane_admitted.token,
                entry: DocumentLaneBatchEntry {
                    container_id: cid,
                    lane_id,
                    watermark,
                    revalidation_revision,
                    outcome: DocumentLaneCrawlOutcome::default(),
                },
            });
        }

        if active_lanes.is_empty() {
            return Ok(LaneStartOutcome::Settled);
        }
        let request = match self.capture_document_lanes_request(host, now_ms, &active_lanes) {
            Ok(req) => req,
            Err((code, msg)) => {
                let err = SyncError::Protocol(format!("{code}: {msg}"));
                self.fail_document_lanes(host, &active_lanes, now_ms, &err);
                return Ok(LaneStartOutcome::Settled);
            }
        };
        let request_id = self.driver.alloc_request_id();
        self.driver.transition(
            DriverEvent::StartHttp(PendingHttpOp::DocumentLanePage(Box::new(
                DocumentLanePageState {
                    request_id,
                    lanes: active_lanes,
                },
            ))),
            effects,
        );
        effects.push(HostEffect::SendHttp {
            request_id,
            request,
        });
        Ok(LaneStartOutcome::PendingHttp)
    }

    fn capture_document_lanes_request<H: EngineHostCallbacks>(
        &self,
        host: &H,
        now_ms: u64,
        lanes: &[DocumentLaneAdmittedEntry],
    ) -> Result<HttpRequest, (&'static str, String)> {
        let mut storage = HostStoragePort::new(host);
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(crate::cmd_errors::sync_err)?;
        let mut scratch: Vec<DocumentLaneBatchEntry> =
            lanes.iter().map(|l| l.entry.clone()).collect();
        let now_iso = format_epoch_ms_iso(now_ms);
        let _ = step_container_document_lanes_batch(
            &mut storage,
            &mut HostRng::new(host),
            &mut client,
            &self.engine.config().app_kind,
            &now_iso,
            &mut scratch,
        );
        drop(client);
        http.take_captured().ok_or_else(|| {
            (
                "sync_error",
                "failed to capture document lane HTTP request".to_owned(),
            )
        })
    }

    pub(crate) fn finish_document_lane_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut page: DocumentLanePageState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let now_ms = host.now_ms();
        let now_iso = format_epoch_ms_iso(now_ms);
        let app_kind = self.engine.config().app_kind.clone();
        let mut storage = HostStoragePort::new(host);
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::replay(response);
        let mut client = match self.engine.http_client(&mut http, &clock) {
            Ok(c) => c,
            Err(err) => {
                self.fail_document_lanes(host, &page.lanes, now_ms, &err);
                return;
            }
        };
        let mut entries: Vec<DocumentLaneBatchEntry> =
            page.lanes.iter().map(|l| l.entry.clone()).collect();
        let batch_res = step_container_document_lanes_batch(
            &mut storage,
            &mut HostRng::new(host),
            &mut client,
            &app_kind,
            &now_iso,
            &mut entries,
        );
        drop(client);

        let steps = match batch_res {
            Ok(steps) => steps,
            Err(err) => {
                self.fail_document_lanes(host, &page.lanes, now_ms, &err);
                return;
            }
        };

        let mut next_lanes = Vec::new();
        let mut any_succeeded = false;
        let mut any_full_rescan = false;
        for (mut lane, (entry, step_res)) in
            page.lanes.drain(..).zip(entries.into_iter().zip(steps))
        {
            lane.entry = entry;
            if step_res.is_ok() && lane.entry.outcome.wake_local_intents {
                self.engine.request_local_intents_replay();
                lane.entry.outcome.wake_local_intents = false;
            }
            match step_res {
                Ok(step)
                    if step.has_more && lane.entry.outcome.pages_fetched < MAX_LANE_CRAWL_PAGES =>
                {
                    any_succeeded = true;
                    lane.entry.watermark = step.next_watermark;
                    next_lanes.push(lane);
                }
                Ok(step) if step.has_more => {
                    let err = SyncError::Protocol(format!(
                        "document lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
                    ));
                    self.fail_single_document_lane(host, &lane, now_ms, &err);
                }
                Ok(step) => {
                    any_succeeded = true;
                    any_full_rescan |= step.applied
                        && is_full_rescan_revalidation(lane.entry.revalidation_revision.as_deref());
                    let lane_completed = step.applied && lane.entry.outcome.lane_failure.is_none();
                    self.enqueue_discovered_document_followups(
                        &mut storage,
                        &app_kind,
                        &lane.entry.container_id,
                        &lane.entry.outcome.discovered_document_ids,
                        lane_completed,
                    );
                    self.engine.enqueue_attachment_repair_followups(
                        &mut storage,
                        &app_kind,
                        &lane.entry.outcome.repair_attachment_document_ids,
                    );
                    self.request_heads_of_hidden_notes(host, &lane);
                    self.engine
                        .settle_lane(&lane.admitted_key, lane.admitted_token);
                }
                Err(err) => self.fail_single_document_lane(host, &lane, now_ms, &err),
            }
        }

        if any_full_rescan {
            let mut rng = HostRng::new(host);
            self.enqueue_durable_outbound_syncs(&mut storage, &mut rng, false);
        }

        if any_succeeded {
            let mut slice_keys = vec!["explorer".to_owned()];
            slice_keys.extend(DOCUMENT_ACCESS_SLICES.map(str::to_owned));
            effects.push(HostEffect::InvalidateSlices { slice_keys });
        }
        if !next_lanes.is_empty() {
            self.dispatch_next_document_lanes(host, now_ms, next_lanes, effects);
        }
    }

    fn dispatch_next_document_lanes<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        next_lanes: Vec<DocumentLaneAdmittedEntry>,
        effects: &mut Vec<HostEffect>,
    ) {
        let request = match self.capture_document_lanes_request(host, now_ms, &next_lanes) {
            Ok(req) => req,
            Err((code, msg)) => {
                let err = SyncError::Protocol(format!("{code}: {msg}"));
                self.fail_document_lanes(host, &next_lanes, now_ms, &err);
                return;
            }
        };
        let request_id = self.driver.alloc_request_id();
        self.driver.transition(
            DriverEvent::StartHttp(PendingHttpOp::DocumentLanePage(Box::new(
                DocumentLanePageState {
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

    fn enqueue_discovered_document_followups<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        container_id: &str,
        discovered_ids: &[String],
        lane_completed: bool,
    ) {
        self.engine.enqueue_document_lane_followups(
            storage,
            app_kind,
            container_id,
            discovered_ids,
            lane_completed,
        );
        for doc_id in discovered_ids {
            if get_local_intent(storage, LocalIntentLane::DocumentPlacement, doc_id)
                .ok()
                .flatten()
                .is_some_and(|intent| intent.sync_status == LocalIntentSyncStatus::Pending)
            {
                self.engine.request_local_intents_replay();
            }
        }
    }

    /// Asks for the heads of the notes that the pages of `lane` have hidden so far. The
    /// next crawl starts after those pages, so this is due however the lane ends.
    pub(crate) fn request_heads_of_hidden_notes<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        lane: &DocumentLaneAdmittedEntry,
    ) {
        if !lane.entry.outcome.unplaced_document_ids.is_empty() {
            self.engine
                .request_held_placements(&mut HostStoragePort::new(host));
        }
    }

    fn fail_single_document_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        lane: &DocumentLaneAdmittedEntry,
        now_ms: u64,
        err: &SyncError,
    ) {
        self.request_heads_of_hidden_notes(host, lane);
        if !lane.entry.outcome.repair_attachment_document_ids.is_empty() {
            let app_kind = self.engine.config().app_kind.clone();
            let mut storage = HostStoragePort::new(host);
            self.engine.enqueue_attachment_repair_followups(
                &mut storage,
                &app_kind,
                &lane.entry.outcome.repair_attachment_document_ids,
            );
        }
        self.fail_live_lane(&lane.admitted_key, lane.admitted_token, now_ms, err);
    }

    fn fail_document_lanes<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        lanes: &[DocumentLaneAdmittedEntry],
        now_ms: u64,
        err: &SyncError,
    ) {
        for lane in lanes {
            self.fail_single_document_lane(host, lane, now_ms, err);
        }
    }
}
