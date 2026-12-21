//! Tape-driven local-intent replay lane (`container.create`, `container.move`,
//! `document.placement`) for [`super::sync_runtime::WasmSyncRuntime`].

use serde_json::{Value, json};
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord};
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::AdmittedLane;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use zeroize::Zeroizing;

use crate::commands_documents::has_durable_attachment_work;
use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::remote_secrets::apply_held_citations_delta;
use crate::remote_tape::{
    MAX_REMOTE_WORKFLOW_STEPS, RecordedHttpStep, RemoteStepOutcome, http_request_digest,
    is_mutating_http_request, run_in_remote_savepoint,
};
use crate::sync_effects::{IntentReplayOpState, PendingHttpOp, StepHttpPort, TapePhase};
use crate::sync_intent_eligible::{
    apply_placement_doc_projection_snapshot, record_create_target_if_posting_document,
    record_intent_keying_incident, snapshot_placement_doc_projection,
};
use crate::sync_intent_select::{
    ReplayFollowup, SelectedIntent, dispatch_intent_replay_lane, select_next_eligible_intent,
};
use crate::sync_lanes::LaneStartOutcome;
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;
use crate::sync_step_lanes::push_refusal_effect;

/// Work item executed on the structural `LocalIntents` replay lane.
#[derive(Debug)]
pub(crate) enum ReplayWorkItem {
    ReconcileLocalRoot {
        local_root_id: String,
        remote_root_id: String,
        remote_org_id: String,
    },
    ReconcileLocalSystemContainer {
        local_container_id: String,
        remote_container_id: String,
        remote_root_id: String,
        remote_org_id: String,
        system_slot: String,
    },
    Intent(Box<LocalIntentRecord>),
    CreateLocalDocument {
        local_id: String,
        container_id: String,
        frozen_seed: Option<tearleads_engine::sync::document_push::FrozenInitialSeed>,
    },
}

pub(crate) const INTENT_REPLAY_SLICES: [&str; 6] = [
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
            self.engine.settle_lane(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        }
        if self.executor.is_none() {
            self.intent_replay_wait = crate::sync_state::IntentReplayWaitState::WaitingCredentials;
            self.engine.settle_lane(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        }
        self.intent_replay_wait = crate::sync_state::IntentReplayWaitState::Idle;

        let now_iso = format_epoch_ms_iso(now_ms);
        self.release_abandoned_births(host, now_ms, effects)
            .map_err(crate::cmd_errors::repo_err)?;
        let selected =
            select_next_eligible_intent(self, host).map_err(crate::cmd_errors::repo_err)?;
        let work = match selected {
            SelectedIntent::Run(work) => *work,
            SelectedIntent::WaitParentListing {
                parent_id,
                cooldown_retry_at,
            } => {
                self.intent_replay_wait =
                    crate::sync_state::IntentReplayWaitState::WaitingParentListing;
                self.engine.request_container_crawl(Some(parent_id));
                self.engine.settle_lane(&admitted.key, admitted.token);
                if let Some(retry_at_ms) = cooldown_retry_at {
                    self.engine.request_local_intents_replay_after(retry_at_ms);
                }
                return Ok(LaneStartOutcome::Settled);
            }
            SelectedIntent::RetryCooldown { retry_at_ms } => {
                self.engine.settle_lane(&admitted.key, admitted.token);
                self.engine.request_local_intents_replay_after(retry_at_ms);
                return Ok(LaneStartOutcome::Settled);
            }
            SelectedIntent::None => {
                self.engine.settle_lane(&admitted.key, admitted.token);
                return Ok(LaneStartOutcome::Settled);
            }
        };

        let mut storage = HostStoragePort::new(host);
        let initial_create_adopt_hydrated = match &work {
            ReplayWorkItem::Intent(intent) if intent.lane == LocalIntentLane::ContainerCreate => {
                get_container(&mut storage, &intent.subject_id)
                    .map_err(crate::cmd_errors::repo_err)?
                    .is_some_and(|ctr| ctr.server_created_at.is_some())
            }
            _ => false,
        };
        let initial_doc_projection_cache =
            snapshot_placement_doc_projection(self.executor.as_mut(), &mut storage, &work);
        let initial_cache_eviction_epoch = self.executor.as_ref().map_or(
            0,
            tearleads_engine::sync::executor::DefaultSyncLaneExecutor::cache_eviction_epoch,
        );
        let op = IntentReplayOpState {
            request_id: 0,
            admitted_key: admitted.key.clone(),
            admitted_token: admitted.token,
            work,
            now_ms,
            now_iso,
            completed: Vec::new(),
            rng_tape: Zeroizing::new(Vec::new()),
            pending_request_digest: [0_u8; 32],
            pending_request_mutating: false,
            initial_held_citations: Box::new(self.engine.held_citations_mut().clone()),
            initial_doc_projection_cache,
            initial_cache_eviction_epoch,
            initial_create_adopt_hydrated,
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
        let (outcome, replay_err) = self.run_intent_replay_tape_step(
            host,
            &op.work,
            op.now_ms,
            &op.now_iso,
            &op.initial_held_citations,
            op.initial_doc_projection_cache.as_ref(),
            op.initial_cache_eviction_epoch,
            op.initial_create_adopt_hydrated,
            completed_before,
            &mut op.completed,
            &mut op.rng_tape,
        );
        match outcome {
            RemoteStepOutcome::Yield(request) => {
                let mut storage = HostStoragePort::new(host);
                if let Err(repo_err) = record_create_target_if_posting_document(
                    &mut storage,
                    &self.engine.config().app_kind,
                    &op.work,
                    &request,
                ) {
                    let err = SyncError::from(repo_err);
                    self.fail_live_lane(&op.admitted_key, op.admitted_token, host.now_ms(), &err);
                    return LaneStartOutcome::Settled;
                }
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
                    self.apply_intent_replay_success(
                        host,
                        &op,
                        &payload,
                        &invalidate_slices,
                        effects,
                    );
                } else {
                    if let Some(err) = replay_err.as_ref() {
                        push_refusal_effect(err, effects);
                        if self.put_refused_move_aside(host, &op, err, effects) {
                            return LaneStartOutcome::Settled;
                        }
                    }
                    let msg = payload
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("local intent replay failed");
                    let err = replay_err.unwrap_or_else(|| SyncError::Protocol(msg.to_owned()));
                    self.fail_live_lane(&op.admitted_key, op.admitted_token, host.now_ms(), &err);
                }
                LaneStartOutcome::Settled
            }
        }
    }

    fn apply_intent_replay_success<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &IntentReplayOpState,
        payload: &Value,
        invalidate_slices: &[&str],
        effects: &mut Vec<HostEffect>,
    ) {
        if let Some(rejected) = payload
            .get("rejectedTargetId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            self.rejected_reconcile_targets.insert(rejected.to_owned());
        }
        if matches!(
            op.work,
            ReplayWorkItem::ReconcileLocalRoot { .. }
                | ReplayWorkItem::ReconcileLocalSystemContainer { .. }
        ) {
            self.primary_doc_cache_dirty = true;
        }
        if !invalidate_slices.is_empty() {
            effects.push(HostEffect::InvalidateSlices {
                slice_keys: invalidate_slices.iter().map(|&s| s.to_owned()).collect(),
            });
        }
        if payload.get("outcome").and_then(Value::as_str) == Some("retry_backoff") {
            if let ReplayWorkItem::Intent(ref intent) = op.work {
                let _ = self.record_adoption_retry_backoff(&intent.subject_id, host.now_ms());
            }
            self.finish_intent_replay_lane(host, op, ReplayFollowup::AdoptionRefused, effects);
            return;
        }
        if let ReplayWorkItem::Intent(ref intent) = op.work {
            self.forget_refused_try(intent);
        }
        if let (Some(cid), Some(meta_id)) = (
            payload.get("metadataContainerId").and_then(Value::as_str),
            payload.get("metadataDocumentId").and_then(Value::as_str),
        ) {
            self.engine
                .request_metadata_document_sync(cid.to_owned(), meta_id.to_owned());
        }
        if let (Some(lid), Some(did)) = (
            payload
                .get("createdDocumentLocalId")
                .and_then(Value::as_str),
            payload.get("createdDocumentId").and_then(Value::as_str),
        ) {
            if payload
                .get("createdDocumentNeedsSync")
                .and_then(Value::as_bool)
                != Some(false)
            {
                self.engine
                    .request_document_sync(lid.to_owned(), did.to_owned());
            }
            let app_kind = self.engine.config().app_kind.clone();
            let mut storage = HostStoragePort::new(host);
            if has_durable_attachment_work(&mut storage, &app_kind, lid, did, &[]) {
                self.engine
                    .request_attachment_sync(lid.to_owned(), did.to_owned());
            }
        }
        if let Some(crawl_cid) = payload
            .get("crawlDocumentContainerId")
            .and_then(Value::as_str)
        {
            self.engine
                .request_document_lane_crawl(crawl_cid.to_owned());
        }
        if matches!(
            payload.get("outcome").and_then(Value::as_str),
            Some("parked" | "settled" | "superseded" | "create_conflict")
        ) {
            self.enqueue_owed_document_lanes(host);
        }
        if let Some(slot_parent) = payload.get("slotTakenParentId").and_then(Value::as_str) {
            self.intent_replay_wait =
                crate::sync_state::IntentReplayWaitState::WaitingParentListing;
            self.engine
                .request_container_crawl(Some(slot_parent.to_owned()));
        }
        if let Some(crawl_parents) = payload
            .get("crawlParentContainerIds")
            .and_then(Value::as_array)
        {
            if !crawl_parents.is_empty()
                && let ReplayWorkItem::Intent(ref intent) = op.work
                && intent.lane == LocalIntentLane::ContainerCreate
            {
                self.pending_deleted_create_widening
                    .insert(intent.subject_id.clone());
            }
            for pid in crawl_parents.iter().filter_map(Value::as_str) {
                self.engine.request_container_crawl(Some(pid.to_owned()));
            }
        }
        if payload.get("crawlRoot").and_then(Value::as_bool) == Some(true) {
            self.engine.request_container_crawl(None);
        }
        let followup = if payload.get("crawlDocumentContainerId").is_some() {
            ReplayFollowup::AwaitDocCrawl
        } else {
            ReplayFollowup::Normal
        };
        self.finish_intent_replay_lane(host, op, followup, effects);
    }

    #[allow(clippy::too_many_arguments)]
    fn run_intent_replay_tape_step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        work: &ReplayWorkItem,
        now_ms: u64,
        now_iso: &str,
        initial_held: &HeldProjectionCitations,
        initial_doc_projection_cache: Option<&(String, Option<Value>)>,
        initial_cache_eviction_epoch: u64,
        initial_create_adopt_hydrated: bool,
        completed_in: Vec<RecordedHttpStep>,
        completed_out: &mut Vec<RecordedHttpStep>,
        rng_tape: &mut Zeroizing<Vec<u8>>,
    ) -> (RemoteStepOutcome, Option<SyncError>) {
        let mut storage = HostStoragePort::new(host);
        let clock = FixedClock(now_ms);
        let api_origin = self.engine.config().api_origin.clone();
        let app_kind = self.engine.config().app_kind.clone();
        let session_snapshot = self.engine.session().cloned();
        let Some(mut scratch_exec) = self.executor.clone() else {
            let outcome = RemoteStepOutcome::Finished {
                ok: false,
                payload: json!({ "error": "sync credentials cleared while replaying intent" }),
                invalidate_slices: Vec::new(),
            };
            return (outcome, None);
        };
        apply_placement_doc_projection_snapshot(
            &mut scratch_exec,
            initial_doc_projection_cache,
            initial_cache_eviction_epoch,
        );
        let mut http = StepHttpPort::tape(completed_in);
        let mut rng = HostRng::with_tape(host, rng_tape);
        let mut scratch_held = initial_held.clone();
        let mut committed_held: Option<HeldProjectionCitations> = None;
        let mut replay_err: Option<SyncError> = None;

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
                &mut scratch_exec,
                tx,
                &mut client,
                &mut rng,
                &mut scratch_held,
                &app_kind,
                work,
                initial_create_adopt_hydrated,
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
                    Err(err) => {
                        let msg = err.to_string();
                        replay_err = Some(err);
                        RemoteStepOutcome::Finished {
                            ok: false,
                            payload: json!({ "error": msg }),
                            invalidate_slices: Vec::new(),
                        }
                    }
                },
            }
        });
        if let Some(err @ SyncError::Keying(_)) = &replay_err {
            record_intent_keying_incident(&mut storage, &api_origin, work, err, now_iso);
        }
        if let Some(new_held) = committed_held {
            apply_held_citations_delta(self.engine.held_citations_mut(), initial_held, new_held);
            scratch_exec.set_replay_eviction_since(None);
            scratch_exec.replay_evictions_since(initial_cache_eviction_epoch);
            // The replayed mutations moved the checkpoints of what they changed.
            scratch_exec.note_trust_commit();
            self.executor = Some(scratch_exec);
        }
        (outcome, replay_err)
    }
}
