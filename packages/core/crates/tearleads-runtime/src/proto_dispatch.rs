//! Stateful binary Protobuf RPC dispatcher (`tearleads.engine.*`) over
//! `tearleads-proto` generated `&mut self` service traits and dispatchers.
//!
//! Uses the same `tearleads.core.v1.RpcRequest` / `RpcResponse` wire envelope
//! as `tearleads-wasm` and `tearleads-ffi` so TypeScript and multi-language
//! generated clients share one `bytes -> bytes` transport contract.

#[cfg(feature = "billing")]
use tearleads_proto::engine::billing::v1::dispatch_engine_billing_service;
use tearleads_proto::engine::v1::{
    dispatch_engine_backup_service, dispatch_engine_blob_service,
    dispatch_engine_container_service, dispatch_engine_document_service,
    dispatch_engine_document_session_service, dispatch_engine_identity_service,
    dispatch_engine_org_service, dispatch_engine_query_service,
    dispatch_engine_remote_workflow_service, dispatch_engine_slice_service,
    dispatch_engine_sync_service, dispatch_engine_system_service,
    dispatch_engine_thumbnail_service,
};
use tearleads_proto::v1::{ErrorCode, ErrorResponse, RpcRequest, RpcResponse, rpc_response};
use tearleads_proto::{DecodeError, Message as _};
use zeroize::Zeroize as _;

use crate::host_bridge::EngineHostCallbacks;
use crate::host_dispatch::{ActiveStaticHostGuard, DynEngineHost, StaticEngineHost};
#[cfg(not(target_arch = "wasm32"))]
#[path = "proto_test_control.rs"]
pub(crate) mod test_control;
use crate::session_state::WasmEngineState;

/// Package prefix owned by stateful `tearleads-runtime` Protobuf services.
pub const ENGINE_METHOD_PREFIX: &str = "tearleads.engine.";

/// Structured error converted into `tearleads.core.v1.ErrorResponse`.
#[derive(Debug)]
pub(crate) struct EngineProtoError {
    pub(crate) code: ErrorCode,
    pub(crate) message: String,
}

impl EngineProtoError {
    #[inline(never)]
    #[allow(
        clippy::needless_pass_by_value,
        reason = "passed as fn(DecodeError) -> Self to generated service dispatchers"
    )]
    pub(crate) fn from_decode(err: DecodeError) -> Self {
        Self {
            code: ErrorCode::DecodeError,
            message: format!("failed to decode request payload: {err}"),
        }
    }

    pub(crate) fn invalid_argument(message: impl Into<String>) -> Self {
        Self::invalid_argument_owned(message.into())
    }

    #[inline(never)]
    fn invalid_argument_owned(message: String) -> Self {
        Self {
            code: ErrorCode::InvalidArgument,
            message,
        }
    }
}

/// A command reports an error as its tag and its text.
impl From<(&'static str, String)> for EngineProtoError {
    #[inline(never)]
    fn from((tag, message): (&'static str, String)) -> Self {
        let code = match tag {
            "invalid_params"
            | "invalid_input"
            | "integrity_error"
            | "local_seeding_disabled"
            | "unsaved_session_edits"
            | "read_only"
            | "relinked_elsewhere"
            | "remotely_purged"
            | "document_remotely_purged"
            | "document_relink_in_flight"
            | "org_sync_paused"
            | "pending_local_writes"
            | "container_create_in_flight"
            | "container_move_in_flight"
            | "sync_http_busy"
            | "sync_offline"
            | "sync_not_initialized"
            | "sync_not_started"
            | "sync_logged_out"
            | "sync_unauthenticated"
            | "sync_not_authenticated"
            | "sync_credentials_missing"
            | "enrollment_required"
            | "replacement_unverified"
            | "device_removed"
            | "blob_key_not_installed"
            | "equivocation_detected"
            | "policy_journal_error"
            | "session_not_open" => ErrorCode::InvalidArgument,
            "not_found" | "backup_session_not_found" => ErrorCode::NotFound,
            "resource_exhausted" | "backup_session_limit" | "storage_full" => {
                ErrorCode::ResourceExhausted
            }
            _ => ErrorCode::Internal,
        };
        let message = if tag.is_empty() || message.starts_with('[') {
            message
        } else {
            format!("[{tag}] {message}")
        };
        Self { code, message }
    }
}

/// Mutable per-call execution context implementing generated stateful
/// `tearleads.engine.*Handler` traits.
pub(crate) struct EngineDispatchCtx<'a, H: EngineHostCallbacks> {
    pub(crate) host: &'a H,
    pub(crate) state: &'a mut WasmEngineState,
}

/// Implements service methods that only call a function with the context and the request.
///
/// ```ignore
/// forward_engine_rpcs! { ctx, request;
///     sync_want_group_names(SyncWantGroupNamesRequest) -> SyncWantGroupNamesResponse
///         = handle_want_group_names(ctx, &request);
/// }
/// ```
macro_rules! forward_engine_rpcs {
    ($ctx:ident, $request:ident;
     $($method:ident($input:ty) -> $output:ty = $answer:expr;)+) => {
        $(
            fn $method(&mut self, $request: $input) -> Result<$output, Self::Error> {
                let $ctx = self;
                $answer
            }
        )+
    };
}
pub(crate) use forward_engine_rpcs;

/// Converts a `usize` to `u32`, saturating at `u32::MAX`.
pub(crate) fn usize_to_u32(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

/// Converts a `usize` to `u64`, saturating at `u64::MAX`.
pub(crate) fn usize_to_u64(value: usize) -> u64 {
    u64::try_from(value).unwrap_or(u64::MAX)
}

/// Validates that a required Protobuf string field is non-empty.
#[inline(never)]
pub(crate) fn require_non_empty<'a>(
    value: &'a str,
    field: &str,
) -> Result<&'a str, EngineProtoError> {
    if value.is_empty() {
        return Err(EngineProtoError::invalid_argument(format!(
            "missing required non-empty string field '{field}'"
        )));
    }
    Ok(value)
}

/// Validates that a required optional Protobuf string field is present and non-empty.
#[inline(never)]
pub(crate) fn require_opt_non_empty<'a>(
    value: Option<&'a str>,
    field: &str,
) -> Result<&'a str, EngineProtoError> {
    match value {
        Some(s) if !s.is_empty() => Ok(s),
        _ => Err(EngineProtoError::invalid_argument(format!(
            "missing required non-empty string field '{field}'"
        ))),
    }
}

/// Validates an optional positive integer limit, clamping to `max`.
#[inline(never)]
pub(crate) fn validate_opt_limit(
    value: Option<u32>,
    field: &str,
    default: usize,
    max: usize,
) -> Result<usize, EngineProtoError> {
    match value {
        None => Ok(default),
        Some(0) => Err(EngineProtoError::invalid_argument(format!(
            "optional field '{field}' must be at least 1"
        ))),
        Some(n) => Ok(usize::try_from(n).unwrap_or(max).min(max)),
    }
}

/// Validates an optional Protobuf string field: `None` is permitted, while
/// `Some("")` is rejected as malformed.
#[inline(never)]
pub(crate) fn validate_opt_non_empty<'a>(
    value: Option<&'a str>,
    field: &str,
) -> Result<Option<&'a str>, EngineProtoError> {
    match value {
        None => Ok(None),
        Some("") => Err(EngineProtoError::invalid_argument(format!(
            "optional field '{field}' must not be empty"
        ))),
        Some(non_empty) => Ok(Some(non_empty)),
    }
}

/// Dispatches an encoded `tearleads.core.v1.RpcRequest` against `host` and
/// mutable per-instance `state`, wiping the caller's request buffer before
/// returning the encoded `tearleads.core.v1.RpcResponse`.
#[must_use]
pub fn dispatch_engine_proto_owned_with_state(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    mut request_bytes: Vec<u8>,
) -> Vec<u8> {
    let response = dispatch_engine_proto_with_state(host, state, &request_bytes);
    request_bytes.zeroize();
    response
}

/// Dispatches an encoded `tearleads.core.v1.RpcRequest` targeting
/// `tearleads.engine.*` against `host` and mutable per-instance `state`,
/// returning an encoded `tearleads.core.v1.RpcResponse`.
#[must_use]
pub fn dispatch_engine_proto_with_state(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    request_bytes: &[u8],
) -> Vec<u8> {
    let dyn_host = DynEngineHost(host);
    dispatch_engine_proto_inner(&dyn_host, state, request_bytes)
}

/// Dispatches an encoded `tearleads.core.v1.RpcRequest` targeting
/// `tearleads.engine.*` against a `'static` [`EngineHostCallbacks`]
/// implementation and mutable per-instance `state`, returning an encoded
/// `tearleads.core.v1.RpcResponse`.
///
/// Prefer this entry point for stateless zero-sized hosts (such as the
/// `wasm32` Dedicated Worker bridge) so internal handlers drop the host
/// pointer argument while keeping monomorphization inside `tearleads-runtime`.
#[must_use]
pub fn dispatch_engine_proto_with_static_host(
    host: &'static dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    request_bytes: &[u8],
) -> Vec<u8> {
    let _guard = ActiveStaticHostGuard::enter(host);
    let proxy = StaticEngineHost;
    dispatch_engine_proto_inner(&proxy, state, request_bytes)
}

fn dispatch_engine_proto_inner<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    request_bytes: &[u8],
) -> Vec<u8> {
    let mut request = RpcRequest::default();
    let response = match request.merge(request_bytes) {
        Ok(()) => dispatch_decoded_request(host, state, &request),
        Err(err) => error_response(
            ErrorCode::DecodeError,
            format!("failed to decode request: {err}"),
        ),
    };
    response.encode_to_vec()
}

type EngineServiceDispatcher<'ctx, H> = fn(
    &mut EngineDispatchCtx<'ctx, H>,
    &str,
    &[u8],
    fn(DecodeError) -> EngineProtoError,
) -> Option<Result<Vec<u8>, EngineProtoError>>;

fn dispatch_decoded_request<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    request: &RpcRequest,
) -> RpcResponse {
    let method = request.method.as_str();
    let payload = request.payload.as_slice();
    state.begin_command();
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(resp) = test_control::dispatch_test_control(state, method, payload) {
        return resp;
    }
    let mut ctx = EngineDispatchCtx { host, state };
    let dispatchers: &[EngineServiceDispatcher<'_, H>] = &[
        dispatch_engine_system_service,
        dispatch_engine_blob_service,
        dispatch_engine_thumbnail_service,
        dispatch_engine_slice_service,
        dispatch_engine_backup_service,
        dispatch_engine_container_service,
        dispatch_engine_document_service,
        dispatch_engine_document_session_service,
        dispatch_engine_query_service,
        dispatch_engine_identity_service,
        dispatch_engine_org_service,
        dispatch_engine_sync_service,
        dispatch_engine_remote_workflow_service,
        #[cfg(feature = "dev-services")]
        tearleads_proto::engine::v1::dispatch_engine_vfs_service,
        #[cfg(feature = "billing")]
        dispatch_engine_billing_service,
    ];
    let dispatched = dispatchers
        .iter()
        .find_map(|dispatch| dispatch(&mut ctx, method, payload, EngineProtoError::from_decode));

    match dispatched {
        Some(Ok(bytes)) => RpcResponse {
            result: Some(rpc_response::Result::Payload(bytes)),
        },
        Some(Err(err)) => error_response(err.code, err.message),
        None => error_response(
            ErrorCode::Unimplemented,
            format!("unimplemented engine RPC method: {method}"),
        ),
    }
}

fn error_response(code: ErrorCode, message: String) -> RpcResponse {
    RpcResponse {
        result: Some(rpc_response::Result::Error(ErrorResponse {
            code: code.into(),
            message,
        })),
    }
}
