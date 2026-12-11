//! Savepoint rollback-on-yield wrapper, shared parameter codecs, and state
//! types for step-driven remote workflows on
//! [`crate::sync_runtime::WasmSyncRuntime`].

use std::fmt;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError, SqlQuery, StoragePort};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::admin::org_read_model::OrgReadModelReconciler;
use tearleads_engine::sync::SyncError;
use zeroize::Zeroizing;

use crate::commands_remote_auth::AuthWorkflowSpec;
use crate::commands_remote_containers::ContainerMutationSpec;
use crate::commands_remote_org::OrgWorkflowSpec;
use crate::commands_remote_root::RootAdminSpec;

/// Hard upper bound on HTTP round-trips for a single tape-driven remote workflow.
pub(crate) const MAX_REMOTE_WORKFLOW_STEPS: usize = 32;
const REMOTE_SAVEPOINT_NAME: &str = "tearleads_remote_wf_step";

/// Terminal or intermediate step returned by a remote workflow execution pass.
#[derive(Debug)]
pub(crate) enum RemoteStepOutcome {
    /// Workflow needs the host to perform an HTTP request and resume via
    /// `syncDeliverHttpResponse` / `syncDeliverHttpError`.
    Yield(HttpRequest),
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
    AuthWorkflow(Box<AuthWorkflowSpec>),
    OrgWorkflow(Box<OrgWorkflowSpec>),
    RootAdmin(Box<RootAdminSpec>),
}

impl RemoteTapeSpec {
    pub(crate) const fn workflow_kind(&self) -> &'static str {
        match self {
            Self::ContainerMutation(_) => "remoteContainerMutation",
            Self::AuthWorkflow(_) => "remoteAuthWorkflow",
            Self::OrgWorkflow(_) => "remoteOrgWorkflow",
            Self::RootAdmin(_) => "remoteRootAdmin",
        }
    }

    pub(crate) const fn operation_name(&self) -> &'static str {
        match self {
            Self::ContainerMutation(s) => s.operation_name(),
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
    pub(crate) request_id: u64,
    pub(crate) organization_id: String,
    pub(crate) now_iso: String,
    pub(crate) path_and_query: String,
    pub(crate) reconciler: OrgReadModelReconciler,
}

/// In-flight state stored inside [`crate::sync_effects::PendingHttpOp::RemoteWorkflow`].
pub(crate) enum RemoteWorkflowOpState {
    Tape {
        request_id: u64,
        now_ms: u64,
        now_iso: String,
        completed: Vec<Result<HttpResponse, PortError>>,
        rng_tape: Zeroizing<Vec<u8>>,
        spec: RemoteTapeSpec,
    },
    OrgReadModel(Box<OrgReadModelSyncOpState>),
}

impl RemoteWorkflowOpState {
    pub(crate) const fn request_id(&self) -> u64 {
        match self {
            Self::Tape { request_id, .. } => *request_id,
            Self::OrgReadModel(st) => st.request_id,
        }
    }

    pub(crate) const fn workflow_kind(&self) -> &'static str {
        match self {
            Self::Tape { spec, .. } => spec.workflow_kind(),
            Self::OrgReadModel(_) => "remoteOrgWorkflow",
        }
    }

    pub(crate) const fn operation_name(&self) -> &'static str {
        match self {
            Self::Tape { spec, .. } => spec.operation_name(),
            Self::OrgReadModel(_) => "syncReadModel",
        }
    }
}

impl fmt::Debug for RemoteWorkflowOpState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Tape {
                request_id,
                completed,
                spec,
                ..
            } => f
                .debug_struct("RemoteWorkflowOpState::Tape")
                .field("request_id", request_id)
                .field("completed_steps", &completed.len())
                .field("spec", spec)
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
/// when `f` yields for another HTTP step and committing atomically when `f`
/// reaches a terminal outcome.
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
        RemoteStepOutcome::Yield(_) => {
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
        RemoteStepOutcome::Finished { .. } => {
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
/// HTTP `status` and structured `errorCode`.
#[inline(never)]
pub(crate) fn encode_sync_error_payload(err: &SyncError) -> Value {
    match err {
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
    }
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
    let mut map = serde_json::Map::new();
    map.insert("kind".to_owned(), Value::String(kind.to_owned()));
    map.insert("operation".to_owned(), Value::String(operation.to_owned()));
    if let Some(id) = request_id {
        map.insert("requestId".to_owned(), Value::from(id));
    }
    map.insert("ok".to_owned(), Value::Bool(ok));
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
