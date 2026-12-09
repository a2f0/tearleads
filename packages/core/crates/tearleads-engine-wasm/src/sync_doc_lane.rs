//! Step-driven container document-lane crawl handlers for
//! [`super::sync_runtime::WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::containers::get_container_tombstone;
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, get_container_sync_watermark, get_document_lane_revalidation,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::{
    DocumentLaneCrawlOutcome, MAX_LANE_CRAWL_PAGES, SyncWatermarkWire,
    step_container_document_lane_page,
};
use tearleads_engine::sync::coordinator::{AdmittedLane, classify_sync_error};

use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort, format_epoch_ms_iso};
use crate::sync_effects::{DocumentLanePageState, PendingHttpOp, StepHttpPort};
use crate::sync_lanes::LaneStartOutcome;
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;

impl WasmSyncRuntime {
    pub(crate) fn start_document_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        admitted: &AdmittedLane,
        container_id: &str,
        effects: &mut Vec<HostEffect>,
    ) -> Result<LaneStartOutcome, (&'static str, String)> {
        let mut storage = HostStoragePort::new(host);
        if self
            .engine
            .is_container_org_blocked(&mut storage, container_id)
            .map_err(|e| ("sync_error", e.to_string()))?
        {
            self.engine
                .park_lane(admitted.key.clone(), admitted.kind.clone());
            self.engine
                .scheduler_mut()
                .settle_success(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        }
        if get_container_tombstone(&mut storage, container_id)
            .map_err(|e| ("repo_error", e.to_string()))?
            .is_some_and(|t| !t.cleared)
        {
            self.engine
                .scheduler_mut()
                .settle_success(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        }
        let lane_key = ContainerSyncLane::Documents(container_id.to_owned());
        let watermark = get_container_sync_watermark(&mut storage, &lane_key)
            .map_err(|e| ("repo_error", e.to_string()))?
            .map(|wm| SyncWatermarkWire {
                id: wm.watermark_id,
                updated_at: wm.watermark_updated_at,
            });
        let revalidation_revision = get_document_lane_revalidation(&mut storage, container_id)
            .map_err(|e| ("repo_error", e.to_string()))?
            .map(|r| r.revision);
        let lane_id = format!("docs:{container_id}");
        let request = self.capture_document_lane_request(
            host,
            now_ms,
            container_id,
            &lane_id,
            watermark.as_ref(),
            revalidation_revision.as_deref(),
        )?;
        let request_id = self.driver.alloc_request_id();
        self.driver.transition(
            DriverEvent::StartHttp(PendingHttpOp::DocumentLanePage(Box::new(
                DocumentLanePageState {
                    request_id,
                    admitted_key: admitted.key.clone(),
                    admitted_token: admitted.token,
                    container_id: container_id.to_owned(),
                    lane_id,
                    watermark,
                    revalidation_revision,
                    outcome: DocumentLaneCrawlOutcome::default(),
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

    fn capture_document_lane_request<H: EngineHostCallbacks>(
        &self,
        host: &H,
        now_ms: u64,
        container_id: &str,
        lane_id: &str,
        watermark: Option<&SyncWatermarkWire>,
        revalidation_revision: Option<&str>,
    ) -> Result<HttpRequest, (&'static str, String)> {
        let mut storage = HostStoragePort::new(host);
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(|e| ("sync_error", e.to_string()))?;
        let mut scratch = DocumentLaneCrawlOutcome::default();
        let now_iso = format_epoch_ms_iso(now_ms);
        let _ = step_container_document_lane_page(
            &mut storage,
            &mut client,
            container_id,
            &self.engine.config().app_kind,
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
                self.fail_document_lane(&page, now_ms, &err);
                return;
            }
        };
        let step_res = step_container_document_lane_page(
            &mut storage,
            &mut client,
            &page.container_id,
            &app_kind,
            &page.lane_id,
            page.watermark.as_ref(),
            page.revalidation_revision.as_deref(),
            &now_iso,
            &mut page.outcome,
        );
        drop(client);

        match step_res {
            Ok(step) if step.has_more && page.outcome.pages_fetched < MAX_LANE_CRAWL_PAGES => {
                effects.push(HostEffect::InvalidateSlices {
                    slice_keys: vec!["documents".to_owned()],
                });
                let request = match self.capture_document_lane_request(
                    host,
                    now_ms,
                    &page.container_id,
                    &page.lane_id,
                    step.next_watermark.as_ref(),
                    page.revalidation_revision.as_deref(),
                ) {
                    Ok(req) => req,
                    Err((code, msg)) => {
                        let err = SyncError::Protocol(format!("{code}: {msg}"));
                        self.fail_document_lane(&page, now_ms, &err);
                        return;
                    }
                };
                page.request_id = self.driver.alloc_request_id();
                page.watermark = step.next_watermark;
                let request_id = page.request_id;
                self.driver.transition(
                    DriverEvent::StartHttp(PendingHttpOp::DocumentLanePage(Box::new(page))),
                    effects,
                );
                effects.push(HostEffect::SendHttp {
                    request_id,
                    request,
                });
            }
            Ok(step) if step.has_more => {
                let err = SyncError::Protocol(format!(
                    "document lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
                ));
                self.fail_document_lane(&page, now_ms, &err);
            }
            Ok(_) => {
                for doc_id in &page.outcome.discovered_document_ids {
                    if let Ok(Some(doc)) =
                        find_document_by_server_id(&mut storage, &app_kind, doc_id)
                    {
                        self.engine
                            .request_document_sync(doc.local_id, doc_id.clone());
                    }
                }
                effects.push(HostEffect::InvalidateSlices {
                    slice_keys: vec!["documents".to_owned()],
                });
                self.engine
                    .scheduler_mut()
                    .settle_success(&page.admitted_key, page.admitted_token);
                self.engine.record_lane_refusal(&page.admitted_key, None);
            }
            Err(err) => self.fail_document_lane(&page, now_ms, &err),
        }
    }

    fn fail_document_lane(&mut self, page: &DocumentLanePageState, now_ms: u64, err: &SyncError) {
        self.engine
            .record_lane_refusal(&page.admitted_key, Some(classify_sync_error(err)));
        self.engine.scheduler_mut().settle_failure(
            &page.admitted_key,
            page.admitted_token,
            now_ms,
            true,
        );
    }
}
