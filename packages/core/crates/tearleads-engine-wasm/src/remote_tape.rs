//! Savepoint rollback-on-yield wrapper, shared parameter codecs, and state
//! types for step-driven remote workflows on
//! [`crate::sync_runtime::WasmSyncRuntime`].

use std::fmt;

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpMethod, HttpRequest, HttpResponse, PortError, SqlQuery, StoragePort,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::admin::org_read_model::OrgReadModelReconciler;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use zeroize::{Zeroize as _, Zeroizing};

use crate::commands_container_delete_purge::ContainerDeletePurgeSpec;
use crate::commands_remote_auth::AuthWorkflowSpec;
use crate::commands_remote_containers::ContainerMutationSpec;
use crate::commands_remote_org::OrgWorkflowSpec;
use crate::commands_remote_root::RootAdminSpec;

/// Hard upper bound on HTTP round-trips for a single tape-driven remote workflow.
pub(crate) const MAX_REMOTE_WORKFLOW_STEPS: usize = 32;
const REMOTE_SAVEPOINT_NAME: &str = "tearleads_remote_wf_step";

/// One recorded HTTP exchange bound to the canonical SHA-256 digest of its
/// originating request. Response body bytes are zeroized automatically on drop
/// so secrets (e.g. 2FA setup secrets or recovery codes) do not linger in memory.
#[derive(Debug)]
pub(crate) struct RecordedHttpStep {
    pub(crate) request_digest: [u8; 32],
    pub(crate) mutating: bool,
    pub(crate) response: Result<HttpResponse, PortError>,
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
}

impl RemoteTapeSpec {
    pub(crate) const fn workflow_kind(&self) -> &'static str {
        match self {
            Self::ContainerMutation(_) => "remoteContainerMutation",
            Self::ContainerDeletePurge(_) => "containerDeletePurge",
            Self::AuthWorkflow(_) => "remoteAuthWorkflow",
            Self::OrgWorkflow(_) => "remoteOrgWorkflow",
            Self::RootAdmin(_) => "remoteRootAdmin",
        }
    }

    pub(crate) const fn operation_name(&self) -> &'static str {
        match self {
            Self::ContainerMutation(s) => s.operation_name(),
            Self::ContainerDeletePurge(s) => s.operation_name(),
            Self::AuthWorkflow(s) => s.operation_name(),
            Self::OrgWorkflow(s) => s.operation_name(),
            Self::RootAdmin(s) => s.operation_name(),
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
    pub(crate) now_iso: String,
    pub(crate) path_and_query: String,
    pub(crate) reconciler: OrgReadModelReconciler,
}

/// In-flight tape-replayed remote workflow state.
pub(crate) struct TapeWorkflowOpState {
    pub(crate) workflow_id: u64,
    pub(crate) request_id: u64,
    pub(crate) session_user_id: Option<String>,
    pub(crate) claim_token_digest: Option<[u8; 32]>,
    pub(crate) pending_request_digest: [u8; 32],
    pub(crate) pending_request_mutating: bool,
    pub(crate) now_ms: u64,
    pub(crate) now_iso: String,
    pub(crate) completed: Vec<RecordedHttpStep>,
    pub(crate) rng_tape: Zeroizing<Vec<u8>>,
    pub(crate) initial_held_citations: Option<Box<HeldProjectionCitations>>,
    pub(crate) spec: RemoteTapeSpec,
}

/// In-flight state stored inside [`crate::sync_effects::PendingHttpOp::RemoteWorkflow`].
pub(crate) enum RemoteWorkflowOpState {
    Tape(Box<TapeWorkflowOpState>),
    OrgReadModel(Box<OrgReadModelSyncOpState>),
}

impl RemoteWorkflowOpState {
    pub(crate) const fn workflow_id(&self) -> u64 {
        match self {
            Self::Tape(st) => st.workflow_id,
            Self::OrgReadModel(st) => st.workflow_id,
        }
    }

    pub(crate) const fn request_id(&self) -> u64 {
        match self {
            Self::Tape(st) => st.request_id,
            Self::OrgReadModel(st) => st.request_id,
        }
    }

    pub(crate) const fn workflow_kind(&self) -> &'static str {
        match self {
            Self::Tape(st) => st.spec.workflow_kind(),
            Self::OrgReadModel(_) => "remoteOrgWorkflow",
        }
    }

    pub(crate) fn server_may_have_committed(&self) -> bool {
        match self {
            Self::Tape(st) => {
                st.pending_request_mutating
                    || st
                        .completed
                        .iter()
                        .any(RecordedHttpStep::server_may_have_committed)
            }
            Self::OrgReadModel(_) => false,
        }
    }

    pub(crate) const fn operation_name(&self) -> &'static str {
        match self {
            Self::Tape(st) => st.spec.operation_name(),
            Self::OrgReadModel(_) => "syncReadModel",
        }
    }
}

impl fmt::Debug for RemoteWorkflowOpState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Tape(st) => f
                .debug_struct("RemoteWorkflowOpState::Tape")
                .field("request_id", &st.request_id)
                .field("completed_steps", &st.completed.len())
                .field("spec", &st.spec)
                .finish(),
            Self::OrgReadModel(st) => f
                .debug_struct("RemoteWorkflowOpState::OrgReadModel")
                .field("request_id", &st.request_id)
                .field("organization_id", &st.organization_id)
                .finish(),
        }
    }
}

/// Runs `f` inside a SQLite `SAVEPOINT`, rolling back all intermediate writes
/// whenever `f` yields, diverges, or finishes with `ok: false`, and committing
/// atomically only when `f` completes with `Finished { ok: true, .. }`.
pub(crate) fn run_in_remote_savepoint<S, F>(storage: &mut S, f: F) -> RemoteStepOutcome
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut S) -> RemoteStepOutcome,
{
    if let Err(err) = storage.exec(&SqlQuery {
        sql: format!("SAVEPOINT {REMOTE_SAVEPOINT_NAME}"),
        bindings: Vec::new(),
    }) {
        return RemoteStepOutcome::Finished {
            ok: false,
            payload: json!({ "error": err.to_string() }),
            invalidate_slices: Vec::new(),
        };
    }
    let outcome = f(storage);
    match &outcome {
        RemoteStepOutcome::Yield(_)
        | RemoteStepOutcome::Diverged { .. }
        | RemoteStepOutcome::Finished { ok: false, .. } => {
            let _ = storage.exec(&SqlQuery {
                sql: format!("ROLLBACK TO SAVEPOINT {REMOTE_SAVEPOINT_NAME}"),
                bindings: Vec::new(),
            });
            let _ = storage.exec(&SqlQuery {
                sql: format!("RELEASE SAVEPOINT {REMOTE_SAVEPOINT_NAME}"),
                bindings: Vec::new(),
            });
            outcome
        }
        RemoteStepOutcome::Finished { ok: true, .. } => {
            if let Err(err) = storage.exec(&SqlQuery {
                sql: format!("RELEASE SAVEPOINT {REMOTE_SAVEPOINT_NAME}"),
                bindings: Vec::new(),
            }) {
                let _ = storage.exec(&SqlQuery {
                    sql: format!("ROLLBACK TO SAVEPOINT {REMOTE_SAVEPOINT_NAME}"),
                    bindings: Vec::new(),
                });
                let _ = storage.exec(&SqlQuery {
                    sql: format!("RELEASE SAVEPOINT {REMOTE_SAVEPOINT_NAME}"),
                    bindings: Vec::new(),
                });
                return RemoteStepOutcome::Finished {
                    ok: false,
                    payload: json!({ "error": err.to_string() }),
                    invalidate_slices: Vec::new(),
                };
            }
            outcome
        }
    }
}

/// Encodes a [`SyncError`] into a compact JSON error payload with optional
/// HTTP `status`, structured `errorCode`, and `serverMayHaveCommitted: true`
/// when a prior mutating request in the workflow may already have committed.
#[inline(never)]
pub(crate) fn encode_sync_error_payload(err: &SyncError, server_may_have_committed: bool) -> Value {
    let mut payload = match err {
        SyncError::HttpStatus {
            status,
            code,
            message,
            ..
        } => json!({
            "error": message,
            "status": status,
            "errorCode": code,
        }),
        SyncError::TwoFactorRequired { code, message, .. } => json!({
            "error": message,
            "status": 403,
            "errorCode": code,
        }),
        SyncError::PaymentRequired {
            organization_id,
            message,
        } => json!({
            "error": message,
            "status": 402,
            "errorCode": "payment_required",
            "organizationId": organization_id,
        }),
        SyncError::AccountSuspended(message) => json!({
            "error": message,
            "status": 403,
            "errorCode": "account_suspended",
        }),
        other => json!({ "error": other.to_string() }),
    };
    if server_may_have_committed && let Some(map) = payload.as_object_mut() {
        map.insert("serverMayHaveCommitted".to_owned(), Value::Bool(true));
    }
    payload
}

/// Formats a finished remote workflow envelope for `lastWorkflowResult`.
#[inline(never)]
pub(crate) fn encode_remote_workflow_result(
    kind: &'static str,
    operation: &'static str,
    request_id: Option<u64>,
    ok: bool,
    payload: Value,
) -> Value {
    encode_remote_workflow_result_flagged(kind, operation, request_id, ok, payload, false)
}

/// Formats a finished remote workflow envelope for `lastWorkflowResult`,
/// optionally marking `sensitiveResultAvailable: true` when secret fields were
/// stripped from broadcast status and stashed for one-shot caller claim.
#[inline(never)]
pub(crate) fn encode_remote_workflow_result_flagged(
    kind: &'static str,
    operation: &'static str,
    request_id: Option<u64>,
    ok: bool,
    payload: Value,
    sensitive_result_available: bool,
) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("kind".to_owned(), Value::String(kind.to_owned()));
    map.insert("operation".to_owned(), Value::String(operation.to_owned()));
    if let Some(id) = request_id {
        map.insert("requestId".to_owned(), Value::from(id));
    }
    map.insert("ok".to_owned(), Value::Bool(ok));
    if sensitive_result_available {
        map.insert("sensitiveResultAvailable".to_owned(), Value::Bool(true));
    }
    if ok {
        map.insert("data".to_owned(), payload);
    } else if let Value::Object(err_fields) = payload {
        for (k, v) in err_fields {
            map.insert(k, v);
        }
    } else {
        map.insert("error".to_owned(), payload);
    }
    Value::Object(map)
}

/// Encodes a terminal replay-divergence error workflow result, distinguishing
/// pure-read/rejected divergences from those where a mutating server request
/// may already have committed (`replay_diverged_outcome_unknown`).
pub(crate) fn encode_diverged_result(
    kind: &'static str,
    operation: &'static str,
    request_id: Option<u64>,
    msg: &str,
    server_may_have_committed: bool,
) -> Value {
    let code = if server_may_have_committed {
        "replay_diverged_outcome_unknown"
    } else {
        "replay_diverged"
    };
    encode_remote_workflow_result(
        kind,
        operation,
        request_id,
        false,
        json!({ "error": msg, "errorCode": code, "serverMayHaveCommitted": server_may_have_committed }),
    )
}

/// Appends an `InvalidateSlices` host effect when `slice_keys` is non-empty.
pub(crate) fn push_invalidation_effect(
    effects: &mut Vec<tearleads_client::execution::HostEffect>,
    slice_keys: &[&'static str],
) {
    if !slice_keys.is_empty() {
        effects.push(tearleads_client::execution::HostEffect::InvalidateSlices {
            slice_keys: slice_keys.iter().map(|s| (*s).to_owned()).collect(),
        });
    }
}

/// Decodes a required canonical-base64 byte field.
#[inline(never)]
pub(crate) fn req_b64_bytes(
    params: &Value,
    field: &str,
) -> Result<Vec<u8>, (&'static str, String)> {
    let raw = params
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ("invalid_params", format!("missing non-empty '{field}'")))?;
    decode_canonical_base64(raw).ok_or_else(|| {
        (
            "invalid_params",
            format!("'{field}' must be canonical base64"),
        )
    })
}

/// Decodes a required canonical-base64 secret into [`Zeroizing<Vec<u8>>`].
#[inline(never)]
pub(crate) fn req_b64_secret(
    params: &Value,
    field: &str,
) -> Result<Zeroizing<Vec<u8>>, (&'static str, String)> {
    req_b64_bytes(params, field).map(Zeroizing::new)
}

/// Decodes an optional positive `u32` parameter.
#[inline(never)]
pub(crate) fn opt_u32(params: &Value, field: &str) -> Result<Option<u32>, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .map(Some)
            .ok_or_else(|| {
                (
                    "invalid_params",
                    format!("'{field}' must be a non-negative 32-bit integer"),
                )
            }),
    }
}

/// Decodes an optional `bool` parameter (`Option<bool>`).
#[inline(never)]
pub(crate) fn opt_bool_tri(
    params: &Value,
    field: &str,
) -> Result<Option<bool>, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(("invalid_params", format!("'{field}' must be a boolean"))),
    }
}
