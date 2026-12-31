//! Runs the remote workflows that never replay a recorded request sequence:
//! local ones, and reads that share the engine with background sync.
//!
//! Such a workflow runs from the start each time. When it asks for something
//! nobody answered yet, its local writes are rolled back, the request goes out,
//! and it runs again with one more answer. An answer is found by the request it
//! belongs to, not by its position, so local state may change between two runs:
//! the workflow then asks for something else instead of diverging.

use std::cell::Cell;
use std::fmt;

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError, TransparencyTapeSnapshot};
use tearleads_client::sync::workflow_policy::WorkflowExecutionPolicy;
use tearleads_core::transparency::TransparencyTrustManifest;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::{DEFAULT_MAX_PREPARATION_ATTEMPTS, SessionContext};
use tearleads_engine::sync::http_preparation::is_preparation_pending;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use zeroize::Zeroizing;

use crate::auth::commands_remote_auth_login::AuthRuntimeScratch;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::org::commands_remote_org::OrgWorkflowSpec;
use crate::remote::commands_remote::RemoteTapeRawOutput;
use crate::remote::commands_remote_dispatch::{
    TapeDispatchPorts, TapeStepInput, dispatch_tape_spec,
};
use crate::remote::commands_remote_tape_step::record_workflow_keying_incident;
use crate::remote::remote_secrets::{RemoteResultMeta, encode_step_limit_result};
use crate::remote::remote_tape::{
    MAX_REMOTE_WORKFLOW_STEPS, RecordedHttpStep, RemoteStepOutcome, RemoteTapeSpec,
    RemoteWorkflowOpState, RemoteWorkflowStart, encode_diverged_result, encode_sync_error_payload,
    http_request_digest, is_mutating_http_request, push_invalidation_effect,
};
use crate::remote::remote_tape_transparency::{
    run_in_transparency_savepoint, settle_rolled_back_taped_violations,
};
use crate::sync::sync_effects::{PendingHttpOp, StepHttpPort};
use crate::sync::sync_runtime::WasmSyncRuntime;

/// One workflow and the answers it has so far.
pub(crate) struct AnsweredWorkflow {
    pub(crate) spec: RemoteTapeSpec,
    pub(crate) policy: WorkflowExecutionPolicy,
    session_user_id: Option<String>,
    claim_token_digest: Option<[u8; 32]>,
    now_ms: u64,
    now_iso: String,
    answers: Vec<RecordedHttpStep>,
    transparency_snapshots: Vec<TransparencyTapeSnapshot>,
    /// Randomness drawn so far, so that a run repeats the requests before it.
    rng_tape: Zeroizing<Vec<u8>>,
}

/// A workflow whose request is in flight.
pub(crate) struct AnsweredWorkflowOpState {
    pub(crate) workflow_id: u64,
    pub(crate) request_id: u64,
    pub(crate) workflow: AnsweredWorkflow,
    request_digest: [u8; 32],
    /// Whether the request changes server state.
    mutating: bool,
    preparation_attempts: u32,
}

impl fmt::Debug for AnsweredWorkflowOpState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AnsweredWorkflowOpState")
            .field("request_id", &self.request_id)
            .field("operation", &self.workflow.spec.operation_name())
            .field("answers", &self.workflow.answers.len())
            .finish_non_exhaustive()
    }
}

/// How often the next request will have gone out. Only a repeat of the request
/// that was `asked` carries the count on; another request starts a fresh one.
pub(crate) fn attempts_for(asked: [u8; 32], next: [u8; 32], attempts: u32) -> u32 {
    if next == asked { attempts } else { 1 }
}

enum AnsweredRun {
    Asks(HttpRequest),
    Finished(Value),
}

impl AnsweredWorkflow {
    fn server_may_have_committed(&self) -> bool {
        self.answers
            .iter()
            .any(RecordedHttpStep::server_may_have_committed)
    }

    fn keeps_rows(&self) -> bool {
        // A workflow that asked nothing learned nothing worth storing.
        !self.answers.is_empty()
            && matches!(
                self.policy,
                WorkflowExecutionPolicy::ForegroundConcurrent {
                    stores_rows: true,
                    ..
                }
            )
    }

    /// Puts `request` in flight. `preparation_attempts` counts how often the same
    /// request went out.
    fn ask(
        self,
        ids: (u64, u64),
        request: &HttpRequest,
        preparation_attempts: u32,
    ) -> RemoteWorkflowOpState {
        let (workflow_id, request_id) = ids;
        let st = AnsweredWorkflowOpState {
            workflow_id,
            request_id,
            workflow: self,
            request_digest: http_request_digest(request),
            mutating: is_mutating_http_request(request),
            preparation_attempts,
        };
        RemoteWorkflowOpState::Answered(Box::new(st))
    }
}

impl AnsweredWorkflowOpState {
    pub(crate) fn server_may_have_committed(&self) -> bool {
        self.mutating || self.workflow.server_may_have_committed()
    }

    /// Adds the answer to the workflow, and returns how often its next request will
    /// have gone out. A server that is still preparing leaves no answer, so the
    /// next run asks it the same again.
    fn add_answer(
        self,
        response: Result<HttpResponse, PortError>,
        now_ms: u64,
    ) -> (AnsweredWorkflow, u32) {
        let mut workflow = self.workflow;
        let pending = response.as_ref().is_ok_and(is_preparation_pending);
        if pending && !self.mutating && self.preparation_attempts < DEFAULT_MAX_PREPARATION_ATTEMPTS
        {
            return (workflow, self.preparation_attempts + 1);
        }
        workflow.answers.push(RecordedHttpStep {
            request_digest: self.request_digest,
            mutating: self.mutating,
            response,
            answered_at_ms: now_ms,
        });
        (workflow, 1)
    }
}

impl WasmSyncRuntime {
    /// Starts a local or concurrent workflow. It needs a slot only if it gets as
    /// far as a request.
    pub(crate) fn start_answered_workflow<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        start: RemoteWorkflowStart,
        policy: WorkflowExecutionPolicy,
    ) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
        let requires_session = policy.requires_session();
        self.ensure_remote_session(requires_session)?;
        let mut effects = Vec::new();
        let mut workflow = AnsweredWorkflow {
            spec: start.spec,
            policy,
            session_user_id: self.session_user_id(),
            claim_token_digest: start.claim_token_digest,
            now_ms: start.now_ms,
            now_iso: start.now_iso,
            answers: Vec::new(),
            transparency_snapshots: Vec::new(),
            rng_tape: Zeroizing::new(Vec::new()),
        };
        match self.run_answered_workflow(host, &mut workflow, None, &mut effects) {
            AnsweredRun::Finished(result) => Ok((effects, Some(result))),
            AnsweredRun::Asks(_) if policy.slot_class().is_none() => Err((
                "sync_error",
                "a local workflow asked for a request".to_owned(),
            )),
            AnsweredRun::Asks(request) => {
                let workflow_id = self.driver.alloc_request_id();
                let now_ms = workflow.now_ms;
                let op = workflow.ask((workflow_id, workflow_id), &request, 1);
                self.start_foreground_http(
                    host,
                    PendingHttpOp::RemoteWorkflow(Box::new(op)),
                    request,
                    now_ms,
                    &mut effects,
                )?;
                Ok((effects, None))
            }
        }
    }

    pub(crate) fn deliver_answered_workflow<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        st: AnsweredWorkflowOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let workflow_id = st.workflow_id;
        let spec = &st.workflow.spec;
        let (kind, operation) = (spec.workflow_kind(), spec.operation_name());
        if st.workflow.policy.requires_session()
            && self.session_user_id() != st.workflow.session_user_id
        {
            return Some(encode_diverged_result(
                kind,
                operation,
                Some(workflow_id),
                "remote workflow aborted because active session user changed mid-flight",
                st.server_may_have_committed(),
            ));
        }
        let asked = st.request_digest;
        let (mut workflow, attempts) = st.add_answer(response, host.now_ms());
        match self.run_answered_workflow(host, &mut workflow, Some(workflow_id), effects) {
            AnsweredRun::Finished(result) => Some(result),
            AnsweredRun::Asks(_) if workflow.answers.len() >= MAX_REMOTE_WORKFLOW_STEPS => Some(
                encode_step_limit_result(kind, operation, workflow_id, &workflow.answers),
            ),
            AnsweredRun::Asks(request) => {
                let request_id = self.driver.alloc_request_id();
                let attempts = attempts_for(asked, http_request_digest(&request), attempts);
                let op = workflow.ask((workflow_id, request_id), &request, attempts);
                self.schedule_remote_http(host, op, request, effects);
                None
            }
        }
    }

    fn run_answered_workflow<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        st: &mut AnsweredWorkflow,
        workflow_id: Option<u64>,
        effects: &mut Vec<HostEffect>,
    ) -> AnsweredRun {
        let (ok, payload, slices) = match self.run_once(host, st) {
            RemoteStepOutcome::Yield(request) => return AnsweredRun::Asks(request),
            RemoteStepOutcome::Finished {
                ok,
                payload,
                invalidate_slices,
            } => (ok, payload, invalidate_slices),
            // Only a tape can diverge.
            RemoteStepOutcome::Diverged { message, .. } => (
                false,
                encode_sync_error_payload(&SyncError::Protocol(message), false),
                Vec::new(),
            ),
        };
        push_invalidation_effect(effects, &slices);
        AnsweredRun::Finished(self.sensitive_workflow_results.finalize_result(
            || self.driver.alloc_request_id(),
            RemoteResultMeta {
                kind: st.spec.workflow_kind(),
                operation: st.spec.operation_name(),
                workflow_id,
                claim_token_digest: st.claim_token_digest,
            },
            ok,
            payload,
        ))
    }

    /// Runs the workflow with the answers it has.
    fn run_once<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        st: &mut AnsweredWorkflow,
    ) -> RemoteStepOutcome {
        let api_origin = self.engine.config().api_origin.clone();
        let session = self.engine.session().cloned();
        let mut auth_scratch = match &st.spec {
            RemoteTapeSpec::AuthWorkflow(spec) => Some(AuthRuntimeScratch::from_runtime(
                self,
                spec.uses_pairing_sessions(),
            )),
            _ => None,
        };
        let last_ok_body = st.answers.iter().rev().find_map(|answer| {
            let response = answer.response.as_ref().ok()?;
            Some(Zeroizing::new(response.body.clone()))
        });
        let mut refusal = None;
        let keeps_rows = st.keeps_rows();
        // Local work may unwrap keys with the installed credentials. A read gets
        // none, since nothing it changed in them would be kept.
        let mut executor = (st.policy == WorkflowExecutionPolicy::LocalOnly)
            .then(|| self.executor.clone())
            .flatten();
        let transparency_manifest = self.transparency_manifest().cloned();
        let input = AnswerInput {
            api_origin: &api_origin,
            session: session.as_ref(),
            transparency_manifest: transparency_manifest.as_ref(),
            last_ok_body: last_ok_body.as_deref().map(Vec::as_slice),
        };
        let mut storage = HostStoragePort::new(host);
        let mut outcome = run_in_transparency_savepoint(
            &mut storage,
            keeps_rows,
            crate::remote::remote_tape::steps_may_have_committed(&st.answers),
            transparency_manifest.is_some(),
            |tx| {
                evaluate(
                    host,
                    tx,
                    st,
                    &input,
                    executor.as_mut(),
                    auth_scratch.as_mut(),
                    &mut refusal,
                )
            },
        );
        settle_rolled_back_taped_violations(
            &mut storage,
            &api_origin,
            crate::remote::remote_operations::incident_operation(st.spec.operation_name()),
            &st.now_iso,
            keeps_rows && matches!(outcome, RemoteStepOutcome::Finished { ok: true, .. }),
            &mut st.transparency_snapshots,
            refusal.as_mut(),
        );
        if let Some(err) = &refusal {
            record_workflow_keying_incident(&mut storage, &api_origin, &st.spec, err, &st.now_iso);
        }
        if let RemoteStepOutcome::Finished {
            ok: true, payload, ..
        } = &mut outcome
        {
            if let Some(scratch) = auth_scratch {
                scratch
                    .commit_to_runtime(self, host.now_ms())
                    .apply_to_payload(payload);
            }
            if keeps_rows {
                self.note_trust_commit();
            }
            if matches!(
                &st.spec,
                RemoteTapeSpec::OrgWorkflow(spec)
                    if matches!(**spec, OrgWorkflowSpec::ListUserOrganizations)
            ) {
                self.on_list_user_organizations_committed(host, payload);
            }
        }
        outcome
    }
}

/// What one run reads besides its answers.
struct AnswerInput<'a> {
    api_origin: &'a str,
    session: Option<&'a SessionContext>,
    transparency_manifest: Option<&'a TransparencyTrustManifest>,
    last_ok_body: Option<&'a [u8]>,
}

/// Runs the workflow once. The error that it ends with is left in `refusal`: an incident is
/// written only after everything that the run wrote is taken back.
fn evaluate<H: EngineHostCallbacks>(
    host: &H,
    tx: &mut HostStoragePort<'_, H>,
    st: &mut AnsweredWorkflow,
    input: &AnswerInput<'_>,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    auth_scratch: Option<&mut AuthRuntimeScratch>,
    refusal: &mut Option<SyncError>,
) -> RemoteStepOutcome {
    let mut http = StepHttpPort::answered_with_transparency(
        std::mem::take(&mut st.answers),
        std::mem::take(&mut st.transparency_snapshots),
    );
    let mut rng = HostRng::with_tape(host, &mut st.rng_tape);
    let mut held = HeldProjectionCitations::default();
    let result = dispatch_tape_spec(
        &mut TapeDispatchPorts::new(tx, &mut http, FixedClock(st.now_ms), &mut rng, &mut held),
        input.api_origin,
        input.session,
        executor,
        auth_scratch,
        &TapeStepInput {
            spec: &st.spec,
            now_ms: st.now_ms,
            now_iso: &st.now_iso,
            transparency_manifest: input.transparency_manifest,
            initial_held: None,
            pinned: None,
            hinted_user_key_epochs: None,
            refused: Cell::default(),
            signed_in: Cell::new(false),
            removal_committed: Cell::new(false),
        },
        input.last_ok_body,
    );
    let (answers, transparency_snapshots, wanted) = http.into_answers_with_transparency();
    st.answers = answers;
    st.transparency_snapshots = transparency_snapshots;
    if let Some(request) = wanted {
        return RemoteStepOutcome::Yield(request);
    }
    match result {
        Ok((payload, invalidate_slices)) => RemoteStepOutcome::Finished {
            ok: true,
            payload,
            invalidate_slices,
        },
        Err(err) => {
            let payload = encode_sync_error_payload(&err, st.server_may_have_committed());
            *refusal = Some(err);
            RemoteStepOutcome::Finished {
                ok: false,
                payload,
                invalidate_slices: Vec::new(),
            }
        }
    }
}
