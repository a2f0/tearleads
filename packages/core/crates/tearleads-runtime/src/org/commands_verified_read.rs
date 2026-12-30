//! Step-driven verified reads (`importVerifiedUser`, `loadPolicyHistoryPage`,
//! `listDevices`) on [`crate::sync::sync_runtime::WasmSyncRuntime`].
//!
//! Each response advances the read once and nothing is replayed, so a read may
//! run beside background sync even though both fill the same caches.

use std::fmt;

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpHeader, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_client::sync::workflow_policy::WorkflowExecutionPolicy;
use tearleads_engine::admin::policy_history_page_step::PolicyHistoryPageReadStep;
use tearleads_engine::auth::DeviceListReadStep;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::DEFAULT_MAX_PREPARATION_ATTEMPTS;
use tearleads_engine::sync::user_identity_step::UserIdentityReadStep;
use tearleads_engine::sync::verified_read::{VerifiedReadProgress, VerifiedReadStep};

use crate::auth::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::auth::commands_verified_device_read::prepare_device_list;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort, format_epoch_ms_iso};
use crate::org::commands_remote_org::OrgWorkflowSpec;
use crate::org::commands_remote_org_identity::{
    VerifiedReadResult, encode_imported_user, prepare_import_verified_user,
    prepare_load_policy_history_page, record_verified_read_incident,
};
use crate::remote::commands_remote::RemoteTapeRawOutput;
use crate::remote::remote_tape::{
    RemoteWorkflowOpState, encode_diverged_result, encode_remote_workflow_result,
    encode_sync_error_payload, push_invalidation_effect, run_in_commit_savepoint,
};
use crate::sync::sync_effects::{PendingHttpOp, StepHttpPort};
use crate::sync::sync_runtime::WasmSyncRuntime;

#[path = "commands_verified_policy_parallel.rs"]
pub(crate) mod policy_parallel;

/// Result data and the slices it changes.
pub(crate) type ReadOutput = (Value, Vec<&'static str>);

/// How a requested read can be answered.
pub(crate) enum PreparedRead {
    /// From verified local state.
    Local(ReadOutput),
    /// From a verified pin that the caller now vouches for more strongly. The pin
    /// is raised here unless a local-intent replay is open, which must not see
    /// rows change; then the read fetches the identity and raises it at the end.
    RaisePin {
        pin: Box<TrustedUserIdentityPin>,
        fetch: Box<UserIdentityReadStep>,
    },
    /// By asking the server through the parallel policy-history driver.
    PolicyHistoryPage(Box<PolicyHistoryPageReadStep>),
    /// By asking the server through the single-slot verified-read driver.
    Remote(VerifiedRead),
}

/// One read and its position in it.
pub(crate) enum VerifiedRead {
    UserIdentity(Box<UserIdentityReadStep>),
    DeviceList(Box<DeviceListReadStep<'static, PureRustBulkCrypto>>),
}

/// Parsed request for a verified read.
pub(crate) enum VerifiedReadRequest {
    Org(Box<OrgWorkflowSpec>),
    Auth(Box<AuthWorkflowSpec>),
}

/// One verified read, as far as it has come.
pub(crate) struct VerifiedReadWorkflow {
    pub(crate) names: ReadNames,
    pub(crate) policy: WorkflowExecutionPolicy,
    session_user_id: Option<String>,
    read: VerifiedRead,
}

/// A verified read whose request is in flight.
pub(crate) struct VerifiedReadOpState {
    pub(crate) workflow_id: u64,
    pub(crate) request_id: u64,
    pub(crate) workflow: VerifiedReadWorkflow,
    path: String,
    preparation_attempts: u32,
}

/// Workflow kind and operation a read reports under.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ReadNames {
    pub(crate) kind: &'static str,
    pub(crate) operation: &'static str,
}

impl fmt::Debug for VerifiedReadOpState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VerifiedReadOpState")
            .field("request_id", &self.request_id)
            .field("operation", &self.workflow.names.operation)
            .finish_non_exhaustive()
    }
}

impl VerifiedReadRequest {
    const fn policy(&self) -> WorkflowExecutionPolicy {
        match self {
            Self::Org(spec) => spec.operation().policy(),
            Self::Auth(spec) => spec.operation().policy(),
        }
    }

    const fn names(&self) -> ReadNames {
        match self {
            Self::Org(spec) => ReadNames {
                kind: "remoteOrgWorkflow",
                operation: spec.operation_name(),
            },
            Self::Auth(spec) => ReadNames {
                kind: "remoteAuthWorkflow",
                operation: spec.operation_name(),
            },
        }
    }
}

impl ReadNames {
    pub(crate) fn finished(
        self,
        workflow_id: Option<u64>,
        result: Result<ReadOutput, SyncError>,
        effects: &mut Vec<HostEffect>,
    ) -> Value {
        let (ok, payload) = match result {
            Ok((payload, slices)) => {
                push_invalidation_effect(effects, &slices);
                (true, payload)
            }
            Err(err) => (false, encode_sync_error_payload(&err, false)),
        };
        encode_remote_workflow_result(self.kind, self.operation, workflow_id, ok, payload)
    }
}

impl WasmSyncRuntime {
    pub(crate) fn start_verified_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        request: VerifiedReadRequest,
        now_iso: &str,
    ) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
        self.ensure_remote_session(true)?;
        let now_ms = host.now_ms();
        let (names, policy) = (request.names(), request.policy());
        let mut effects = Vec::new();
        let mut finish_now = |result| {
            let result = names.finished(None, result, &mut effects);
            Ok((std::mem::take(&mut effects), Some(result)))
        };
        let read = match self.prepare_verified_read(host, request, now_ms) {
            Ok(PreparedRead::Local(output)) => return finish_now(Ok(output)),
            Err(err) => return finish_now(Err(err)),
            Ok(PreparedRead::RaisePin { pin, fetch }) => {
                if !self.driver.has_open_replay() {
                    let raised =
                        upsert_trusted_user_identity_pin(&mut HostStoragePort::new(host), &pin);
                    if let Ok(ref stored) = raised
                        && stored.provenance >= IdentityPinProvenance::Link
                    {
                        if let Some(exec) = self.executor.as_mut() {
                            exec.clear_superseded_observed_user(
                                &stored.user_id,
                                &stored.signing_key_fingerprint,
                            );
                        }
                        self.note_shared_org_rotation_wanted(None, now_ms);
                    }
                    return finish_now(
                        raised
                            .map_err(SyncError::from)
                            .and_then(|pin| encode_imported_user(&pin)),
                    );
                }
                VerifiedRead::UserIdentity(fetch)
            }
            Ok(PreparedRead::PolicyHistoryPage(step)) => {
                return self.start_parallel_policy_history_read(host, names, now_iso, *step);
            }
            Ok(PreparedRead::Remote(read)) => read,
        };
        let mut workflow = VerifiedReadWorkflow {
            names,
            policy,
            session_user_id: self.session_user_id(),
            read,
        };
        let path = match self.step_verified_read(host, &mut workflow, None) {
            Ok(VerifiedReadProgress::Get(path)) => path,
            Ok(VerifiedReadProgress::Done(output)) => return finish_now(Ok(output)),
            Err(err) => return finish_now(Err(err)),
        };
        let mut effects = Vec::new();
        let (headers, req_path) = (workflow.read.request_headers(), path.clone());
        let build_op = |workflow_id| {
            RemoteWorkflowOpState::VerifiedRead(Box::new(VerifiedReadOpState {
                workflow_id,
                request_id: workflow_id,
                workflow,
                path,
                preparation_attempts: 1,
            }))
        };
        if let Err(err) =
            self.start_initial_admin_get(host, now_ms, &req_path, &headers, build_op, &mut effects)?
        {
            return finish_now(Err(err));
        }
        Ok((effects, None))
    }

    pub(super) fn start_initial_admin_get<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        path: &str,
        headers: &[HttpHeader],
        build_op: impl FnOnce(u64) -> RemoteWorkflowOpState,
        effects: &mut Vec<HostEffect>,
    ) -> Result<Result<u64, SyncError>, (&'static str, String)> {
        let request = match self.capture_verified_read_get(now_ms, path, headers) {
            Ok(request) => request,
            Err(err) => return Ok(Err(err)),
        };
        let workflow_id = self.driver.alloc_request_id();
        if let Err(err) = self.try_start_foreground_http(
            host,
            PendingHttpOp::RemoteWorkflow(Box::new(build_op(workflow_id))),
            request,
            now_ms,
            effects,
        )? {
            return Ok(Err(err));
        }
        Ok(Ok(workflow_id))
    }

    fn prepare_verified_read<H: EngineHostCallbacks>(
        &self,
        host: &H,
        request: VerifiedReadRequest,
        now_ms: u64,
    ) -> Result<PreparedRead, SyncError> {
        let mut storage = HostStoragePort::new(host);
        let api_origin = self.engine.config().api_origin.as_str();
        match request {
            VerifiedReadRequest::Org(spec) => match *spec {
                OrgWorkflowSpec::LoadPolicyHistoryPage(read) => {
                    Ok(prepare_load_policy_history_page(
                        self.executor.as_ref(),
                        *read,
                        now_ms,
                        self.transparency_manifest().cloned(),
                    ))
                }
                spec => prepare_import_verified_user(
                    &mut storage,
                    api_origin,
                    &spec,
                    self.transparency_manifest().cloned(),
                ),
            },
            VerifiedReadRequest::Auth(spec) => prepare_device_list(&mut storage, api_origin, *spec),
        }
    }

    pub(super) fn capture_verified_read_get(
        &self,
        now_ms: u64,
        path: &str,
        headers: &[HttpHeader],
    ) -> Result<HttpRequest, SyncError> {
        let (clock, mut http) = (FixedClock(now_ms), StepHttpPort::capture());
        let mut client = self.build_step_sync_client(&mut http, &clock)?;
        client.set_transparency_manifest(None);
        let res = client.get_json_with_headers(path, true, headers);
        drop(client);
        http.take_captured().ok_or_else(|| {
            res.err().unwrap_or_else(|| {
                SyncError::Protocol("failed to capture verified-read GET HTTP request".to_owned())
            })
        })
    }

    pub(crate) fn replay_admin_get(
        &self,
        now_ms: u64,
        path: &str,
        response: Result<HttpResponse, PortError>,
    ) -> Result<Value, SyncError> {
        let (clock, mut http) = (FixedClock(now_ms), StepHttpPort::replay(response));
        let mut client = self.build_step_sync_client(&mut http, &clock)?;
        client.set_transparency_manifest(None);
        client.get_json(path, true)
    }

    pub(crate) fn deliver_verified_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut st: VerifiedReadOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        if self.engine.session().map(|s| s.user_id.as_str())
            != st.workflow.session_user_id.as_deref()
        {
            return Some(encode_diverged_result(
                st.workflow.names.kind,
                st.workflow.names.operation,
                Some(st.workflow_id),
                "verified read aborted because active session user changed mid-flight",
                false,
            ));
        }
        let body = self.replay_admin_get(host.now_ms(), &st.path, response);
        if matches!(body, Err(SyncError::PreparationExhausted(_)))
            && st.preparation_attempts < DEFAULT_MAX_PREPARATION_ATTEMPTS
        {
            st.preparation_attempts += 1;
            return self.request_verified_read(host, st, effects);
        }
        st.preparation_attempts = 1;
        let result = match self.step_verified_read(host, &mut st.workflow, Some(body)) {
            Ok(VerifiedReadProgress::Get(path)) => {
                st.path = path;
                return self.request_verified_read(host, st, effects);
            }
            Ok(VerifiedReadProgress::Done(output)) => Ok(output),
            Err(err) => Err(err),
        };
        let names = st.workflow.names;
        Some(names.finished(Some(st.workflow_id), result, effects))
    }

    fn request_verified_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut st: VerifiedReadOpState,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let headers = st.workflow.read.request_headers();
        match self.capture_verified_read_get(host.now_ms(), &st.path, &headers) {
            Ok(request) => {
                st.request_id = self.driver.alloc_request_id();
                self.schedule_remote_http(
                    host,
                    RemoteWorkflowOpState::VerifiedRead(Box::new(st)),
                    request,
                    effects,
                );
                None
            }
            Err(err) => {
                let names = st.workflow.names;
                Some(names.finished(Some(st.workflow_id), Err(err), effects))
            }
        }
    }

    /// Runs one step, and settles the read if it was the last.
    fn step_verified_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        st: &mut VerifiedReadWorkflow,
        body: Option<Result<Value, SyncError>>,
    ) -> Result<VerifiedReadProgress<ReadOutput>, SyncError> {
        let api_origin = self.engine.config().api_origin.clone();
        let step_now_iso = format_epoch_ms_iso(host.now_ms());
        let mut storage = HostStoragePort::new(host);
        let answered = body.is_some();
        let progress = if st.read.manages_own_savepoint() {
            st.read.step(&mut storage, &api_origin, &step_now_iso, body)
        } else {
            run_in_commit_savepoint(&mut storage, |tx| {
                st.read.step(tx, &api_origin, &step_now_iso, body)
            })
        };
        if answered && progress.is_ok() {
            // Even a step that asks for more may have checked a device chain.
            self.note_trust_commit();
        }
        match progress {
            Ok(VerifiedReadProgress::Get(path)) => Ok(VerifiedReadProgress::Get(path)),
            Ok(VerifiedReadProgress::Done(output)) => {
                if let VerifiedReadResult::DeviceList(ref devices) = output {
                    crate::sync::sync_stored_device::cache_device_list_labels(
                        &mut storage,
                        &api_origin,
                        st.session_user_id.as_deref(),
                        devices,
                        &step_now_iso,
                    );
                }
                if let VerifiedReadResult::UserIdentity(ref pin) = output
                    && pin.provenance >= IdentityPinProvenance::Link
                {
                    if let Some(exec) = self.executor.as_mut() {
                        exec.clear_superseded_observed_user(
                            &pin.user_id,
                            &pin.signing_key_fingerprint,
                        );
                    }
                    self.note_shared_org_rotation_wanted(None, host.now_ms());
                }
                Ok(VerifiedReadProgress::Done(output.encode()?))
            }
            Err(err) => {
                let false_history = match &st.read {
                    VerifiedRead::DeviceList(read) => read.false_history(&err),
                    VerifiedRead::UserIdentity(_) => None,
                };
                let refusal = false_history.as_ref().unwrap_or(&err);
                record_verified_read_incident(
                    &mut storage,
                    &api_origin,
                    st.names.operation,
                    &step_now_iso,
                    refusal,
                );
                Err(err)
            }
        }
    }

    /// Counter that moves whenever an operation may have moved a trust checkpoint.
    pub(crate) fn trust_epoch(&self) -> u64 {
        let sync_commits = self
            .executor
            .as_ref()
            .map_or(0, DefaultSyncLaneExecutor::trust_commit_epoch);
        self.verified_read_commits + sync_commits
    }

    pub(crate) fn note_trust_commit(&mut self) {
        self.verified_read_commits += 1;
        if let Some(executor) = self.executor.as_mut() {
            executor.note_trust_commit();
        }
        let epoch = self.trust_epoch();
        self.checks.org_policy_warm.on_trust_epoch_advanced(epoch);
    }
}

impl VerifiedRead {
    fn request_headers(&self) -> Vec<HttpHeader> {
        match self {
            Self::UserIdentity(step) => step.request_headers(),
            Self::DeviceList(step) => step.request_headers(),
        }
    }

    fn manages_own_savepoint(&self) -> bool {
        match self {
            Self::UserIdentity(step) => step.manages_own_savepoint(),
            Self::DeviceList(step) => step.manages_own_savepoint(),
        }
    }

    fn step<H: EngineHostCallbacks>(
        &mut self,
        storage: &mut HostStoragePort<'_, H>,
        api_origin: &str,
        now_iso: &str,
        body: Option<Result<Value, SyncError>>,
    ) -> Result<VerifiedReadProgress<VerifiedReadResult>, SyncError> {
        fn done<T>(
            progress: VerifiedReadProgress<T>,
            wrap: impl FnOnce(T) -> VerifiedReadResult,
        ) -> VerifiedReadProgress<VerifiedReadResult> {
            match progress {
                VerifiedReadProgress::Get(path) => VerifiedReadProgress::Get(path),
                VerifiedReadProgress::Done(output) => VerifiedReadProgress::Done(wrap(output)),
            }
        }
        Ok(match self {
            Self::UserIdentity(step) => {
                done(step.step(storage, api_origin, now_iso, body)?, |pin| {
                    VerifiedReadResult::UserIdentity(Box::new(pin))
                })
            }
            Self::DeviceList(step) => done(
                step.step(storage, api_origin, now_iso, body)?,
                VerifiedReadResult::DeviceList,
            ),
        })
    }
}
