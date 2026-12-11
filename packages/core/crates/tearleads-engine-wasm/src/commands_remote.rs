//! Command-bus entry points and `WasmSyncRuntime` step driver for remote
//! workflows (`remoteContainerMutation`, `remoteAuthWorkflow`,
//! `remoteOrgWorkflow`, `remoteRootAdmin`).

use serde_json::{Value, json};
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_read_model::OrgReadModelReconciler;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::http::SyncHttpClient;
use zeroize::Zeroizing;

use crate::commands::{opt_str, req_str};
use crate::commands_remote_auth::{execute_auth_workflow, parse_auth_workflow_spec};
use crate::commands_remote_containers::{
    execute_container_mutation, parse_container_mutation_spec,
};
use crate::commands_remote_org::{
    OrgReadModelPageOutcome, apply_org_read_model_page, execute_org_workflow,
    parse_org_workflow_spec,
};
use crate::commands_remote_root::{execute_root_admin, parse_root_admin_spec};
use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::remote_tape::{
    MAX_REMOTE_WORKFLOW_STEPS, OrgReadModelSyncOpState, RecordedHttpStep, RemoteStepOutcome,
    RemoteTapeSpec, RemoteWorkflowOpState, encode_diverged_result, encode_remote_workflow_result,
    encode_sync_error_payload, http_request_digest, push_invalidation_effect,
    run_in_remote_savepoint,
};
use crate::session_state::WasmEngineState;
use crate::sync_effects::{PendingHttpOp, StepHttpPort};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;

fn require_sync(
    state: &mut WasmEngineState,
) -> Result<&mut WasmSyncRuntime, (&'static str, String)> {
    state.sync.as_mut().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })
}

fn resolve_now_iso(params: &Value, now_ms: u64) -> Result<String, (&'static str, String)> {
    Ok(opt_str(params, "nowIso")?.map_or_else(|| format_epoch_ms_iso(now_ms), str::to_owned))
}

fn start_tape_cmd<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
    spec: RemoteTapeSpec,
    requires_session: bool,
) -> Result<Value, (&'static str, String)> {
    let now_ms = host.now_ms();
    let now_iso = resolve_now_iso(params, now_ms)?;
    require_sync(state)?.start_remote_tape(host, spec, requires_session, now_ms, now_iso)
}

/// Command entry point: `remoteContainerMutation`.
pub(crate) fn cmd_remote_container_mutation<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let spec = RemoteTapeSpec::ContainerMutation(Box::new(parse_container_mutation_spec(params)?));
    start_tape_cmd(host, state, params, spec, true)
}

/// Command entry point: `remoteAuthWorkflow`.
pub(crate) fn cmd_remote_auth_workflow<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let parsed = parse_auth_workflow_spec(params)?;
    let requires_session = parsed.requires_session();
    start_tape_cmd(
        host,
        state,
        params,
        RemoteTapeSpec::AuthWorkflow(Box::new(parsed)),
        requires_session,
    )
}

/// Command entry point: `remoteOrgWorkflow`.
pub(crate) fn cmd_remote_org_workflow<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let operation = req_str(params, "operation")?;
    if operation == "syncReadModel" {
        let now_iso = resolve_now_iso(params, host.now_ms())?;
        let org_id = req_str(params, "organizationId")?.to_owned();
        let user_id = req_str(params, "requesterUserId")?;
        return require_sync(state)?.start_org_read_model_sync(host, org_id, user_id, now_iso);
    }
    let spec = RemoteTapeSpec::OrgWorkflow(Box::new(parse_org_workflow_spec(operation, params)?));
    start_tape_cmd(host, state, params, spec, true)
}

/// Command entry point: `remoteRootAdmin`.
pub(crate) fn cmd_remote_root_admin<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let spec = RemoteTapeSpec::RootAdmin(Box::new(parse_root_admin_spec(params)?));
    start_tape_cmd(host, state, params, spec, true)
}

impl WasmSyncRuntime {
    fn ensure_remote_slot(&self, requires_session: bool) -> Result<(), (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(|e| ("sync_error", e.to_string()))?;
        if requires_session && self.engine.session().is_none() {
            return Err((
                "sync_unauthenticated",
                "sync session is required before starting authenticated remote workflows"
                    .to_owned(),
            ));
        }
        if self.driver.is_http_in_flight() {
            return Err((
                "sync_http_busy",
                "another sync HTTP operation is already in flight".to_owned(),
            ));
        }
        Ok(())
    }

    fn build_step_sync_client<'a>(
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

    pub(crate) fn start_remote_tape<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        spec: RemoteTapeSpec,
        requires_session: bool,
        now_ms: u64,
        now_iso: String,
    ) -> Result<Value, (&'static str, String)> {
        self.ensure_remote_slot(requires_session)?;
        let kind = spec.workflow_kind();
        let operation = spec.operation_name();
        let mut rng_tape = Zeroizing::new(Vec::new());
        let mut completed = Vec::new();
        let outcome =
            self.run_tape_step(host, &spec, now_ms, &now_iso, &mut completed, &mut rng_tape);
        match outcome {
            RemoteStepOutcome::Yield(request) => {
                let request_id = self.driver.alloc_request_id();
                let pending_request_digest = http_request_digest(&request);
                let op = RemoteWorkflowOpState::Tape {
                    request_id,
                    pending_request_digest,
                    now_ms,
                    now_iso,
                    completed,
                    rng_tape,
                    spec,
                };
                Ok(self.emit_remote_http(op, request))
            }
            RemoteStepOutcome::Diverged(msg) => {
                let wf = encode_diverged_result(kind, operation, None, &msg);
                Ok(self.status_json_with_workflow(&[], Some(&wf)))
            }
            RemoteStepOutcome::Finished {
                ok,
                payload,
                invalidate_slices,
            } => {
                let mut effects = Vec::new();
                push_invalidation_effect(&mut effects, &invalidate_slices);
                let wf = encode_remote_workflow_result(kind, operation, None, ok, payload);
                Ok(self.status_json_with_workflow(&effects, Some(&wf)))
            }
        }
    }

    pub(crate) fn start_org_read_model_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        organization_id: String,
        requester_user_id: &str,
        now_iso: String,
    ) -> Result<Value, (&'static str, String)> {
        self.ensure_remote_slot(true)?;
        let mut storage = HostStoragePort::new(host);
        let reconciler =
            OrgReadModelReconciler::start(&mut storage, &organization_id, requester_user_id)
                .map_err(|e| ("org_error", e.to_string()))?;
        let path_and_query = reconciler.next_request_path();
        let request = self
            .capture_admin_get(host.now_ms(), &path_and_query)
            .map_err(|e| ("sync_error", e.to_string()))?;
        let request_id = self.driver.alloc_request_id();
        let op = RemoteWorkflowOpState::OrgReadModel(Box::new(OrgReadModelSyncOpState {
            request_id,
            organization_id,
            now_iso,
            path_and_query,
            reconciler,
        }));
        Ok(self.emit_remote_http(op, request))
    }

    fn schedule_remote_http(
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

    fn emit_remote_http(&mut self, op: RemoteWorkflowOpState, request: HttpRequest) -> Value {
        let mut effects = Vec::new();
        self.schedule_remote_http(op, request, &mut effects);
        self.status_json(&effects)
    }

    fn capture_admin_get(
        &self,
        now_ms: u64,
        path_and_query: &str,
    ) -> Result<HttpRequest, SyncError> {
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::capture();
        let sync_client = self.build_step_sync_client(&mut http, &clock)?;
        let mut admin = AdminHttpClient::from_sync_client(sync_client);
        let res = admin.get_json(path_and_query, true);
        drop(admin);
        http.take_captured().ok_or_else(|| {
            res.err().unwrap_or_else(|| {
                SyncError::Protocol("failed to capture admin GET HTTP request".to_owned())
            })
        })
    }

    /// Resumes an in-flight remote workflow with one delivered HTTP response/error.
    /// Returns `Some(workflow_result)` when finished or `None` if another HTTP
    /// step was scheduled into `self.driver` and `effects`.
    pub(crate) fn deliver_remote_workflow<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: RemoteWorkflowOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        match op {
            RemoteWorkflowOpState::Tape {
                request_id,
                pending_request_digest,
                now_ms,
                now_iso,
                mut completed,
                mut rng_tape,
                spec,
            } => {
                let kind = spec.workflow_kind();
                let operation = spec.operation_name();
                completed.push(RecordedHttpStep {
                    request_digest: pending_request_digest,
                    response,
                });
                if completed.len() > MAX_REMOTE_WORKFLOW_STEPS {
                    let msg = format!(
                        "remote workflow exceeded maximum of {MAX_REMOTE_WORKFLOW_STEPS} HTTP steps"
                    );
                    return Some(encode_remote_workflow_result(
                        kind,
                        operation,
                        Some(request_id),
                        false,
                        json!({ "error": msg }),
                    ));
                }
                match self.run_tape_step(
                    host,
                    &spec,
                    now_ms,
                    &now_iso,
                    &mut completed,
                    &mut rng_tape,
                ) {
                    RemoteStepOutcome::Yield(next_request) => {
                        let next_id = self.driver.alloc_request_id();
                        let next_digest = http_request_digest(&next_request);
                        let next_op = RemoteWorkflowOpState::Tape {
                            request_id: next_id,
                            pending_request_digest: next_digest,
                            now_ms,
                            now_iso,
                            completed,
                            rng_tape,
                            spec,
                        };
                        self.schedule_remote_http(next_op, next_request, effects);
                        None
                    }
                    RemoteStepOutcome::Diverged(msg) => Some(encode_diverged_result(
                        kind,
                        operation,
                        Some(request_id),
                        &msg,
                    )),
                    RemoteStepOutcome::Finished {
                        ok,
                        payload,
                        invalidate_slices,
                    } => {
                        push_invalidation_effect(effects, &invalidate_slices);
                        Some(encode_remote_workflow_result(
                            kind,
                            operation,
                            Some(request_id),
                            ok,
                            payload,
                        ))
                    }
                }
            }
            RemoteWorkflowOpState::OrgReadModel(st) => {
                self.deliver_org_read_model_page(host, *st, response, effects)
            }
        }
    }

    fn deliver_org_read_model_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut st: OrgReadModelSyncOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let page_result = self
            .build_step_sync_client(&mut http, &clock)
            .and_then(|sc| {
                AdminHttpClient::from_sync_client(sc).get_json(&st.path_and_query, true)
            });
        match apply_org_read_model_page(host, &mut st, page_result) {
            OrgReadModelPageOutcome::FetchNext(path_and_query) => {
                match self.capture_admin_get(host.now_ms(), &path_and_query) {
                    Ok(next_request) => {
                        st.request_id = self.driver.alloc_request_id();
                        st.path_and_query = path_and_query;
                        self.schedule_remote_http(
                            RemoteWorkflowOpState::OrgReadModel(Box::new(st)),
                            next_request,
                            effects,
                        );
                        None
                    }
                    Err(err) => Some(encode_remote_workflow_result(
                        "remoteOrgWorkflow",
                        "syncReadModel",
                        Some(st.request_id),
                        false,
                        encode_sync_error_payload(&err),
                    )),
                }
            }
            OrgReadModelPageOutcome::Finished { result, invalidate } => {
                push_invalidation_effect(effects, invalidate);
                Some(result)
            }
        }
    }

    fn run_tape_step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        spec: &RemoteTapeSpec,
        now_ms: u64,
        now_iso: &str,
        completed: &mut Vec<RecordedHttpStep>,
        rng_tape: &mut Zeroizing<Vec<u8>>,
    ) -> RemoteStepOutcome {
        let mut storage = HostStoragePort::new(host);
        let clock = FixedClock(now_ms);
        let api_origin = self.engine.config().api_origin.clone();
        let session_snapshot = self.engine.session().cloned();
        let mut held_scratch = self.engine.held_citations_mut().clone();
        let last_ok_body: Option<Zeroizing<Vec<u8>>> = completed.iter().rev().find_map(|step| {
            step.response
                .as_ref()
                .ok()
                .map(|r| Zeroizing::new(r.body.clone()))
        });

        let step_result = run_in_remote_savepoint(&mut storage, |tx| {
            let mut http = StepHttpPort::tape(std::mem::take(completed));
            let mut rng = HostRng::with_tape(host, rng_tape);
            let exec_res = (|| -> Result<(Value, Vec<&'static str>), SyncError> {
                let mut sync_client = SyncHttpClient::new(&api_origin, &mut http, &clock)?;
                if let Some(ref s) = session_snapshot {
                    sync_client.set_session(s.clone())?;
                }
                match spec {
                    RemoteTapeSpec::ContainerMutation(s) => execute_container_mutation(
                        tx,
                        &mut sync_client,
                        &mut rng,
                        &mut held_scratch,
                        s,
                        now_iso,
                    ),
                    RemoteTapeSpec::AuthWorkflow(s) => {
                        execute_auth_workflow(tx, &mut sync_client, &mut rng, s, now_iso)
                    }
                    RemoteTapeSpec::OrgWorkflow(s) => {
                        let mut admin = AdminHttpClient::from_sync_client(sync_client);
                        execute_org_workflow(
                            tx,
                            &mut admin,
                            s,
                            now_ms,
                            now_iso,
                            last_ok_body.as_deref().map(Vec::as_slice),
                        )
                    }
                    RemoteTapeSpec::RootAdmin(s) => {
                        let mut admin = AdminHttpClient::from_sync_client(sync_client);
                        execute_root_admin(
                            &mut admin,
                            s,
                            last_ok_body.as_deref().map(Vec::as_slice),
                        )
                    }
                }
            })();

            let (returned_completed, captured, cursor, mut diverged) = http.into_tape_parts();
            if !diverged && captured.is_none() && cursor < returned_completed.len() {
                diverged = true;
            }
            *completed = returned_completed;
            if diverged {
                return RemoteStepOutcome::Diverged(
                    "remote workflow aborted because local state changed between HTTP steps"
                        .to_owned(),
                );
            }
            if let Some(captured) = captured {
                return RemoteStepOutcome::Yield(captured);
            }
            match exec_res {
                Ok((data, slices)) => RemoteStepOutcome::Finished {
                    ok: true,
                    payload: data,
                    invalidate_slices: slices,
                },
                Err(err) => RemoteStepOutcome::Finished {
                    ok: false,
                    payload: encode_sync_error_payload(&err),
                    invalidate_slices: Vec::new(),
                },
            }
        });

        if matches!(step_result, RemoteStepOutcome::Finished { ok: true, .. })
            && matches!(spec, RemoteTapeSpec::ContainerMutation(_))
        {
            *self.engine.held_citations_mut() = held_scratch;
        }
        step_result
    }
}
