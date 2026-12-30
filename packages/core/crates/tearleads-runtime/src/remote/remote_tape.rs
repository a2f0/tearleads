//! Savepoint rollback-on-yield wrapper, shared parameter codecs, and state types
//! for step-driven remote workflows on [`crate::sync::sync_runtime::WasmSyncRuntime`].

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{
    HttpMethod, HttpRequest, HttpResponse, PortError, ReciteCandidateSnapshot, SqlQuery,
    StoragePort,
};
use tearleads_client::sync::http_slots::HttpSlotClass;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::admin::org_read_model::OrgReadModelReconciler;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::PinnedProjections;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use zeroize::{Zeroize as _, Zeroizing};

use crate::auth::commands_remote_auth::AuthWorkflowSpec;
use crate::containers::commands_container_delete_purge::ContainerDeletePurgeSpec;
use crate::containers::commands_remote_containers::ContainerMutationSpec;
use crate::org::commands_organization_check::OrganizationCheckOpState;
use crate::org::commands_remote_org::OrgWorkflowSpec;
#[cfg(feature = "billing")]
use crate::org::commands_remote_org_billing::{OrgBillingSpec, RootBillingAdminSpec};
use crate::org::commands_remote_root::RootAdminSpec;
use crate::org::commands_remote_rotation_marker::TapePrecommitReplay;
use crate::org::commands_verified_read::VerifiedReadOpState;
use crate::org::commands_verified_read::policy_parallel::PolicyHistorySlotOpState;
use crate::remote::commands_answered_workflow::AnsweredWorkflowOpState;
use crate::remote::commands_remote_recover_attachments::RecoverDetachedAttachmentsOpState;
use crate::remote::commands_remote_stepped_read::SteppedReadOpState;
pub(crate) use crate::remote::remote_tape_codec::{
    encode_diverged_result, encode_remote_workflow_result, encode_remote_workflow_result_flagged,
    encode_sync_error_payload, outlives_the_run, push_invalidation_effect, req_b64_bytes,
    req_b64_secret,
};
#[cfg(test)]
pub(crate) use crate::remote::remote_tape_codec::{opt_bool_tri, opt_u32};

/// Hard upper bound on HTTP round-trips for one tape-driven remote workflow.
pub(crate) const MAX_REMOTE_WORKFLOW_STEPS: usize = tearleads_engine::sync::MAX_WORKFLOW_HTTP_STEPS;

/// One recorded HTTP exchange bound to the SHA-256 digest of its request.
/// Response body bytes are zeroized automatically on drop.
#[derive(Debug)]
pub(crate) struct RecordedHttpStep {
    pub(crate) request_digest: [u8; 32],
    pub(crate) mutating: bool,
    pub(crate) response: Result<HttpResponse, PortError>,
    pub(crate) answered_at_ms: u64,
}

impl RecordedHttpStep {
    /// Returns `true` when this step sent a non-GET request whose outcome was
    /// either a `2xx` success or an ambiguous non-`4xx` status/transport error,
    /// meaning the server may have already applied a state mutation.
    pub(crate) fn server_may_have_committed(&self) -> bool {
        self.mutating
            && !matches!(
                &self.response,
                Ok(resp) if resp.status < 200 || (400..500).contains(&resp.status)
            )
    }
}

/// Returns `true` when `req` could mutate remote server state (any non-GET
/// request except known read-only POST endpoints such as `/auth/challenge` or
/// `/query` projection queries).
pub(crate) fn is_mutating_http_request(req: &HttpRequest) -> bool {
    if matches!(req.method, HttpMethod::Get) {
        return false;
    }
    let path = req.url.split(['?', '#']).next().unwrap_or("");
    !(path.ends_with("/auth/challenge") || path.ends_with("/query"))
}

impl Drop for RecordedHttpStep {
    fn drop(&mut self) {
        if let Ok(resp) = &mut self.response {
            resp.body.zeroize();
        }
    }
}

/// Computes a canonical length-prefixed SHA-256 digest of an outgoing HTTP
/// request (`method`, `url`, `headers`, `body`) to detect replay divergence.
pub(crate) fn http_request_digest(req: &HttpRequest) -> [u8; 32] {
    let mut buf = Vec::with_capacity(req.url.len() + req.body.len() + 64);
    let push_bytes = |dst: &mut Vec<u8>, bytes: &[u8]| {
        dst.extend_from_slice(&(bytes.len() as u64).to_be_bytes());
        dst.extend_from_slice(bytes);
    };
    let method = match req.method {
        HttpMethod::Get => b"GET".as_slice(),
        HttpMethod::Post => b"POST".as_slice(),
        HttpMethod::Put => b"PUT".as_slice(),
        HttpMethod::Patch => b"PATCH".as_slice(),
        HttpMethod::Delete => b"DELETE".as_slice(),
    };
    push_bytes(&mut buf, method);
    push_bytes(&mut buf, req.url.as_bytes());
    let non_auth_headers: Vec<_> = req
        .headers
        .iter()
        .filter(|h| !h.name.eq_ignore_ascii_case("authorization"))
        .collect();
    buf.extend_from_slice(&(non_auth_headers.len() as u64).to_be_bytes());
    for h in non_auth_headers {
        push_bytes(&mut buf, h.name.as_bytes());
        push_bytes(&mut buf, h.value.as_bytes());
    }
    push_bytes(&mut buf, &req.body);
    let digest = sha256_bytes(&buf);
    buf.zeroize();
    digest
}

/// Terminal or intermediate step returned by a remote workflow execution pass.
#[derive(Debug)]
pub(crate) enum RemoteStepOutcome {
    /// Workflow needs the host to perform an HTTP request and resume via
    /// `syncDeliverHttpResponse` / `syncDeliverHttpError`.
    Yield(HttpRequest),
    /// Replayed workflow diverged from recorded HTTP requests (e.g. local
    /// SQLite changed between steps); savepoint is rolled back and no further
    /// HTTP requests are sent.
    Diverged {
        message: String,
        server_may_have_committed: bool,
    },
    /// Workflow completed (success or structured error) and committed any
    /// SQLite mutations.
    Finished {
        ok: bool,
        payload: Value,
        invalidate_slices: Vec<&'static str>,
    },
}

/// Typed payload stored in a tape-driven remote workflow operation.
pub(crate) enum RemoteTapeSpec {
    ContainerMutation(Box<ContainerMutationSpec>),
    ContainerDeletePurge(Box<ContainerDeletePurgeSpec>),
    AuthWorkflow(Box<AuthWorkflowSpec>),
    OrgWorkflow(Box<OrgWorkflowSpec>),
    RootAdmin(Box<RootAdminSpec>),
    #[cfg(feature = "billing")]
    BillingWorkflow(Box<OrgBillingSpec>),
    #[cfg(feature = "billing")]
    RootBillingAdmin(Box<RootBillingAdminSpec>),
}

impl RemoteTapeSpec {
    pub(crate) const fn workflow_kind(&self) -> &'static str {
        match self {
            Self::ContainerMutation(_) => "remoteContainerMutation",
            Self::ContainerDeletePurge(_) => "containerDeletePurge",
            Self::AuthWorkflow(_) => "remoteAuthWorkflow",
            Self::OrgWorkflow(_) => "remoteOrgWorkflow",
            Self::RootAdmin(_) => "remoteRootAdmin",
            #[cfg(feature = "billing")]
            Self::BillingWorkflow(_) => "remoteOrgWorkflow",
            #[cfg(feature = "billing")]
            Self::RootBillingAdmin(_) => "remoteRootAdmin",
        }
    }

    pub(crate) const fn operation_name(&self) -> &'static str {
        match self {
            Self::ContainerMutation(s) => s.operation_name(),
            Self::ContainerDeletePurge(s) => s.operation_name(),
            Self::AuthWorkflow(s) => s.operation_name(),
            Self::OrgWorkflow(s) => s.operation_name(),
            Self::RootAdmin(s) => s.operation_name(),
            #[cfg(feature = "billing")]
            Self::BillingWorkflow(_) => "billing",
            #[cfg(feature = "billing")]
            Self::RootBillingAdmin(s) => s.operation_name(),
        }
    }
}

impl fmt::Debug for RemoteTapeSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RemoteTapeSpec")
            .field("kind", &self.workflow_kind())
            .field("operation", &self.operation_name())
            .finish()
    }
}

/// Per-page state for step-driven `syncOrgReadModel` (zero SQLite replay).
#[derive(Debug)]
pub(crate) struct OrgReadModelSyncOpState {
    pub(crate) workflow_id: u64,
    pub(crate) request_id: u64,
    pub(crate) session_user_id: Option<String>,
    pub(crate) organization_id: String,
    pub(crate) requester_user_id: String,
    pub(crate) now_iso: String,
    pub(crate) path_and_query: String,
    pub(crate) reconciler: OrgReadModelReconciler,
    /// Trust epoch when the request in flight was sent, until the pass starts over.
    pub(crate) sent_at_epoch: Option<u64>,
    pub(crate) background: bool,
    /// Prior failed background attempts carried into this pass for backoff growth.
    pub(crate) bg_attempts: u32,
    /// Whether this background pass was triggered by access revocation (retried even after switch).
    pub(crate) bg_revocation: bool,
}

/// What [`crate::sync::sync_runtime::WasmSyncRuntime`] needs to start a remote workflow.
pub(crate) struct RemoteWorkflowStart {
    pub(crate) spec: RemoteTapeSpec,
    pub(crate) now_ms: u64,
    pub(crate) now_iso: String,
    pub(crate) claim_token_digest: Option<[u8; 32]>,
}

/// Slots under which a workflow may replay its requests. Each one keeps every
/// other operation out, because the replay repeats its steps against live rows
/// and diverges if they changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TapeSlot {
    Exclusive,
    SessionRenewal,
    Logout,
}

impl TapeSlot {
    pub(crate) const fn class(self) -> HttpSlotClass {
        match self {
            Self::Exclusive => HttpSlotClass::ForegroundExclusive,
            Self::SessionRenewal => HttpSlotClass::SessionRenewal,
            Self::Logout => HttpSlotClass::Logout,
        }
    }
}

/// A workflow that replays its requests, and everything its steps share.
pub(crate) struct TapeRun {
    pub(crate) spec: RemoteTapeSpec,
    pub(crate) now_ms: u64,
    pub(crate) now_iso: String,
    pub(crate) completed: Vec<RecordedHttpStep>,
    pub(crate) rng_tape: Zeroizing<Vec<u8>>,
    pub(crate) recite_snapshots: Vec<ReciteCandidateSnapshot>,
    pub(crate) initial_held_citations: Option<Box<HeldProjectionCitations>>,
    pub(crate) pinned_projections: Option<Box<PinnedProjections>>,
    /// Key-epoch hints snapshotted when the workflow started so mid-flight WS
    /// frames or disconnects cannot make replay diverge or swallow a newer hint.
    pub(crate) hinted_user_key_epochs: StringMap<u32>,
    pub(crate) precommit_replay: TapePrecommitReplay,
    /// Whether an incident was recorded for a step that went on all the same.
    pub(crate) has_recorded_refusal: bool,
    /// When a `Login` that already signed in stops waiting for enrollment.
    pub(crate) enrollment_deadline_ms: Option<u64>,
    /// When a committed `RemoveDevice` stops waiting for inline personal-org rotation.
    pub(crate) removal_rotation_deadline_ms: Option<u64>,
}

/// In-flight tape-replayed remote workflow state.
pub(crate) struct TapeWorkflowOpState {
    pub(crate) slot: TapeSlot,
    pub(crate) workflow_id: u64,
    pub(crate) request_id: u64,
    pub(crate) session_user_id: Option<String>,
    pub(crate) claim_token_digest: Option<[u8; 32]>,
    pub(crate) pending_request_digest: [u8; 32],
    pub(crate) pending_request_mutating: bool,
    pub(crate) run: TapeRun,
}

/// In-flight state stored inside [`crate::sync::sync_effects::PendingHttpOp::RemoteWorkflow`].
pub(crate) enum RemoteWorkflowOpState {
    Tape(Box<TapeWorkflowOpState>),
    OrgReadModel(Box<OrgReadModelSyncOpState>),
    SteppedRead(Box<SteppedReadOpState>),
    RecoverDetachedAttachments(Box<RecoverDetachedAttachmentsOpState>),
    VerifiedRead(Box<VerifiedReadOpState>),
    PolicyHistorySlot(Box<PolicyHistorySlotOpState>),
    Answered(Box<AnsweredWorkflowOpState>),
    OrganizationCheck(Box<OrganizationCheckOpState>),
}

impl RemoteWorkflowOpState {
    pub(crate) const fn workflow_id(&self) -> u64 {
        match self {
            Self::Tape(st) => st.workflow_id,
            Self::OrgReadModel(st) => st.workflow_id,
            Self::SteppedRead(st) => st.workflow_id,
            Self::RecoverDetachedAttachments(st) => st.workflow_id,
            Self::VerifiedRead(st) => st.workflow_id,
            Self::PolicyHistorySlot(st) => st.workflow_id,
            Self::Answered(st) => st.workflow_id,
            Self::OrganizationCheck(st) => st.workflow_id,
        }
    }

    pub(crate) const fn request_id(&self) -> u64 {
        match self {
            Self::Tape(st) => st.request_id,
            Self::OrgReadModel(st) => st.request_id,
            Self::SteppedRead(st) => st.request_id,
            Self::RecoverDetachedAttachments(st) => st.request_id,
            Self::VerifiedRead(st) => st.request_id,
            Self::PolicyHistorySlot(st) => st.request_id,
            Self::Answered(st) => st.request_id,
            Self::OrganizationCheck(st) => st.request_id,
        }
    }

    pub(crate) const fn workflow_kind(&self) -> &'static str {
        match self {
            Self::Tape(st) => st.run.spec.workflow_kind(),
            Self::OrgReadModel(_) | Self::OrganizationCheck(_) | Self::PolicyHistorySlot(_) => {
                "remoteOrgWorkflow"
            }
            Self::SteppedRead(_) | Self::RecoverDetachedAttachments(_) => "remoteContainerMutation",
            Self::VerifiedRead(st) => st.workflow.names.kind,
            Self::Answered(st) => st.workflow.spec.workflow_kind(),
        }
    }

    pub(crate) fn server_may_have_committed(&self) -> bool {
        match self {
            Self::Tape(st) => {
                st.pending_request_mutating
                    || st
                        .run
                        .completed
                        .iter()
                        .any(RecordedHttpStep::server_may_have_committed)
            }
            Self::Answered(st) => st.server_may_have_committed(),
            Self::OrgReadModel(_)
            | Self::OrganizationCheck(_)
            | Self::SteppedRead(_)
            | Self::RecoverDetachedAttachments(_)
            | Self::VerifiedRead(_)
            | Self::PolicyHistorySlot(_) => false,
        }
    }

    pub(crate) const fn operation_name(&self) -> &'static str {
        match self {
            Self::Tape(st) => st.run.spec.operation_name(),
            Self::OrgReadModel(_) => "syncReadModel",
            Self::OrganizationCheck(st) => st.operation_name(),
            Self::SteppedRead(st) => st.read.operation().wire_name(),
            Self::RecoverDetachedAttachments(_) => "recoverDetachedAttachments",
            Self::VerifiedRead(st) => st.workflow.names.operation,
            Self::PolicyHistorySlot(_) => "loadPolicyHistoryPage",
            Self::Answered(st) => st.workflow.spec.operation_name(),
        }
    }

    pub(crate) const fn is_background(&self) -> bool {
        match self {
            Self::OrgReadModel(st) => st.background,
            Self::OrganizationCheck(_) => true,
            _ => false,
        }
    }
}

impl fmt::Debug for RemoteWorkflowOpState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Tape(st) => write!(
                f,
                "Tape(req={}, steps={})",
                st.request_id,
                st.run.completed.len()
            ),
            Self::OrgReadModel(st) => write!(
                f,
                "OrgReadModel(req={}, org={})",
                st.request_id, st.organization_id
            ),
            Self::SteppedRead(st) => write!(
                f,
                "{}(req={})",
                st.read.operation().wire_name(),
                st.request_id
            ),
            Self::RecoverDetachedAttachments(st) => {
                write!(f, "RecoverDetachedAttachments(req={})", st.request_id)
            }
            Self::VerifiedRead(st) => write!(f, "{st:?}"),
            Self::PolicyHistorySlot(st) => write!(f, "{st:?}"),
            Self::Answered(st) => write!(f, "{st:?}"),
            Self::OrganizationCheck(st) => write!(f, "{st:?}"),
        }
    }
}

const SAVEPOINT_BEGIN_SQL: &str = "SAVEPOINT tearleads_remote_wf_step";
const SAVEPOINT_ROLLBACK_SQL: &str = "ROLLBACK TO SAVEPOINT tearleads_remote_wf_step";
const SAVEPOINT_RELEASE_SQL: &str = "RELEASE SAVEPOINT tearleads_remote_wf_step";

#[inline(never)]
fn exec_savepoint_sql<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &'static str,
) -> Result<(), PortError> {
    storage
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })
        .map(|_| ())
}

#[inline(never)]
fn abort_commit_savepoint<S: StoragePort + ?Sized>(storage: &mut S) {
    let _ = exec_savepoint_sql(storage, SAVEPOINT_ROLLBACK_SQL);
    let _ = exec_savepoint_sql(storage, SAVEPOINT_RELEASE_SQL);
}

fn savepoint_error_outcome(err: &PortError, may_have_committed: bool) -> RemoteStepOutcome {
    RemoteStepOutcome::Finished {
        ok: false,
        payload: encode_sync_error_payload(&SyncError::Port(err.clone()), may_have_committed),
        invalidate_slices: Vec::new(),
    }
}

#[inline(never)]
fn finish_remote_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    outcome: RemoteStepOutcome,
    keeps_rows: bool,
    may_have_committed: bool,
) -> RemoteStepOutcome {
    if keeps_rows && matches!(outcome, RemoteStepOutcome::Finished { ok: true, .. }) {
        if let Err(err) = exec_savepoint_sql(storage, SAVEPOINT_RELEASE_SQL) {
            abort_commit_savepoint(storage);
            return savepoint_error_outcome(&err, may_have_committed);
        }
        return outcome;
    }
    abort_commit_savepoint(storage);
    outcome
}

/// Returns `true` when any recorded step in `steps` may have committed on the server.
pub(crate) fn steps_may_have_committed(steps: &[RecordedHttpStep]) -> bool {
    steps
        .iter()
        .any(RecordedHttpStep::server_may_have_committed)
}

/// Runs `f` inside a SQLite `SAVEPOINT`, committing only on `Finished { ok: true, .. }`.
pub(crate) fn run_in_remote_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    may_have_committed: bool,
    f: impl FnOnce(&mut S) -> RemoteStepOutcome,
) -> RemoteStepOutcome {
    run_in_savepoint_keeping(storage, true, may_have_committed, f)
}

/// Like [`run_in_remote_savepoint`], but undoes every write unless `keeps_rows`.
pub(crate) fn run_in_savepoint_keeping<S: StoragePort + ?Sized>(
    storage: &mut S,
    keeps_rows: bool,
    may_have_committed: bool,
    f: impl FnOnce(&mut S) -> RemoteStepOutcome,
) -> RemoteStepOutcome {
    if let Err(err) = exec_savepoint_sql(storage, SAVEPOINT_BEGIN_SQL) {
        return savepoint_error_outcome(&err, may_have_committed);
    }
    let outcome = f(storage);
    finish_remote_savepoint(storage, outcome, keeps_rows, may_have_committed)
}

/// Runs one step of a verified read inside a `SAVEPOINT`, keeping its writes
/// only if it succeeds.
pub(crate) fn run_in_commit_savepoint<S, T, F>(storage: &mut S, f: F) -> Result<T, SyncError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut S) -> Result<T, SyncError>,
{
    exec_savepoint_sql(storage, SAVEPOINT_BEGIN_SQL)?;
    match f(storage) {
        Ok(value) => match exec_savepoint_sql(storage, SAVEPOINT_RELEASE_SQL) {
            Ok(()) => Ok(value),
            Err(err) => {
                abort_commit_savepoint(storage);
                Err(err.into())
            }
        },
        Err(err) => {
            abort_commit_savepoint(storage);
            Err(err)
        }
    }
}
