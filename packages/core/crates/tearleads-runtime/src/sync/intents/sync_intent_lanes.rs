//! Tape-driven local-intent replay lane (`container.create`, `container.move`,
//! `document.placement`) for [`super::sync_runtime::WasmSyncRuntime`].

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_engine::json_obj;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::AdmittedLane;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use zeroize::Zeroizing;

use crate::cmd_errors::repo_err;
use crate::documents::commands_documents::has_durable_attachment_work;
use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::remote::remote_secrets::apply_held_citations_delta;
use crate::remote::remote_tape::{
    MAX_REMOTE_WORKFLOW_STEPS, RecordedHttpStep, RemoteStepOutcome, http_request_digest,
    is_mutating_http_request,
};
use crate::remote::remote_tape_transparency::{
    finish_intent_tape_phase, run_in_transparency_savepoint, settle_rolled_back_taped_violations,
};
use crate::sync::intents::sync_intent_eligible::{
    apply_placement_doc_projection_snapshot, record_intent_keying_incident,
    record_pre_post_intent_markers, snapshot_placement_doc_projection,
};
pub(crate) use crate::sync::intents::sync_intent_roots::ReplayWorkItem;
use crate::sync::intents::sync_intent_select::{
    IntentReplayCtx, ReplayFollowup, SelectedIntent, dispatch_intent_replay_lane,
    select_next_eligible_intent,
};
use crate::sync::sync_effects::{IntentReplayOpState, PendingHttpOp, StepHttpPort};
use crate::sync::sync_lanes::LaneStartOutcome;
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::{DriverEvent, IntentReplayWaitState};
use crate::sync::sync_step_lanes::push_refusal_effect;

pub(crate) const INTENT_REPLAY_SLICES: [&str; 6] = [
    "explorer",
    "favorites",
    "document-session",
    "contacts",
    "sync-queues",
    "system-monitor",
];

fn intent_replay_error(err: &SyncError) -> RemoteStepOutcome {
    RemoteStepOutcome::Finished {
        ok: false,
        payload: json_obj! { "error": err.to_string() },
        invalidate_slices: Vec::new(),
    }
}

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
            self.intent_replay_wait = IntentReplayWaitState::WaitingCredentials;
            self.engine.settle_lane(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        }
        self.intent_replay_wait = IntentReplayWaitState::Idle;

        let now_iso = format_epoch_ms_iso(now_ms);
        self.release_abandoned_births(host, now_ms, effects)
            .map_err(repo_err)?;
        let selected = select_next_eligible_intent(self, host).map_err(repo_err)?;
        let work = match selected {
            SelectedIntent::Run(work) => *work,
            SelectedIntent::RunAgain { work, parent_id } => {
                if parent_id.is_some() {
                    self.engine.request_container_crawl(parent_id);
                }
                *work
            }
            SelectedIntent::WaitParentListing {
                parent_id,
                cooldown_retry_at,
            } => {
                self.intent_replay_wait = IntentReplayWaitState::WaitingParentListing;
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

        self.follow_announcements();
        let mut storage = HostStoragePort::new(host);
        let initial_create_adopt_hydrated = match &work {
            ReplayWorkItem::Intent(intent) if intent.lane == LocalIntentLane::ContainerCreate => {
                get_container(&mut storage, &intent.subject_id)
                    .map_err(repo_err)?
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
            recite_snapshots: Vec::new(),
            transparency_snapshots: Vec::new(),
            pending_request_digest: [0_u8; 32],
            pending_request_mutating: false,
            initial_held_citations: Box::new(self.engine.held_citations_mut().clone()),
            initial_doc_projection_cache,
            initial_cache_eviction_epoch,
            initial_create_adopt_hydrated,
            initial_hinted_user_key_epochs: self.hinted_user_key_epochs.clone(),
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
            answered_at_ms: host.now_ms(),
        });
        if op.completed.len() > MAX_REMOTE_WORKFLOW_STEPS {
            let err =
                SyncError::Protocol("local intent replay exceeded HTTP step limit".to_owned());
            self.fail_intent_replay(&op, host.now_ms(), &err, effects);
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
        let (outcome, replay_err) = self.run_intent_replay_tape_step(host, &mut op);
        match outcome {
            RemoteStepOutcome::Yield(request) => {
                let mut storage = HostStoragePort::new(host);
                let cfg = self.engine.config();
                if let Err(err) = record_pre_post_intent_markers(
                    &mut storage,
                    &cfg.api_origin,
                    &cfg.app_kind,
                    &op.work,
                    &request,
                    &op.now_iso,
                ) {
                    self.fail_intent_replay(&op, host.now_ms(), &err, effects);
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
                self.emit_send_http(host, request_id, request, effects);
                LaneStartOutcome::PendingHttp
            }
            RemoteStepOutcome::Diverged { message, .. } => {
                let err = SyncError::Protocol(message);
                self.fail_intent_replay(&op, host.now_ms(), &err, effects);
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
                    let err = replay_err.unwrap_or_else(|| {
                        crate::remote::remote_tape_codec::decode_savepoint_error_payload(
                            &payload,
                            "local intent replay failed",
                        )
                    });
                    let now_ms = host.now_ms();
                    if self.put_off_listed_root(&op.work, &err, now_ms) {
                        self.finish_intent_replay_lane(host, &op, ReplayFollowup::Normal, effects);
                    } else {
                        self.fail_intent_replay(&op, now_ms, &err, effects);
                    }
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
        if let Err(err) = self.note_refused_root(host, &op.work, payload, &op.now_iso) {
            self.engine
                .record_lane_failure("local_intents:refused_root", &err);
        }
        self.failed_tries.forget(&op.work);
        if let ReplayWorkItem::VerifyOrganizationRoot { root_id, .. } = &op.work {
            self.clear_adoption_retry_for(root_id);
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
            Some("parked" | "settled" | "superseded" | "create_conflict" | "create_held")
        ) {
            self.enqueue_owed_document_lanes(host);
        }
        if let Some(slot_parent) = payload.get("slotTakenParentId").and_then(Value::as_str) {
            self.intent_replay_wait = IntentReplayWaitState::WaitingParentListing;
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

    fn run_intent_replay_tape_step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &mut IntentReplayOpState,
    ) -> (RemoteStepOutcome, Option<SyncError>) {
        let completed_in = std::mem::take(&mut op.completed);
        let mut storage = HostStoragePort::new(host);
        let clock = FixedClock(op.now_ms);
        let api_origin = self.engine.config().api_origin.clone();
        let app_kind = self.engine.config().app_kind.clone();
        let session_snapshot = self.engine.session().cloned();
        let Some(mut scratch_exec) = self.executor.clone() else {
            return (
                RemoteStepOutcome::Finished {
                    ok: false,
                    payload: json_obj! { "error": "sync credentials cleared while replaying intent" },
                    invalidate_slices: Vec::new(),
                },
                None,
            );
        };
        apply_placement_doc_projection_snapshot(
            &mut scratch_exec,
            op.initial_doc_projection_cache.as_ref(),
            op.initial_cache_eviction_epoch,
        );
        scratch_exec.replace_hinted_user_key_epochs(op.initial_hinted_user_key_epochs.clone());
        let may_have_committed =
            crate::remote::remote_tape::steps_may_have_committed(&completed_in);
        let transparency_manifest = self.transparency_manifest().cloned();
        let has_manifest = transparency_manifest.is_some();
        let mut http = StepHttpPort::tape_with_snapshots(
            completed_in,
            std::mem::take(&mut op.recite_snapshots),
            std::mem::take(&mut op.transparency_snapshots),
        );
        let mut rng = HostRng::with_tape(host, &mut op.rng_tape);
        let mut scratch_held = (*op.initial_held_citations).clone();
        let mut committed_held: Option<HeldProjectionCitations> = None;
        let mut replay_err: Option<SyncError> = None;

        let outcome = run_in_transparency_savepoint(
            &mut storage,
            true,
            may_have_committed,
            has_manifest,
            |tx| {
                let mut client = match SyncHttpClient::new(&api_origin, &mut http, &clock) {
                    Ok(c) => c,
                    Err(err) => return intent_replay_error(&err),
                };
                client.set_transparency_manifest(transparency_manifest.clone());
                client.merge_transparency_coords(scratch_exec.verified_transparency_coords());
                if let Some(ref s) = session_snapshot
                    && let Err(err) = client.set_session(s.clone())
                {
                    return intent_replay_error(&err);
                }
                let mut replay_ctx = IntentReplayCtx {
                    exec: &mut scratch_exec,
                    tx,
                    client: &mut client,
                    rng: &mut rng,
                    held: &mut scratch_held,
                    now_iso: &op.now_iso,
                };
                let res = dispatch_intent_replay_lane(
                    &mut replay_ctx,
                    &app_kind,
                    &op.work,
                    op.initial_create_adopt_hydrated,
                );
                drop(client);
                let (returned_steps, returned_recite, returned_transparency, phase) =
                    http.into_tape_parts_with_snapshots();
                op.completed = returned_steps;
                op.recite_snapshots = returned_recite;
                op.transparency_snapshots = returned_transparency;
                finish_intent_tape_phase(
                    phase,
                    res,
                    scratch_held,
                    &mut committed_held,
                    &mut replay_err,
                )
            },
        );
        settle_rolled_back_taped_violations(
            &mut storage,
            &api_origin,
            "local_intents.replay",
            &op.now_iso,
            matches!(outcome, RemoteStepOutcome::Finished { ok: true, .. }),
            &mut op.transparency_snapshots,
            replay_err.as_mut(),
        );
        if let Some(err) = &replay_err {
            record_intent_keying_incident(&mut storage, &api_origin, &op.work, err, &op.now_iso);
        }
        if matches!(outcome, RemoteStepOutcome::Finished { ok: true, .. })
            && let Some(new_held) = committed_held
        {
            self.commit_intent_replay_executor(op, scratch_exec, new_held);
        }
        (outcome, replay_err)
    }

    fn commit_intent_replay_executor(
        &mut self,
        op: &IntentReplayOpState,
        mut exec: tearleads_engine::sync::executor::DefaultSyncLaneExecutor,
        held: HeldProjectionCitations,
    ) {
        apply_held_citations_delta(
            self.engine.held_citations_mut(),
            &op.initial_held_citations,
            held,
        );
        exec.set_replay_eviction_since(None);
        exec.replay_evictions_since(op.initial_cache_eviction_epoch);
        exec.note_trust_commit();
        exec.merge_transparency_coords(&self.verified_transparency_coords);
        exec.replace_hinted_user_key_epochs(self.hinted_user_key_epochs.clone());
        self.executor = Some(exec);
    }
}
