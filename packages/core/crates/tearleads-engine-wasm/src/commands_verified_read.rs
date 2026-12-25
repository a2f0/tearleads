//! Step-driven verified reads (`importVerifiedUser`, `loadPolicyHistory`,
//! `loadPolicyHistoryPage`, `deviceStateRead`, `listDevices`) on [`crate::sync_runtime::WasmSyncRuntime`].
//!
//! Each response advances the read once and nothing is replayed, so a read may
//! run beside background sync even though both fill the same caches.

use std::fmt;

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::identity_pins::{
    TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_client::sync::workflow_policy::WorkflowExecutionPolicy;
use tearleads_engine::admin::policy_history::PolicyHistoryReadStep;
use tearleads_engine::admin::policy_history_directory::{GroupHistory, GroupHistoryReadStep};
use tearleads_engine::admin::policy_history_page_step::PolicyHistoryPageReadStep;
use tearleads_engine::auth::{DeviceChainReadStep, DeviceListReadStep};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::DEFAULT_MAX_PREPARATION_ATTEMPTS;
use tearleads_engine::sync::user_identity_step::UserIdentityReadStep;
use tearleads_engine::sync::verified_read::{VerifiedReadProgress, VerifiedReadStep};

use crate::commands_remote::RemoteTapeRawOutput;
use crate::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::commands_remote_org::OrgWorkflowSpec;
use crate::commands_remote_org_group_keys::warm_executor_group;
use crate::commands_remote_org_identity::{
    encode_imported_user, encode_policy_history, prepare_import_verified_user,
    prepare_load_policy_history, prepare_load_policy_history_page,
};
use crate::commands_verified_device_read::{
    encode_device_list, encode_device_state, prepare_device_list, prepare_device_state_read,
};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort};
use crate::remote_tape::{
    RemoteWorkflowOpState, encode_diverged_result, encode_remote_workflow_result,
    encode_sync_error_payload, push_invalidation_effect, run_in_commit_savepoint,
};
use crate::sync_effects::{PendingHttpOp, StepHttpPort};
use crate::sync_runtime::WasmSyncRuntime;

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
        fetch: UserIdentityReadStep,
    },
    /// By asking the server.
    Remote(VerifiedRead),
}

/// One read and its position in it.
pub(crate) enum VerifiedRead {
    UserIdentity(UserIdentityReadStep),
    PolicyHistory(Box<PolicyHistoryReadStep>),
    /// The sync executor learns the group's keys.
    GroupHistory(Box<GroupHistoryReadStep>),
    PolicyHistoryPage(Box<PolicyHistoryPageReadStep>),
    DeviceState(Box<DeviceChainReadStep>),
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
    now_iso: String,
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
    fn finished(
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
        now_iso: String,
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
                    return finish_now(
                        raised
                            .map_err(SyncError::from)
                            .and_then(|pin| encode_imported_user(&pin)),
                    );
                }
                VerifiedRead::UserIdentity(fetch)
            }
            Ok(PreparedRead::Remote(read)) => read,
        };
        let mut workflow = VerifiedReadWorkflow {
            names,
            policy,
            session_user_id: self.session_user_id(),
            now_iso,
            read,
        };
        let path = match self.step_verified_read(host, &mut workflow, None) {
            Ok(VerifiedReadProgress::Get(path)) => path,
            Ok(VerifiedReadProgress::Done(output)) => return finish_now(Ok(output)),
            Err(err) => return finish_now(Err(err)),
        };
        let request = match self.capture_admin_get(now_ms, &path) {
            Ok(request) => request,
            Err(err) => return finish_now(Err(err)),
        };
        let workflow_id = self.driver.alloc_request_id();
        let op = RemoteWorkflowOpState::VerifiedRead(Box::new(VerifiedReadOpState {
            workflow_id,
            request_id: workflow_id,
            workflow,
            path,
            preparation_attempts: 1,
        }));
        let mut effects = Vec::new();
        self.start_foreground_http(
            PendingHttpOp::RemoteWorkflow(Box::new(op)),
            request,
            now_ms,
            &mut effects,
        )?;
        Ok((effects, None))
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
                spec @ OrgWorkflowSpec::ImportVerifiedUser { .. } => {
                    prepare_import_verified_user(&mut storage, api_origin, &spec)
                }
                OrgWorkflowSpec::LoadPolicyHistoryPage(read) => Ok(
                    prepare_load_policy_history_page(self.executor.as_ref(), *read, now_ms),
                ),
                spec => prepare_load_policy_history(self.executor.as_ref(), spec, now_ms),
            },
            VerifiedReadRequest::Auth(spec) => match *spec {
                spec @ AuthWorkflowSpec::DeviceStateRead { .. } => {
                    prepare_device_state_read(&mut storage, api_origin, &spec)
                }
                spec => prepare_device_list(&mut storage, api_origin, spec),
            },
        }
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
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let body = self
            .build_step_sync_client(&mut http, &clock)
            .and_then(|mut client| client.get_json(&st.path, true));
        if matches!(body, Err(SyncError::PreparationExhausted { .. }))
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
        match self.capture_admin_get(host.now_ms(), &st.path) {
            Ok(request) => {
                st.request_id = self.driver.alloc_request_id();
                self.schedule_remote_http(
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
        let mut storage = HostStoragePort::new(host);
        let answered = body.is_some();
        let progress = run_in_commit_savepoint(&mut storage, |tx| {
            st.read.step(tx, &api_origin, &st.now_iso, body)
        });
        if answered && progress.is_ok() {
            // Even a step that asks for more may have checked a device chain.
            self.note_trust_commit();
        }
        match progress {
            Ok(VerifiedReadProgress::Get(path)) => Ok(VerifiedReadProgress::Get(path)),
            Ok(VerifiedReadProgress::Done(output)) => {
                // An answer found locally may arrive while another workflow replays
                // with the keys this would change.
                if answered || !self.driver.has_open_replay() {
                    self.on_verified_read_committed(host, &st.read, &output);
                }
                Ok(VerifiedReadProgress::Done(output.encode()?))
            }
            Err(err) => {
                let false_history = match &st.read {
                    VerifiedRead::DeviceState(read) => read.false_history(&err),
                    VerifiedRead::DeviceList(read) => read.false_history(&err),
                    _ => None,
                };
                let refusal = false_history.as_ref().unwrap_or(&err);
                record_read_incident(&mut storage, &api_origin, st, refusal);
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
    }

    /// Shares what a finished read verified with the live sync executor.
    fn on_verified_read_committed<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        read: &VerifiedRead,
        output: &VerifiedReadResult,
    ) {
        if let Some(executor) = self.executor.as_mut()
            && let VerifiedReadResult::GroupHistory(group) = output
        {
            warm_executor_group(executor, None, &group.summary);
        }
        if matches!(read, VerifiedRead::DeviceState(_)) {
            crate::commands_sync_creds::refresh_live_executor_enrollment_keys(host, self);
        }
    }
}

fn record_read_incident<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    api_origin: &str,
    st: &VerifiedReadWorkflow,
    err: &SyncError,
) {
    let operation = match st.read {
        VerifiedRead::PolicyHistory(_)
        | VerifiedRead::GroupHistory(_)
        | VerifiedRead::PolicyHistoryPage(_) => "principal.policy.recover",
        _ => st.names.operation,
    };
    tearleads_engine::sync::step_projection_checkpoints::record_keying_security_incident(
        storage,
        Some(api_origin),
        operation,
        "principal",
        None,
        None,
        err,
        &st.now_iso,
    );
}

/// Verified result of a finished read.
enum VerifiedReadResult {
    UserIdentity(Box<TrustedUserIdentityPin>),
    PolicyHistory(Box<tearleads_engine::admin::policy_history::VerifiedPrincipalHistorySummary>),
    GroupHistory(Box<GroupHistory>),
    /// Only for display, and already encoded.
    PolicyHistoryPage(Value),
    DeviceState(
        Option<Box<tearleads_engine::auth::device_enrollment::VerifiedDeviceChainSnapshot>>,
    ),
    DeviceList(Vec<tearleads_engine::auth::device_management::UserDeviceSummary>),
}

impl VerifiedReadResult {
    fn encode(self) -> Result<ReadOutput, SyncError> {
        Ok(match self {
            Self::UserIdentity(pin) => encode_imported_user(&pin)?,
            Self::PolicyHistory(summary) => (
                encode_policy_history(*summary, None),
                vec!["org-manager", "system-monitor"],
            ),
            Self::GroupHistory(group) => (
                encode_policy_history(group.summary, Some(group.role)),
                vec!["org-manager", "system-monitor"],
            ),
            // Invalidating the view that asked would make it ask again.
            Self::PolicyHistoryPage(page) => (page, Vec::new()),
            Self::DeviceState(snapshot) => (
                encode_device_state(snapshot.as_deref()),
                vec!["runtime", "system-monitor"],
            ),
            Self::DeviceList(devices) => (encode_device_list(devices), Vec::new()),
        })
    }
}

impl VerifiedRead {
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
            Self::PolicyHistory(step) => {
                done(step.step(storage, api_origin, now_iso, body)?, |summary| {
                    VerifiedReadResult::PolicyHistory(Box::new(summary))
                })
            }
            Self::GroupHistory(step) => {
                done(step.step(storage, api_origin, now_iso, body)?, |group| {
                    VerifiedReadResult::GroupHistory(Box::new(group))
                })
            }
            Self::PolicyHistoryPage(step) => done(
                step.step(storage, api_origin, now_iso, body)?,
                VerifiedReadResult::PolicyHistoryPage,
            ),
            Self::DeviceState(step) => {
                done(step.step(storage, api_origin, now_iso, body)?, |snapshot| {
                    VerifiedReadResult::DeviceState(snapshot.map(Box::new))
                })
            }
            Self::DeviceList(step) => done(
                step.step(storage, api_origin, now_iso, body)?,
                VerifiedReadResult::DeviceList,
            ),
        })
    }
}
