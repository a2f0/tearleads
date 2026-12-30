//! Gate 3 transparency enforcement at the [`WasmSyncRuntime`] HTTP boundary.
//!
//! Attaches `X-Tearleads-Known-Checkpoints` onto outbound `HostEffect::SendHttp`
//! effects (after tape request digests are recorded) and verifies inbound
//! `transparencyProof` envelopes—including multi-step `/proofs/inclusion`
//! overflow and `/proofs/consistency` concurrent-pin bridge follow-ups—before
//! any response body reaches step machines or replay tapes.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::document_attribution::TransparencyProofCoords;
use tearleads_core::transparency::{TransparencyTrustManifest, parse_transparency_trust_manifest};
use tearleads_engine::sync::SyncError;
use tearleads_engine::transparency::{
    ExtractedObligation, TransparencyFollowupMachine, VerifiedTransparencyEnforcement,
    WireVerifyMeta, WireVerifyStep, prepare_transparency_request_dyn,
    start_transparency_response_verify_dyn,
};

use super::{parse_enforced_2xx_body, path_and_query_from_url};

use crate::auth::enrollment_retry::EnrollmentRetryEvent;
use crate::auth::session_renewal::{RenewalFailure, SessionEvent};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::org::commands_remote_rotation_marker::clean_up_unfinished_run;
use crate::org::personal_org_rotation_retry::PersonalOrgRotationEvent;
use crate::remote::remote_secrets::RemoteResultMeta;
use crate::remote::remote_tape::{
    RemoteWorkflowOpState, encode_remote_workflow_result, encode_sync_error_payload,
};
use crate::sync::sync_effects::PendingHttpOp;
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::DriverEvent;

/// In-flight follow-up (`GET /transparency/logs/{logId}/proofs/...`) holding
/// `original_op` and `original_response` until proof verification succeeds.
#[derive(Debug)]
pub(crate) struct TransparencyFollowupOpState {
    pub(crate) request_id: u64,
    pub(crate) original_op: Box<PendingHttpOp>,
    pub(crate) original_response: HttpResponse,
    pub(crate) machine: Box<TransparencyFollowupMachine>,
}

/// Outcome of inbound transparency enforcement before `finish_http_op`.
pub(crate) enum InboundTransparencyOutcome {
    /// Verified (or not a transparency-wired route); deliver normally.
    Deliver {
        op: PendingHttpOp,
        response: Result<HttpResponse, PortError>,
    },
    /// Follow-up `/transparency/logs/...` sub-request scheduled; hold delivery.
    FollowupScheduled,
    /// Enforcement failed closed; operation already settled.
    Failed(Option<Value>),
}

/// Parses an optional serialized `TransparencyTrustManifest` JSON payload.
pub(crate) fn parse_opt_transparency_manifest(
    raw: Option<&str>,
) -> Result<Option<TransparencyTrustManifest>, (&'static str, String)> {
    let Some(json_str) = raw.filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let manifest = parse_transparency_trust_manifest(json_str).map_err(|refusal| {
        (
            "invalid_params",
            format!("invalid transparencyTrustManifestJson: {refusal}"),
        )
    })?;
    Ok(Some(manifest))
}

impl WasmSyncRuntime {
    /// Records newly verified DEK inclusion coordinates in both the runtime
    /// cache and any active [`DefaultSyncLaneExecutor`].
    pub(crate) fn record_verified_transparency_coords(
        &mut self,
        obligation: &ExtractedObligation,
        verified: &VerifiedTransparencyEnforcement,
        overflow_coords: &BTreeMap<String, TransparencyProofCoords>,
    ) {
        self.verified_transparency_coords.record_from_verified(
            obligation,
            verified,
            overflow_coords,
        );
        if let Some(exec) = self.executor.as_mut() {
            exec.merge_transparency_coords(&self.verified_transparency_coords);
        }
    }

    /// Drops an in-flight remote workflow and evicts its captured
    /// `transparency_in_flight` entries so parsed request bodies do not leak.
    pub(crate) fn drop_remote_workflow(&mut self, workflow_id: u64) -> bool {
        let dropped = self.driver.drop_remote_workflow_ids(workflow_id);
        for req_id in &dropped {
            let _ = self.transparency_in_flight.remove(req_id);
        }
        !dropped.is_empty()
    }

    /// Drops an in-flight remote workflow, strips unsent `SendHttp` effects,
    /// and evicts its captured `transparency_in_flight` entries.
    pub(crate) fn drop_remote_workflow_removing_effects(
        &mut self,
        workflow_id: u64,
        effects: &mut Vec<HostEffect>,
    ) -> bool {
        let dropped = self
            .driver
            .drop_remote_workflow_removing_effects_ids(workflow_id, effects);
        for req_id in &dropped {
            let _ = self.transparency_in_flight.remove(req_id);
        }
        !dropped.is_empty()
    }

    /// Attaches `X-Tearleads-Known-Checkpoints` onto transparency-wired
    /// outbound requests before emitting [`HostEffect::SendHttp`].
    pub(crate) fn emit_send_http<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        request_id: u64,
        mut request: HttpRequest,
        effects: &mut Vec<HostEffect>,
    ) {
        let has_gate_header = request.headers.iter().any(|h| {
            h.name.eq_ignore_ascii_case(
                tearleads_engine::transparency::KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER,
            )
        });
        let Some(manifest) = (!has_gate_header)
            .then(|| self.engine.transparency_manifest_arc())
            .flatten()
        else {
            effects.push(HostEffect::SendHttp {
                request_id,
                request,
            });
            return;
        };
        let path_and_query = path_and_query_from_url(&request.url).to_owned();
        let mut storage = HostStoragePort::new(host);
        match prepare_transparency_request_dyn(
            &mut storage,
            &manifest,
            &mut request,
            &path_and_query,
            None,
        ) {
            Ok(flight) => {
                if let Some(flight) = flight {
                    let _ = self.transparency_in_flight.insert(request_id, flight);
                }
                effects.push(HostEffect::SendHttp {
                    request_id,
                    request,
                });
            }
            Err(err) => {
                if let Some(op) = self.driver.take_matching_http(request_id)
                    && let Some(wf) =
                        self.fail_http_op_with_transparency_error(host, op, err, effects)
                {
                    self.cancelled_workflow_results.push(wf);
                }
            }
        }
    }

    /// Enforces inbound `transparencyProof` envelopes and follow-up proof
    /// fetches before `finish_http_op` exposes any response bytes to callers.
    pub(crate) fn enforce_inbound_transparency<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: PendingHttpOp,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> InboundTransparencyOutcome {
        if let PendingHttpOp::TransparencyFollowup(followup) = op {
            return self.advance_transparency_followup(host, *followup, response, effects);
        }
        let (Some(flight), false, Some(manifest)) = (
            self.transparency_in_flight.remove(&op.request_id()),
            op.is_cancelled(),
            self.engine.transparency_manifest_arc(),
        ) else {
            return InboundTransparencyOutcome::Deliver { op, response };
        };
        let Ok(resp) = response else {
            return InboundTransparencyOutcome::Deliver { op, response };
        };
        if !(200..300).contains(&resp.status) {
            return InboundTransparencyOutcome::Deliver {
                op,
                response: Ok(resp),
            };
        }
        let parsed = match parse_enforced_2xx_body(&resp) {
            Ok(Some(v)) => v,
            Ok(None) => {
                return InboundTransparencyOutcome::Deliver {
                    op,
                    response: Ok(resp),
                };
            }
            Err(err) => {
                return InboundTransparencyOutcome::Failed(
                    self.fail_http_op_with_transparency_error(host, op, err, effects),
                );
            }
        };
        let now_ms = host.now_ms();
        let meta = WireVerifyMeta {
            api_origin: self.engine.config().api_origin.clone(),
            bearer_token: self.engine.session().map(|s| s.token.clone()),
            now_unix_seconds: now_ms / 1_000,
            now_iso: format_epoch_ms_iso(now_ms),
        };
        let step = {
            let mut storage = HostStoragePort::new(host);
            start_transparency_response_verify_dyn(&mut storage, manifest, flight, &parsed, meta)
        };
        self.apply_verify_step(host, op, resp, step, effects)
    }

    /// Handles `401 session_refresh_required` returned by a proof follow-up
    /// (`GET /transparency/logs/.../proofs/...`) without delivering the 401 as
    /// the original request's HTTP response (which would erase
    /// `serverMayHaveCommitted` on an already-2xx mutation). Background ops
    /// requeue cleanly; waiting foreground workflows fail through
    /// `fail_http_op_with_transparency_error` with their commit flag preserved.
    pub(crate) fn handle_session_refused_transparency_followup<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: PendingHttpOp,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let PendingHttpOp::TransparencyFollowup(followup) = op else {
            return None;
        };
        let waiting = self.requeue_interrupted_op(host, *followup.original_op, effects)?;
        let err = match response {
            Ok(resp) => {
                let mut storage = HostStoragePort::new(host);
                match followup.machine.advance(&mut storage, &resp) {
                    Err(err) => err,
                    Ok(_) => SyncError::protocol(
                        "unexpected non-error outcome on session-refused transparency followup",
                    ),
                }
            }
            Err(port_err) => SyncError::Port(port_err),
        };
        self.fail_http_op_with_transparency_error(host, waiting, err, effects)
    }

    fn advance_transparency_followup<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        followup: TransparencyFollowupOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> InboundTransparencyOutcome {
        let original_op = *followup.original_op;
        if original_op.is_cancelled() {
            return InboundTransparencyOutcome::Deliver {
                op: original_op,
                response: Err(PortError::Io("cancelled".to_owned())),
            };
        }
        let sub_resp = match response {
            Ok(r) => r,
            Err(err) => {
                return InboundTransparencyOutcome::Deliver {
                    op: original_op,
                    response: Err(err),
                };
            }
        };
        let step = {
            let mut storage = HostStoragePort::new(host);
            followup.machine.advance(&mut storage, &sub_resp)
        };
        self.apply_verify_step(host, original_op, followup.original_response, step, effects)
    }

    fn apply_verify_step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        original_op: PendingHttpOp,
        original_response: HttpResponse,
        step: Result<WireVerifyStep, SyncError>,
        effects: &mut Vec<HostEffect>,
    ) -> InboundTransparencyOutcome {
        match step {
            Ok(WireVerifyStep::NotRequired) => InboundTransparencyOutcome::Deliver {
                op: original_op,
                response: Ok(original_response),
            },
            Ok(WireVerifyStep::Complete {
                verified,
                obligation,
                overflow_coords,
            }) => {
                self.record_verified_transparency_coords(&obligation, &verified, &overflow_coords);
                InboundTransparencyOutcome::Deliver {
                    op: original_op,
                    response: Ok(original_response),
                }
            }
            Ok(WireVerifyStep::NeedFollowup { request, machine }) => {
                let request_id = self.driver.alloc_request_id();
                let followup = TransparencyFollowupOpState {
                    request_id,
                    original_op: Box::new(original_op),
                    original_response,
                    machine,
                };
                self.driver.transition(
                    DriverEvent::StartHttp(PendingHttpOp::TransparencyFollowup(Box::new(followup))),
                    effects,
                );
                effects.push(HostEffect::SendHttp {
                    request_id,
                    request,
                });
                InboundTransparencyOutcome::FollowupScheduled
            }
            Err(err) => InboundTransparencyOutcome::Failed(
                self.fail_http_op_with_transparency_error(host, original_op, err, effects),
            ),
        }
    }

    pub(crate) fn fail_http_op_with_transparency_error<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: PendingHttpOp,
        err: SyncError,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let now_ms = host.now_ms();
        if matches!(err, SyncError::TransparencySecurityViolation { .. }) {
            effects.push(HostEffect::InvalidateSlices {
                slice_keys: vec!["system-monitor".to_owned()],
            });
        }
        match op.into_inner() {
            PendingHttpOp::ParentLanePage(page) => {
                self.fail_parent_page_state(host, &page, now_ms, &err, effects);
                None
            }
            PendingHttpOp::DocumentLanePage(page) => {
                self.fail_document_lanes(host, &page.lanes, now_ms, &err);
                None
            }
            PendingHttpOp::IntentReplay(op) => {
                self.fail_intent_replay(&op, now_ms, &err, effects);
                None
            }
            PendingHttpOp::DocumentSync(op) => {
                self.fail_shown_lane(&op.admitted_key, op.admitted_token, now_ms, &err, effects);
                None
            }
            PendingHttpOp::AttachmentSync(op) => {
                self.fail_shown_lane(&op.admitted_key, op.admitted_token, now_ms, &err, effects);
                None
            }
            PendingHttpOp::SignedRead(mut op) => {
                let done = op.machine.take_outcome();
                self.pass_on_signed_read(host, now_ms, &done, effects);
                self.fail_live_lane(&op.admitted_key, op.admitted_token, now_ms, &err);
                None
            }
            PendingHttpOp::RemoteWorkflow(wf) => {
                self.fail_remote_workflow_transparency(host, *wf, err, now_ms, effects)
            }
            PendingHttpOp::RefreshOrganizationMemberships { .. }
            | PendingHttpOp::MintWsTicket { .. }
            | PendingHttpOp::Logout { .. }
            | PendingHttpOp::TransparencyFollowup(_) => None,
        }
    }

    fn fail_remote_workflow_transparency<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        wf: RemoteWorkflowOpState,
        err: SyncError,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let workflow_id = Some(wf.workflow_id());
        let failure = if matches!(err, SyncError::TransparencySecurityViolation { .. }) {
            RenewalFailure::Final
        } else {
            RenewalFailure::Temporary
        };
        if self.session_renewal.in_flight_workflow_id() == workflow_id {
            self.session_renewal
                .apply(SessionEvent::Failed { failure, now_ms });
            return None;
        }
        if self.enrollment_retry.in_flight_workflow_id() == workflow_id {
            self.enrollment_retry
                .apply(EnrollmentRetryEvent::Failed { failure, now_ms });
            return None;
        }
        if self.personal_org_rotation.in_flight_workflow_id() == workflow_id {
            self.personal_org_rotation
                .apply(PersonalOrgRotationEvent::Failed { failure, now_ms });
            return None;
        }
        let is_shared_rotation = self.shared_org_rotation.in_flight_workflow_id() == workflow_id;
        let result = match wf {
            RemoteWorkflowOpState::Tape(st) => {
                clean_up_unfinished_run(host, &st.run, effects);
                let committed = st.pending_request_mutating
                    || self.clear_prefetched_doc_caches_if_committed(&st.run.completed);
                let payload = encode_sync_error_payload(&err, committed);
                Some(self.finish_tape_workflow(host, &st, false, payload, &[], effects))
            }
            RemoteWorkflowOpState::Answered(st) => {
                let payload = encode_sync_error_payload(&err, st.server_may_have_committed());
                Some(self.sensitive_workflow_results.finalize_result(
                    || self.driver.alloc_request_id(),
                    RemoteResultMeta {
                        kind: st.workflow.spec.workflow_kind(),
                        operation: st.workflow.spec.operation_name(),
                        workflow_id: Some(st.workflow_id),
                        claim_token_digest: None,
                    },
                    false,
                    payload,
                ))
            }
            RemoteWorkflowOpState::VerifiedRead(st) => Some(st.workflow.names.finished(
                Some(st.workflow_id),
                Err(err),
                effects,
            )),
            RemoteWorkflowOpState::PolicyHistorySlot(st) => {
                let _ = self.drop_remote_workflow_removing_effects(st.workflow_id, effects);
                self.parallel_policy_reads
                    .remove(&st.workflow_id)
                    .map(|p| p.names.finished(Some(st.workflow_id), Err(err), effects))
            }
            RemoteWorkflowOpState::OrgReadModel(st) => {
                if st.background {
                    self.org_read_model_syncs.clear_resting(&st.organization_id);
                    None
                } else {
                    Some(encode_remote_workflow_result(
                        "remoteOrgWorkflow",
                        "syncReadModel",
                        Some(st.workflow_id),
                        false,
                        encode_sync_error_payload(&err, false),
                    ))
                }
            }
            RemoteWorkflowOpState::SteppedRead(st) => Some(encode_remote_workflow_result(
                "remoteContainerMutation",
                st.read.operation().wire_name(),
                Some(st.workflow_id),
                false,
                encode_sync_error_payload(&err, false),
            )),
            RemoteWorkflowOpState::RecoverDetachedAttachments(st) => {
                Some(encode_remote_workflow_result(
                    "remoteContainerMutation",
                    "recoverDetachedAttachments",
                    Some(st.workflow_id),
                    false,
                    encode_sync_error_payload(&err, false),
                ))
            }
            RemoteWorkflowOpState::OrganizationCheck(st) => {
                self.fail_organization_check_transparency(&st, now_ms);
                None
            }
        };
        if is_shared_rotation && let Some(ref res) = result {
            self.finish_shared_org_rotation_result_pub(res, now_ms, effects);
        }
        result
    }
}
