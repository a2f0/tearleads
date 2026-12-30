//! HTTP delivery and completion dispatch for [`WasmSyncRuntime`].

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::transparency_pins::list_transparency_log_pins;
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::SyncHostDeps;
use crate::sync::sync_background::DroppedHttpPump;
use crate::sync::sync_cancelled_workflows::{CancelReason, cancel_workflow};
use crate::sync::sync_effects::PendingHttpOp;
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::TakenHttpOp;
use crate::transparency::sync_transparency::InboundTransparencyOutcome;

#[inline]
const fn tracks_transparency_pins(op: &PendingHttpOp) -> bool {
    !matches!(
        op,
        PendingHttpOp::MintWsTicket { .. }
            | PendingHttpOp::Logout { .. }
            | PendingHttpOp::TransparencyFollowup(_)
            | PendingHttpOp::RefreshOrganizationMemberships { .. }
    )
}

impl WasmSyncRuntime {
    pub(crate) fn deliver_http<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        request_id: u64,
        response: Result<HttpResponse, PortError>,
    ) -> (Vec<HostEffect>, Option<Value>) {
        let Some(response) = self.driver.hold_response(request_id, response) else {
            return (Vec::new(), None);
        };
        let Some(taken) = self.driver.take_matching_http_for_delivery(request_id) else {
            let mut effects = Vec::new();
            if self.dropped_http_pump == DroppedHttpPump::Needed
                && self.engine.lifecycle() == SyncEngineLifecycle::Active
            {
                self.pump_effects(host, sync_deps, &mut effects);
            }
            return (effects, None);
        };
        let mut effects = Vec::new();
        let first_id = self.driver.next_request_id();
        let mut workflow_result = self
            .finish_http_op(host, sync_deps, taken, response, &mut effects)
            .or_else(|| self.stop_refused_follow_up(host, first_id, &mut effects));
        if workflow_result.is_none() {
            workflow_result = self.finish_released_reads(host, sync_deps, &mut effects);
        }
        if let Some(pumped) = self.pump_parallel_policy_reads(host, &mut effects) {
            if workflow_result.is_none() {
                workflow_result = Some(pumped);
            } else {
                self.cancelled_workflow_results.push(pumped);
            }
        }
        if self.engine.lifecycle() == SyncEngineLifecycle::Active {
            self.pump_effects(host, sync_deps, &mut effects);
        }
        (effects, workflow_result)
    }

    /// Finishes reads held back by a local-intent replay that has ended, up to
    /// the first one a caller waits for. A status carries one result, so a timer
    /// brings the runtime back for the rest.
    pub(super) fn finish_released_reads<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        while let Some((taken, response)) = self.driver.take_released_response() {
            let first_id = self.driver.next_request_id();
            let result = self
                .finish_http_op(host, sync_deps, taken, response, effects)
                .or_else(|| self.stop_refused_follow_up(host, first_id, effects));
            if result.is_some() {
                return result;
            }
        }
        None
    }

    fn finish_http_op<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        taken: TakenHttpOp,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let TakenHttpOp {
            op,
            transparency_classified,
        } = taken;
        let session_refused = self.note_session_refusal(op.request_id(), &response, host.now_ms());
        let renews_session = matches!(op.inner(), PendingHttpOp::RemoteWorkflow(wf)
            if self.session_renewal.in_flight_workflow_id() == Some(wf.workflow_id()));
        if !renews_session && self.is_outdated_by_restore(&op) {
            let _ = self.transparency_in_flight.remove(&op.request_id());
            if !self.claim_cancelled_policy_history_slot(&op, Some(effects)) {
                return None;
            }
            let op = self.requeue_interrupted_op(host, op, effects)?;
            return cancel_workflow(host, op, CancelReason::Restored, effects);
        }
        let op = if session_refused && !renews_session && !op.is_cancelled() {
            let _ = self.transparency_in_flight.remove(&op.request_id());
            if matches!(op, PendingHttpOp::TransparencyFollowup(_)) {
                return self
                    .handle_session_refused_transparency_followup(host, op, response, effects);
            }
            self.requeue_interrupted_op(host, op, effects)?
        } else {
            op
        };
        let (op, response) = match self.enforce_inbound_transparency(
            host,
            TakenHttpOp {
                op,
                transparency_classified,
            },
            response,
            effects,
        ) {
            InboundTransparencyOutcome::Deliver { op, response } => (op, response),
            InboundTransparencyOutcome::FollowupScheduled => return None,
            InboundTransparencyOutcome::Failed(wf) => return wf,
        };
        self.transparency_freshness.reset_op_lane_expired();
        let manifest = if tracks_transparency_pins(&op) {
            self.engine.transparency_manifest_arc()
        } else {
            None
        };
        let before_pins = manifest
            .as_ref()
            .and_then(|_| list_transparency_log_pins(&mut HostStoragePort::new(host)).ok());
        let result = match op {
            PendingHttpOp::MintWsTicket { .. } => {
                self.finish_mint_ws_ticket(host, response, effects);
                None
            }
            PendingHttpOp::ParentLanePage(page) => {
                self.finish_parent_lane_page(host, *page, response, effects);
                None
            }
            PendingHttpOp::DocumentLanePage(page) => {
                self.finish_document_lane_page(host, *page, response, effects);
                None
            }
            PendingHttpOp::IntentReplay(op) => {
                self.finish_intent_replay(host, *op, response, effects);
                None
            }
            PendingHttpOp::DocumentSync(doc_op) => {
                self.finish_live_document_sync(host, sync_deps, *doc_op, response, effects);
                None
            }
            PendingHttpOp::AttachmentSync(att_op) => {
                self.finish_live_attachment_sync(host, sync_deps, *att_op, response, effects);
                None
            }
            PendingHttpOp::SignedRead(op) => {
                self.finish_signed_read(host, *op, response, effects);
                None
            }
            PendingHttpOp::RemoteWorkflow(op) => {
                self.deliver_workflow(host, sync_deps.blob_encryption, *op, response, effects)
            }
            PendingHttpOp::RefreshOrganizationMemberships {
                session_user_id, ..
            } => {
                self.finish_background_memberships_refresh(
                    host,
                    session_user_id.as_deref(),
                    response,
                    effects,
                );
                None
            }
            PendingHttpOp::Logout { .. } | PendingHttpOp::TransparencyFollowup(_) => None,
        };
        if let (Some(manifest), Some(before_pins)) = (manifest, before_pins) {
            self.finish_transparency_pin_delta(host, &manifest, &before_pins, result.as_ref());
        }
        result
    }

    #[inline]
    fn finish_transparency_pin_delta<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        manifest: &tearleads_core::transparency::TransparencyTrustManifest,
        before_pins: &[tearleads_client::repos::transparency_pins::TransparencyLogPin],
        result: Option<&Value>,
    ) {
        let after_pins =
            list_transparency_log_pins(&mut HostStoragePort::new(host)).unwrap_or_default();
        self.transparency_freshness.record_pin_delta(
            manifest,
            before_pins,
            &after_pins,
            host.now_ms() / 1_000,
            result,
        );
    }
}
