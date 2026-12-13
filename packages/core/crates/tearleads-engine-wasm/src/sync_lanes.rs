//! Step-driven lane admission and container parent-lane crawl handlers for
//! [`super::sync_runtime::WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::containers::get_container_tombstone;
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_client::subsystems::containers::ReconnectRefreshOutcome;
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::{
    MAX_LANE_CRAWL_PAGES, ParentLaneCrawlOutcome, SyncWatermarkWire,
    step_container_parent_lane_page,
};
use tearleads_engine::sync::coordinator::{
    AdmittedLane, SyncEngine, SyncEngineDeps, SyncLaneKind, classify_sync_error,
    load_interest_nodes,
};

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostBlobStore, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::session_state::InstalledBlobEncryption;
use crate::sync_effects::{EffectWebSocketPort, ParentLanePageState, PendingHttpOp, StepHttpPort};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;

pub(crate) enum LaneStartOutcome {
    PendingHttp,
    Settled,
}

impl WasmSyncRuntime {
    pub(crate) fn try_admit_next_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        loop {
            let Some(admitted) = self.engine.scheduler_mut().admit_next(now_ms) else {
                return;
            };
            let outcome =
                match self.start_admitted_lane(host, blob_encryption, now_ms, &admitted, effects) {
                    Ok(outcome) => outcome,
                    Err((code, msg)) => {
                        let err = SyncError::Protocol(format!("{code}: {msg}"));
                        self.fail_admitted_lane(&admitted, now_ms, &err);
                        LaneStartOutcome::Settled
                    }
                };
            if matches!(outcome, LaneStartOutcome::PendingHttp) {
                return;
            }
        }
    }

    pub(crate) fn fail_live_lane(
        &mut self,
        admitted_key: &str,
        admitted_token: u64,
        now_ms: u64,
        err: &SyncError,
    ) {
        self.engine
            .record_lane_refusal(admitted_key, Some(classify_sync_error(err)));
        self.engine
            .scheduler_mut()
            .settle_failure(admitted_key, admitted_token, now_ms, true);
    }

    fn fail_admitted_lane(&mut self, admitted: &AdmittedLane, now_ms: u64, err: &SyncError) {
        self.fail_live_lane(&admitted.key, admitted.token, now_ms, err);
    }

    fn start_admitted_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        now_ms: u64,
        admitted: &AdmittedLane,
        effects: &mut Vec<HostEffect>,
    ) -> Result<LaneStartOutcome, (&'static str, String)> {
        match &admitted.kind {
            SyncLaneKind::ContainerParent { parent_id } => {
                self.start_parent_lane(host, now_ms, admitted, parent_id.as_deref(), effects)
            }
            SyncLaneKind::ContainerDocuments { container_id } => {
                self.start_document_lane(host, now_ms, admitted, container_id, effects)
            }
            SyncLaneKind::LocalIntents => {
                self.start_local_intents_lane(host, now_ms, admitted, effects)
            }
            SyncLaneKind::MetadataDocumentSync {
                container_id,
                document_id,
            } => self.admit_metadata_document_sync(
                host,
                now_ms,
                admitted,
                container_id,
                document_id,
                effects,
            ),
            SyncLaneKind::DocumentSync {
                local_id,
                document_id,
            } => self.admit_document_or_attachment_lane(
                host,
                blob_encryption,
                now_ms,
                admitted,
                local_id,
                document_id,
                false,
                effects,
            ),
            SyncLaneKind::AttachmentSync {
                local_id,
                document_id,
            } => self.admit_document_or_attachment_lane(
                host,
                blob_encryption,
                now_ms,
                admitted,
                local_id,
                document_id,
                true,
                effects,
            ),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn admit_document_or_attachment_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        now_ms: u64,
        admitted: &AdmittedLane,
        local_id: &str,
        document_id: &str,
        is_attachment: bool,
        effects: &mut Vec<HostEffect>,
    ) -> Result<LaneStartOutcome, (&'static str, String)> {
        let mut storage = HostStoragePort::new(host);
        if self
            .engine
            .is_document_keys_org_blocked(&mut storage, local_id, document_id)
            .map_err(|e| ("sync_error", e.to_string()))?
        {
            self.engine
                .park_lane(admitted.key.clone(), admitted.kind.clone());
            self.engine
                .scheduler_mut()
                .settle_success(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        }
        if get_document_purge_checkpoint(&mut storage, document_id)
            .map_err(|e| ("repo_error", e.to_string()))?
            .is_some()
        {
            self.engine
                .scheduler_mut()
                .settle_success(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        }
        if self.executor.is_some() {
            return Ok(if is_attachment {
                self.start_live_attachment_sync(
                    host,
                    blob_encryption,
                    admitted,
                    local_id,
                    document_id,
                    effects,
                )
            } else {
                let app_kind = self.engine.config().app_kind.clone();
                self.start_live_document_sync(
                    host,
                    now_ms,
                    admitted,
                    app_kind,
                    local_id,
                    document_id,
                    effects,
                )
            });
        }
        if is_attachment {
            self.pending_attachment_syncs
                .insert((local_id.to_owned(), document_id.to_owned()));
        } else {
            self.pending_document_syncs
                .insert((local_id.to_owned(), document_id.to_owned()));
        }
        effects.push(HostEffect::InvalidateSlices {
            slice_keys: vec!["sync-queues".to_owned()],
        });
        self.engine
            .scheduler_mut()
            .settle_success(&admitted.key, admitted.token);
        Ok(LaneStartOutcome::Settled)
    }

    fn start_parent_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        admitted: &AdmittedLane,
        parent_id: Option<&str>,
        effects: &mut Vec<HostEffect>,
    ) -> Result<LaneStartOutcome, (&'static str, String)> {
        let mut storage = HostStoragePort::new(host);
        if !matches!(
            self.engine.pause_read_state(),
            OrganizationSyncPauseRead::Read
        ) {
            self.engine
                .park_lane(admitted.key.clone(), admitted.kind.clone());
            self.engine
                .scheduler_mut()
                .settle_success(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        }
        if let Some(pid) = parent_id {
            if self
                .engine
                .is_container_org_blocked(&mut storage, pid)
                .map_err(|e| ("sync_error", e.to_string()))?
            {
                self.engine
                    .park_lane(admitted.key.clone(), admitted.kind.clone());
                self.engine
                    .scheduler_mut()
                    .settle_success(&admitted.key, admitted.token);
                return Ok(LaneStartOutcome::Settled);
            }
            if get_container_tombstone(&mut storage, pid)
                .map_err(|e| ("repo_error", e.to_string()))?
                .is_some_and(|t| !t.cleared)
            {
                self.engine
                    .scheduler_mut()
                    .settle_success(&admitted.key, admitted.token);
                return Ok(LaneStartOutcome::Settled);
            }
        }
        let lane_key = ContainerSyncLane::Parent(parent_id.map(str::to_owned));
        let watermark = get_container_sync_watermark(&mut storage, &lane_key)
            .map_err(|e| ("repo_error", e.to_string()))?
            .map(|wm| SyncWatermarkWire {
                id: wm.watermark_id,
                updated_at: wm.watermark_updated_at,
            });
        let lane_id = parent_id.map_or_else(|| "root".to_owned(), |p| format!("parent:{p}"));
        let mut rng = HostRng::new(host);
        let revalidation_revision = SyncEngine::next_revalidation_revision(&mut rng)
            .map_err(|e| ("rng_error", e.to_string()))?;

        let request = self.capture_parent_lane_request(
            host,
            now_ms,
            parent_id,
            &lane_id,
            watermark.as_ref(),
            &revalidation_revision,
        )?;
        let root_crawl_id = parent_id
            .is_none()
            .then(|| self.engine.realtime_mut().record_reconnect_crawl_started());
        let request_id = self.driver.alloc_request_id();
        self.driver.transition(
            DriverEvent::StartHttp(PendingHttpOp::ParentLanePage(Box::new(
                ParentLanePageState {
                    request_id,
                    admitted_key: admitted.key.clone(),
                    admitted_token: admitted.token,
                    parent_id: parent_id.map(str::to_owned),
                    lane_id,
                    watermark,
                    revalidation_revision,
                    root_crawl_id,
                    outcome: ParentLaneCrawlOutcome::default(),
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

    fn capture_parent_lane_request<H: EngineHostCallbacks>(
        &self,
        host: &H,
        now_ms: u64,
        parent_id: Option<&str>,
        lane_id: &str,
        watermark: Option<&SyncWatermarkWire>,
        revalidation_revision: &str,
    ) -> Result<HttpRequest, (&'static str, String)> {
        let mut storage = HostStoragePort::new(host);
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(|e| ("sync_error", e.to_string()))?;
        let mut scratch = ParentLaneCrawlOutcome::default();
        let now_iso = format_epoch_ms_iso(now_ms);
        let _ = step_container_parent_lane_page(
            &mut storage,
            &mut client,
            parent_id,
            lane_id,
            watermark,
            revalidation_revision,
            &now_iso,
            &mut scratch,
        );
        drop(client);
        http.take_captured().ok_or_else(|| {
            (
                "sync_error",
                "failed to capture parent lane HTTP request".to_owned(),
            )
        })
    }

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
                self.fail_parent_lane(&page, now_ms, &err);
                return;
            }
        };
        let step_res = step_container_parent_lane_page(
            &mut storage,
            &mut client,
            page.parent_id.as_deref(),
            &page.lane_id,
            page.watermark.as_ref(),
            &page.revalidation_revision,
            &now_iso,
            &mut page.outcome,
        );
        drop(client);

        match step_res {
            Ok(step) if step.has_more && page.outcome.pages_fetched < MAX_LANE_CRAWL_PAGES => {
                effects.push(HostEffect::InvalidateSlices {
                    slice_keys: vec!["containers".to_owned()],
                });
                let request = match self.capture_parent_lane_request(
                    host,
                    now_ms,
                    page.parent_id.as_deref(),
                    &page.lane_id,
                    step.next_watermark.as_ref(),
                    &page.revalidation_revision,
                ) {
                    Ok(req) => req,
                    Err((code, msg)) => {
                        let err = SyncError::Protocol(format!("{code}: {msg}"));
                        self.fail_parent_lane(&page, now_ms, &err);
                        return;
                    }
                };
                page.request_id = self.driver.alloc_request_id();
                page.watermark = step.next_watermark;
                let request_id = page.request_id;
                self.driver.transition(
                    DriverEvent::StartHttp(PendingHttpOp::ParentLanePage(Box::new(page))),
                    effects,
                );
                effects.push(HostEffect::SendHttp {
                    request_id,
                    request,
                });
            }
            Ok(step) if step.has_more => {
                let err = SyncError::Protocol(format!(
                    "parent lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
                ));
                self.fail_parent_lane(&page, now_ms, &err);
            }
            Ok(_) => self.complete_parent_lane(host, &page, now_ms, effects),
            Err(err) => self.fail_parent_lane(&page, now_ms, &err),
        }
    }

    fn complete_parent_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        page: &ParentLanePageState,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        if !page.outcome.hydrated_container_ids.is_empty() {
            self.engine.replay_parked_lanes();
        }
        for cid in &page.outcome.hydrated_container_ids {
            self.engine.request_document_lane_crawl(cid.clone());
        }
        if let Some(crawl_id) = page.root_crawl_id {
            let complete = page.outcome.lane_failure.is_none();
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
        let interest_res = if page.root_crawl_id.is_some()
            && page.outcome.lane_failure.is_none()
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
        effects.push(HostEffect::InvalidateSlices {
            slice_keys: vec!["containers".to_owned()],
        });
        self.on_parent_lane_completed(host, page, now_ms);
        self.engine
            .scheduler_mut()
            .settle_success(&page.admitted_key, page.admitted_token);
        self.engine.record_lane_refusal(&page.admitted_key, None);
    }

    fn fail_parent_lane(&mut self, page: &ParentLanePageState, now_ms: u64, err: &SyncError) {
        if let Some(crawl_id) = page.root_crawl_id {
            self.engine.realtime_mut().record_reconnect_crawl_finished(
                crawl_id,
                ReconnectRefreshOutcome::Retry,
                false,
                now_ms,
            );
        }
        self.on_parent_lane_failed(page.parent_id.as_deref());
        self.fail_live_lane(&page.admitted_key, page.admitted_token, now_ms, err);
    }
}
