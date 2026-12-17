//! Command-bus entry points and `WasmSyncRuntime` step driver for remote
//! workflows (`remoteContainerMutation`, `remoteAuthWorkflow`,
//! `remoteOrgWorkflow`, `remoteRootAdmin`).

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::sync::workflow_policy::WorkflowExecutionPolicy;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::http::SyncHttpClient;
use zeroize::Zeroizing;

use crate::commands::{opt_str, req_str};
#[cfg(test)]
use crate::commands_remote_auth::parse_auth_workflow_spec;
use crate::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::commands_remote_containers::parse_container_mutation_spec;
use crate::commands_remote_dispatch::TapeStepInput;
use crate::commands_remote_org::{OrgWorkflowSpec, parse_org_workflow_spec};
use crate::commands_verified_read::VerifiedReadRequest;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, format_epoch_ms_iso};
use crate::remote_secrets::{RemoteResultMeta, opt_claim_token_str, validate_claim_token_for_spec};
use crate::remote_tape::{
    RemoteStepOutcome, RemoteTapeSpec, RemoteWorkflowOpState, RemoteWorkflowStart, TapeSlot,
    TapeWorkflowOpState, encode_diverged_result, http_request_digest, is_mutating_http_request,
    push_invalidation_effect,
};
use crate::session_state::{InstalledBlobEncryption, WasmEngineState};
use crate::sync_effects::{PendingHttpOp, StepHttpPort};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;

fn require_sync(
    state: &mut WasmEngineState,
) -> Result<&mut WasmSyncRuntime, (&'static str, String)> {
    state.require_sync_mut()
}

fn resolve_now_iso(params: &Value, now_ms: u64) -> Result<String, (&'static str, String)> {
    Ok(opt_str(params, "nowIso")?.map_or_else(|| format_epoch_ms_iso(now_ms), str::to_owned))
}

pub(crate) fn start_remote_container_mutation_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    match opt_str(params, "operation")? {
        Some("verifyDocumentHistory") => {
            return require_sync(state)?.start_verify_document_history(host, params);
        }
        Some("recoverDetachedAttachments") => {
            let WasmEngineState {
                ref blob_encryption,
                ref mut sync,
                ..
            } = *state;
            let runtime = sync.as_mut().ok_or_else(|| {
                (
                    "sync_not_initialized",
                    "sync runtime is not initialized; call syncInit first".to_owned(),
                )
            })?;
            return runtime.start_recover_detached_attachments(
                host,
                blob_encryption.as_ref(),
                params,
            );
        }
        _ => {}
    }
    let spec = RemoteTapeSpec::ContainerMutation(Box::new(parse_container_mutation_spec(params)?));
    start_tape_cmd_raw(host, state, params, spec)
}

fn resolve_opt_now_iso(
    now_iso: Option<&str>,
    now_ms: u64,
) -> Result<String, (&'static str, String)> {
    match now_iso {
        None => Ok(format_epoch_ms_iso(now_ms)),
        Some("") => Err((
            "invalid_params",
            "optional field 'nowIso' must not be empty".to_owned(),
        )),
        Some(s) => Ok(s.to_owned()),
    }
}

pub(crate) fn start_auth_spec_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    parsed: AuthWorkflowSpec,
    now_iso: Option<&str>,
    claim_token: Option<&str>,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    if matches!(
        parsed,
        AuthWorkflowSpec::DeviceStateRead { .. } | AuthWorkflowSpec::ListDevices { .. }
    ) {
        let resolved_now_iso = resolve_opt_now_iso(now_iso, host.now_ms())?;
        return require_sync(state)?.start_verified_read(
            host,
            VerifiedReadRequest::Auth(Box::new(parsed)),
            resolved_now_iso,
        );
    }
    let spec = RemoteTapeSpec::AuthWorkflow(Box::new(parsed));
    start_tape_spec_raw(host, state, spec, now_iso, claim_token)
}

#[cfg(test)]
pub(crate) fn start_remote_auth_workflow_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    let parsed = parse_auth_workflow_spec(params)?;
    let now_iso = opt_str(params, "nowIso")?;
    let claim_token = opt_claim_token_str(params)?;
    start_auth_spec_raw(host, state, parsed, now_iso, claim_token)
}

pub(crate) fn start_remote_org_workflow_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    let operation = req_str(params, "operation")?;
    if operation == "syncReadModel" {
        let now_iso = resolve_now_iso(params, host.now_ms())?;
        let org_id = req_str(params, "organizationId")?;
        let effects = require_sync(state)?.start_org_read_model_sync(
            host,
            org_id,
            req_str(params, "requesterUserId")?,
            now_iso,
        )?;
        return Ok((effects, None));
    }
    let parsed = parse_org_workflow_spec(operation, params)?;
    if matches!(
        parsed,
        OrgWorkflowSpec::ImportVerifiedUser { .. } | OrgWorkflowSpec::LoadPolicyHistory { .. }
    ) {
        let now_iso = resolve_now_iso(params, host.now_ms())?;
        return require_sync(state)?.start_verified_read(
            host,
            VerifiedReadRequest::Org(Box::new(parsed)),
            now_iso,
        );
    }
    let spec = RemoteTapeSpec::OrgWorkflow(Box::new(parsed));
    start_tape_cmd_raw(host, state, params, spec)
}

pub(crate) fn start_tape_spec_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    spec: RemoteTapeSpec,
    now_iso: Option<&str>,
    claim_token: Option<&str>,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    let now_ms = host.now_ms();
    let resolved_now_iso = resolve_opt_now_iso(now_iso, now_ms)?;
    let claim_token_digest = validate_claim_token_for_spec(&spec, claim_token)?;
    require_sync(state)?.start_remote_workflow(
        host,
        RemoteWorkflowStart {
            spec,
            now_ms,
            now_iso: resolved_now_iso,
            claim_token_digest,
        },
    )
}

fn start_tape_cmd_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
    spec: RemoteTapeSpec,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    let now_iso = opt_str(params, "nowIso")?;
    let claim_token = opt_claim_token_str(params)?;
    start_tape_spec_raw(host, state, spec, now_iso, claim_token)
}

#[cfg(test)]
fn encode_raw_status(
    state: &WasmEngineState,
    (effects, workflow): RemoteTapeRawOutput,
) -> Result<Value, (&'static str, String)> {
    let rt = state.sync.as_ref().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })?;
    Ok(rt.status_json_with_workflow(&effects, workflow.as_ref()))
}

#[cfg(test)]
pub(crate) fn cmd_remote_container_mutation<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let raw = start_remote_container_mutation_raw(host, state, params)?;
    encode_raw_status(state, raw)
}

#[cfg(test)]
pub(crate) fn cmd_remote_auth_workflow<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let raw = start_remote_auth_workflow_raw(host, state, params)?;
    encode_raw_status(state, raw)
}

#[cfg(test)]
pub(crate) fn cmd_remote_org_workflow<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let raw = start_remote_org_workflow_raw(host, state, params)?;
    encode_raw_status(state, raw)
}

pub(crate) type RemoteTapeRawOutput = (Vec<HostEffect>, Option<Value>);

impl WasmSyncRuntime {
    /// Checks that the engine runs and, if needed, has a session.
    pub(crate) fn ensure_remote_session(
        &self,
        requires_session: bool,
    ) -> Result<(), (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(crate::cmd_errors::sync_err)?;
        if requires_session && self.engine.session().is_none() {
            return Err((
                "sync_unauthenticated",
                "sync session required for authenticated remote workflows".to_owned(),
            ));
        }
        Ok(())
    }

    pub(crate) fn build_step_sync_client<'a>(
        &self,
        http: &'a mut StepHttpPort,
        clock: &'a FixedClock,
    ) -> Result<SyncHttpClient<'a, StepHttpPort, FixedClock>, SyncError> {
        let mut client = SyncHttpClient::new(&self.engine.config().api_origin, http, clock)?;
        if let Some(session) = self.engine.session() {
            client.set_session(session.clone())?;
        }
        Ok(client)
    }

    /// Starts a remote workflow the way its policy says.
    pub(crate) fn start_remote_workflow<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut start: RemoteWorkflowStart,
    ) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
        let policy = start.spec.execution_policy();
        let slot = match policy {
            WorkflowExecutionPolicy::LocalOnly
            | WorkflowExecutionPolicy::ForegroundConcurrent { .. } => {
                return self.start_answered_workflow(host, start, policy);
            }
            WorkflowExecutionPolicy::ForegroundExclusive { .. } => TapeSlot::Exclusive,
            WorkflowExecutionPolicy::PreemptAll => TapeSlot::Logout,
        };
        self.ensure_remote_session(policy.requires_session())?;
        // The first step of a replay may already write local rows, so it waits
        // for its slot before it runs.
        self.admit_foreground(policy, None, false, start.now_ms)?;
        if let RemoteTapeSpec::AuthWorkflow(spec) = &mut start.spec {
            spec.keep_pairing(&self.initiator_pairings);
        }
        Ok(self.start_remote_tape(host, start, slot))
    }

    /// Runs the first step of a workflow that replays its requests, in the slot
    /// the caller already holds.
    pub(crate) fn start_remote_tape<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        start: RemoteWorkflowStart,
        slot: TapeSlot,
    ) -> RemoteTapeRawOutput {
        let RemoteWorkflowStart {
            spec,
            now_ms,
            now_iso,
            claim_token_digest,
        } = start;
        let mut effects = Vec::new();
        if slot == TapeSlot::Logout {
            self.cancel_inflight_http(host, &mut effects);
        }
        let kind = spec.workflow_kind();
        let operation = spec.operation_name();
        let mut rng_tape = Zeroizing::new(Vec::new());
        let mut completed = Vec::new();
        let initial_held_citations = matches!(
            &spec,
            RemoteTapeSpec::ContainerMutation(_)
                | RemoteTapeSpec::ContainerDeletePurge(_)
                | RemoteTapeSpec::OrgWorkflow(_)
        )
        .then(|| Box::new(self.engine.held_citations_mut().clone()));
        let step_input = TapeStepInput {
            spec: &spec,
            now_ms,
            now_iso: &now_iso,
            initial_held: initial_held_citations.as_deref(),
        };
        let outcome = self.run_tape_step(host, &step_input, &mut completed, &mut rng_tape);
        match outcome {
            RemoteStepOutcome::Yield(request) => {
                let workflow_id = self.driver.alloc_request_id();
                let op = RemoteWorkflowOpState::Tape(Box::new(TapeWorkflowOpState {
                    slot,
                    workflow_id,
                    request_id: workflow_id,
                    session_user_id: self.engine.session().map(|s| s.user_id.clone()),
                    claim_token_digest,
                    pending_request_digest: http_request_digest(&request),
                    pending_request_mutating: is_mutating_http_request(&request),
                    now_ms,
                    now_iso,
                    completed,
                    rng_tape,
                    initial_held_citations,
                    spec,
                }));
                self.schedule_remote_http(op, request, &mut effects);
                (effects, None)
            }
            RemoteStepOutcome::Diverged {
                message,
                server_may_have_committed,
            } => {
                let wf = encode_diverged_result(
                    kind,
                    operation,
                    None,
                    &message,
                    server_may_have_committed,
                );
                (effects, Some(wf))
            }
            RemoteStepOutcome::Finished {
                ok,
                payload,
                invalidate_slices,
            } => {
                push_invalidation_effect(&mut effects, &invalidate_slices);
                let wf = self.sensitive_workflow_results.finalize_result(
                    || self.driver.alloc_request_id(),
                    RemoteResultMeta {
                        kind,
                        operation,
                        workflow_id: None,
                        claim_token_digest,
                    },
                    ok,
                    payload,
                );
                (effects, Some(wf))
            }
        }
    }

    pub(crate) fn schedule_remote_http(
        &mut self,
        op: RemoteWorkflowOpState,
        request: HttpRequest,
        effects: &mut Vec<HostEffect>,
    ) {
        let request_id = op.request_id();
        self.driver.transition(
            DriverEvent::StartHttp(PendingHttpOp::RemoteWorkflow(Box::new(op))),
            effects,
        );
        effects.push(HostEffect::SendHttp {
            request_id,
            request,
        });
    }

    /// Resumes an in-flight remote workflow with one delivered HTTP response/error.
    /// Returns `Some(workflow_result)` when finished or `None` if another HTTP
    /// step was scheduled into `self.driver` and `effects`.
    pub(crate) fn deliver_remote_workflow<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        op: RemoteWorkflowOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        match op {
            RemoteWorkflowOpState::Tape(st) => {
                self.deliver_tape_workflow(host, *st, response, effects)
            }
            RemoteWorkflowOpState::OrgReadModel(st) => {
                self.deliver_org_read_model_page(host, *st, response, effects)
            }
            RemoteWorkflowOpState::VerifyDocumentHistory(st) => {
                self.deliver_verify_document_history(host, *st, response, effects)
            }
            RemoteWorkflowOpState::VerifiedRead(st) => {
                self.deliver_verified_read(host, *st, response, effects)
            }
            RemoteWorkflowOpState::Answered(st) => {
                self.deliver_answered_workflow(host, *st, response, effects)
            }
            RemoteWorkflowOpState::RecoverDetachedAttachments(st) => self
                .deliver_recover_detached_attachments(
                    host,
                    blob_encryption,
                    *st,
                    response,
                    effects,
                ),
        }
    }
}
