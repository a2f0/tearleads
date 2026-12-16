//! Tape-driven local-intent replay lane (`container.create`, `container.move`,
//! `document.placement`) for [`super::sync_runtime::WasmSyncRuntime`].

use serde_json::{Value, json};
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intents::LocalIntentRecord;
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::{AdmittedLane, SyncEngine};
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use zeroize::Zeroizing;

use crate::commands_documents::has_durable_attachment_work;
use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::remote_tape::{
    MAX_REMOTE_WORKFLOW_STEPS, RecordedHttpStep, RemoteStepOutcome, http_request_digest,
    is_mutating_http_request, run_in_remote_savepoint,
};
use crate::sync_effects::{IntentReplayOpState, PendingHttpOp, StepHttpPort, TapePhase};
use crate::sync_intent_eligible::{
    enqueue_owed_document_lanes, record_create_target_if_posting_document,
    record_intent_keying_incident,
};
use crate::sync_intent_select::{
    SelectedIntent, dispatch_intent_replay_lane, select_next_eligible_intent,
};
use crate::sync_lanes::LaneStartOutcome;
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;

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

pub(crate) fn select_local_document_create<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
) -> Result<Option<ReplayWorkItem>, SyncError> {
    let app_kind = &engine.config().app_kind;
    let res = storage.exec(&SqlQuery {
        sql: concat!(
            r#"SELECT d.local_id, COALESCE(NULLIF(p.container_id, ''), ("#,
            r#"SELECT l.container_id FROM "document_container_projection" l "#,
            r#"WHERE l.document_id = d.local_id ORDER BY l.updated_at ASC, l.container_id ASC LIMIT 1"#,
            r#")) AS container_id FROM "documents" d "#,
            r#"LEFT JOIN "document_projection" p ON p.local_id = d.local_id "#,
            r#"WHERE d.app_kind = ?1 AND d.document_id IS NULL "#,
            r#"AND d.sync_failure_code IS NULL AND d.sync_failure_message IS NULL "#,
            r#"AND (EXISTS (SELECT 1 FROM "document_history_updates" u "#,
            r#"WHERE u.app_kind = d.app_kind AND u.local_id = d.local_id AND u.update_id IS NOT NULL) "#,
            r#"OR NOT EXISTS (SELECT 1 FROM "document_history_updates" u "#,
            r#"WHERE u.app_kind = d.app_kind AND u.local_id = d.local_id)) "#,
            r#"ORDER BY d.updated_at ASC, d.local_id ASC LIMIT 256"#,
        )
        .to_owned(),
        bindings: vec![SqlValue::Text(app_kind.clone())],
    })?;
    for row in &res.rows {
        let Some(SqlValue::Text(local_id)) = row.columns.get("local_id") else {
            continue;
        };
        let Some(SqlValue::Text(container_id)) = row.columns.get("container_id") else {
            continue;
        };
        if container_id.is_empty() {
            continue;
        }
        let Some(ctr) = get_container(storage, container_id)? else {
            continue;
        };
        if ctr.server_created_at.is_none()
            || engine.is_organization_sync_blocked(&ctr.organization_id)
        {
            continue;
        }
        let frozen_seed =
            tearleads_engine::sync::document_push::snapshot_initial_seed_for_local_doc(
                storage, app_kind, local_id,
            )?;
        return Ok(Some(ReplayWorkItem::CreateLocalDocument {
            local_id: local_id.clone(),
            container_id: container_id.clone(),
            frozen_seed,
        }));
    }
    Ok(None)
}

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
        let selected =
            select_next_eligible_intent(self, host).map_err(crate::cmd_errors::repo_err)?;
        let work = match selected {
            SelectedIntent::Run(work) => *work,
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
            work,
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
            &op.work,
            op.now_ms,
            &op.now_iso,
            &op.initial_held_citations,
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
                    let msg = payload
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("local intent replay failed");
                    if let ReplayWorkItem::CreateLocalDocument { local_id, .. } = &op.work
                        && msg.contains(
                            "Document create conflict belongs to another container or organization",
                        )
                    {
                        let app_kind = self.engine.config().app_kind.clone();
                        let mut storage = HostStoragePort::new(host);
                        let _ = tearleads_client::repos::documents::set_document_sync_failure(
                            &mut storage,
                            &app_kind,
                            local_id,
                            &tearleads_client::repos::documents::DocumentSyncFailure::Failed {
                                code: None,
                                message:
                                    "Document create conflict belongs to another container or organization"
                                        .to_owned(),
                                attempted_at: op.now_iso.clone(),
                            },
                            &op.now_iso,
                        );
                    }
                    let err = SyncError::Protocol(msg.to_owned());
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
            Some("parked" | "settled")
        ) {
            enqueue_owed_document_lanes(&mut self.engine, &mut HostStoragePort::new(host));
        }
        if let Some(slot_parent) = payload.get("slotTakenParentId").and_then(Value::as_str) {
            self.intent_replay_wait =
                crate::sync_state::IntentReplayWaitState::WaitingParentListing;
            self.engine
                .request_container_crawl(Some(slot_parent.to_owned()));
        }
        self.engine
            .scheduler_mut()
            .settle_success(&op.admitted_key, op.admitted_token);
        self.engine.record_lane_refusal(&op.admitted_key, None);
        if payload.get("crawlDocumentContainerId").is_none()
            && let Ok(SelectedIntent::Run(_)) = select_next_eligible_intent(self, host)
        {
            self.engine.request_local_intents_replay();
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_intent_replay_tape_step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        work: &ReplayWorkItem,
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
        let app_kind = self.engine.config().app_kind.clone();
        let session_snapshot = self.engine.session().cloned();
        let Some(mut scratch_exec) = self.executor.clone() else {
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
        let mut captured_keying_err: Option<SyncError> = None;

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
                        if matches!(err, SyncError::Keying(_)) {
                            captured_keying_err = Some(err);
                        }
                        RemoteStepOutcome::Finished {
                            ok: false,
                            payload: json!({ "error": msg }),
                            invalidate_slices: Vec::new(),
                        }
                    }
                },
            }
        });
        if let Some(ref err) = captured_keying_err {
            record_intent_keying_incident(&mut storage, &api_origin, work, err, now_iso);
        }
        if let Some(new_held) = committed_held {
            *self.engine.held_citations_mut() = new_held;
            self.executor = Some(scratch_exec);
        }
        outcome
    }
}
