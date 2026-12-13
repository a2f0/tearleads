//! Tape-driven local-intent replay lane (`container.create`, `container.move`,
//! `document.placement`) for [`super::sync_runtime::WasmSyncRuntime`].

use serde_json::{Value, json};
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::intents::LocalIntentRecord;
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::AdmittedLane;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use zeroize::Zeroizing;

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::remote_tape::{
    MAX_REMOTE_WORKFLOW_STEPS, RecordedHttpStep, RemoteStepOutcome, http_request_digest,
    is_mutating_http_request, run_in_remote_savepoint,
};
use crate::sync_effects::{IntentReplayOpState, PendingHttpOp, StepHttpPort, TapePhase};
use crate::sync_intent_select::{
    SelectedIntent, dispatch_intent_replay_lane, select_next_eligible_intent,
};
use crate::sync_lanes::LaneStartOutcome;
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;

const INTENT_REPLAY_SLICES: [&str; 6] = [
    "explorer",
    "favorites",
    "document-session",
    "contacts",
    "sync-queues",
    "system-monitor",
];

impl WasmSyncRuntime {
    pub(crate) fn start_local_intents_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        admitted: &AdmittedLane,
        effects: &mut Vec<HostEffect>,
    ) -> Result<LaneStartOutcome, (&'static str, String)> {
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
        if self.executor.is_none() {
            self.intent_replay_wait = crate::sync_state::IntentReplayWaitState::WaitingCredentials;
            self.engine
                .scheduler_mut()
                .settle_success(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        }
        self.intent_replay_wait = crate::sync_state::IntentReplayWaitState::Idle;

        let now_iso = format_epoch_ms_iso(now_ms);
        let selected = select_next_eligible_intent(&self.engine, host)
            .map_err(|e| ("repo_error", e.to_string()))?;
        let intent = match selected {
            SelectedIntent::Run(intent) => *intent,
            SelectedIntent::WaitParentListing { parent_id } => {
                self.intent_replay_wait =
                    crate::sync_state::IntentReplayWaitState::WaitingParentListing;
                self.engine.request_container_crawl(Some(parent_id));
                self.engine
                    .scheduler_mut()
                    .settle_success(&admitted.key, admitted.token);
                return Ok(LaneStartOutcome::Settled);
            }
            SelectedIntent::None => {
                self.engine
                    .scheduler_mut()
                    .settle_success(&admitted.key, admitted.token);
                self.engine.record_lane_refusal(&admitted.key, None);
                return Ok(LaneStartOutcome::Settled);
            }
        };

        let op = IntentReplayOpState {
            request_id: 0,
            admitted_key: admitted.key.clone(),
            admitted_token: admitted.token,
            intent,
            now_ms,
            now_iso,
            completed: Vec::new(),
            rng_tape: Zeroizing::new(Vec::new()),
            pending_request_digest: [0_u8; 32],
            pending_request_mutating: false,
            initial_held_citations: Box::new(self.engine.held_citations_mut().clone()),
        };
        Ok(self.advance_intent_replay(host, op, effects))
    }

    pub(crate) fn finish_intent_replay<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut op: IntentReplayOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        op.completed.push(RecordedHttpStep {
            request_digest: op.pending_request_digest,
            mutating: op.pending_request_mutating,
            response,
        });
        if op.completed.len() > MAX_REMOTE_WORKFLOW_STEPS {
            let err =
                SyncError::Protocol("local intent replay exceeded HTTP step limit".to_owned());
            self.fail_live_lane(&op.admitted_key, op.admitted_token, host.now_ms(), &err);
            return;
        }
        let _ = self.advance_intent_replay(host, op, effects);
    }

    fn advance_intent_replay<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut op: IntentReplayOpState,
        effects: &mut Vec<HostEffect>,
    ) -> LaneStartOutcome {
        let completed_before = std::mem::take(&mut op.completed);
        let outcome = self.run_intent_replay_tape_step(
            host,
            &op.intent,
            op.now_ms,
            &op.now_iso,
            &op.initial_held_citations,
            completed_before,
            &mut op.completed,
            &mut op.rng_tape,
        );
        match outcome {
            RemoteStepOutcome::Yield(request) => {
                let request_id = self.driver.alloc_request_id();
                op.request_id = request_id;
                op.pending_request_digest = http_request_digest(&request);
                op.pending_request_mutating = is_mutating_http_request(&request);
                self.driver.transition(
                    DriverEvent::StartHttp(PendingHttpOp::IntentReplay(Box::new(op))),
                    effects,
                );
                effects.push(HostEffect::SendHttp {
                    request_id,
                    request,
                });
                LaneStartOutcome::PendingHttp
            }
            RemoteStepOutcome::Diverged { message, .. } => {
                let err = SyncError::Protocol(message);
                self.fail_live_lane(&op.admitted_key, op.admitted_token, host.now_ms(), &err);
                LaneStartOutcome::Settled
            }
            RemoteStepOutcome::Finished {
                ok,
                payload,
                invalidate_slices,
            } => {
                if ok {
                    if !invalidate_slices.is_empty() {
                        effects.push(HostEffect::InvalidateSlices {
                            slice_keys: invalidate_slices.iter().map(|&s| s.to_owned()).collect(),
                        });
                    }
                    if let (Some(cid), Some(meta_id)) = (
                        payload.get("metadataContainerId").and_then(Value::as_str),
                        payload.get("metadataDocumentId").and_then(Value::as_str),
                    ) {
                        self.engine
                            .request_metadata_document_sync(cid.to_owned(), meta_id.to_owned());
                    }
                    if let Some(slot_parent) =
                        payload.get("slotTakenParentId").and_then(Value::as_str)
                    {
                        self.intent_replay_wait =
                            crate::sync_state::IntentReplayWaitState::WaitingParentListing;
                        self.engine
                            .request_container_crawl(Some(slot_parent.to_owned()));
                    }
                    self.engine
                        .scheduler_mut()
                        .settle_success(&op.admitted_key, op.admitted_token);
                    self.engine.record_lane_refusal(&op.admitted_key, None);
                    if let Ok(SelectedIntent::Run(_)) =
                        select_next_eligible_intent(&self.engine, host)
                    {
                        self.engine.request_local_intents_replay();
                    }
                } else {
                    let msg = payload
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("local intent replay failed");
                    let err = SyncError::Protocol(msg.to_owned());
                    self.fail_live_lane(&op.admitted_key, op.admitted_token, host.now_ms(), &err);
                }
                LaneStartOutcome::Settled
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_intent_replay_tape_step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        intent: &LocalIntentRecord,
        now_ms: u64,
        now_iso: &str,
        initial_held: &HeldProjectionCitations,
        completed_in: Vec<RecordedHttpStep>,
        completed_out: &mut Vec<RecordedHttpStep>,
        rng_tape: &mut Zeroizing<Vec<u8>>,
    ) -> RemoteStepOutcome {
        let mut storage = HostStoragePort::new(host);
        let clock = FixedClock(now_ms);
        let api_origin = self.engine.config().api_origin.clone();
        let session_snapshot = self.engine.session().cloned();
        let Some(ref mut exec) = self.executor else {
            return RemoteStepOutcome::Finished {
                ok: false,
                payload: json!({ "error": "sync credentials cleared while replaying intent" }),
                invalidate_slices: Vec::new(),
            };
        };
        let mut http = StepHttpPort::tape(completed_in);
        let mut rng = HostRng::with_tape(host, rng_tape);
        let mut scratch_held = initial_held.clone();
        let mut committed_held: Option<HeldProjectionCitations> = None;

        let outcome = run_in_remote_savepoint(&mut storage, |tx| {
            let mut client = match SyncHttpClient::new(&api_origin, &mut http, &clock) {
                Ok(c) => c,
                Err(err) => {
                    return RemoteStepOutcome::Finished {
                        ok: false,
                        payload: json!({ "error": err.to_string() }),
                        invalidate_slices: Vec::new(),
                    };
                }
            };
            if let Some(ref s) = session_snapshot
                && let Err(err) = client.set_session(s.clone())
            {
                return RemoteStepOutcome::Finished {
                    ok: false,
                    payload: json!({ "error": err.to_string() }),
                    invalidate_slices: Vec::new(),
                };
            }
            let res = dispatch_intent_replay_lane(
                exec,
                tx,
                &mut client,
                &mut rng,
                &mut scratch_held,
                intent,
                now_iso,
            );
            drop(client);
            let (returned_steps, phase) = http.into_tape_parts();
            *completed_out = returned_steps;
            match phase {
                TapePhase::Captured(req) => RemoteStepOutcome::Yield(req),
                TapePhase::Diverged => RemoteStepOutcome::Diverged {
                    message: "local intent replay diverged after local state change".to_owned(),
                    server_may_have_committed: false,
                },
                TapePhase::Replaying { .. } => match res {
                    Ok(payload) => {
                        committed_held = Some(scratch_held);
                        RemoteStepOutcome::Finished {
                            ok: true,
                            payload,
                            invalidate_slices: INTENT_REPLAY_SLICES.to_vec(),
                        }
                    }
                    Err(err) => RemoteStepOutcome::Finished {
                        ok: false,
                        payload: json!({ "error": err.to_string() }),
                        invalidate_slices: Vec::new(),
                    },
                },
            }
        });
        if let Some(new_held) = committed_held {
            *self.engine.held_citations_mut() = new_held;
        }
        outcome
    }
}
