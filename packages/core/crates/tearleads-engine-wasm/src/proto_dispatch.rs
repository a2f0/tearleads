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
use crate::session_state::WasmEngineState;

/// Package prefix owned by stateful `tearleads-engine-wasm` Protobuf services.
pub const ENGINE_METHOD_PREFIX: &str = "tearleads.engine.";

/// Native-only test control RPC adjusting sync lane and refused-move backoff.
#[cfg(not(target_arch = "wasm32"))]
const TEST_SET_LANE_BACKOFF_METHOD: &str = "tearleads.engine.v1.EngineTestControl/SetLaneBackoff";

/// Structured error converted into `tearleads.core.v1.ErrorResponse`.
#[derive(Debug)]
pub(crate) struct EngineProtoError {
    pub(crate) code: ErrorCode,
    pub(crate) message: String,
}

impl EngineProtoError {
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
        Self {
            code: ErrorCode::InvalidArgument,
            message: message.into(),
        }
    }

    pub(crate) fn from_cmd_err((tag, message): (&'static str, String)) -> Self {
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
            "resource_exhausted" | "backup_session_limit" => ErrorCode::ResourceExhausted,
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

/// Converts a `usize` to `u32`, saturating at `u32::MAX`.
pub(crate) fn usize_to_u32(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

/// Validates that a required Protobuf string field is non-empty.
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
/// `Some("")` is rejected to match the JSON `opt_str` contract.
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
pub fn dispatch_engine_proto_owned_with_state<H: EngineHostCallbacks>(
    host: &H,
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
pub fn dispatch_engine_proto_with_state<H: EngineHostCallbacks>(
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
    if method == TEST_SET_LANE_BACKOFF_METHOD {
        return handle_set_lane_backoff(state, payload);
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

#[cfg(not(target_arch = "wasm32"))]
fn handle_set_lane_backoff(state: &mut WasmEngineState, payload: &[u8]) -> RpcResponse {
    let Some((base_slice, max_slice)) = payload.split_at_checked(8) else {
        return error_response(
            ErrorCode::InvalidArgument,
            "SetLaneBackoff payload must be 16 little-endian bytes (base_ms, max_ms)".to_owned(),
        );
    };
    let (Ok(base_bytes), Ok(max_bytes)) = (
        <[u8; 8]>::try_from(base_slice),
        <[u8; 8]>::try_from(max_slice),
    ) else {
        return error_response(
            ErrorCode::InvalidArgument,
            "SetLaneBackoff payload must be 16 little-endian bytes (base_ms, max_ms)".to_owned(),
        );
    };
    let base_ms = u64::from_le_bytes(base_bytes);
    let max_ms = u64::from_le_bytes(max_bytes);
    if base_ms == 0 || max_ms < base_ms {
        return error_response(
            ErrorCode::InvalidArgument,
            "SetLaneBackoff requires base_ms >= 1 and max_ms >= base_ms".to_owned(),
        );
    }
    state.set_lane_backoff_ms(base_ms, max_ms);
    RpcResponse {
        result: Some(rpc_response::Result::Payload(Vec::new())),
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    use tearleads_engine::sync::coordinator::SyncEngineConfig;
    use tearleads_proto::engine::v1::SyncInitRequest;

    struct DummyHost;

    impl EngineHostCallbacks for DummyHost {
        fn sql_exec(&self, _request: &[u8]) -> Vec<u8> {
            Vec::new()
        }
        fn blob_op(&self, _request: &[u8]) -> Vec<u8> {
            Vec::new()
        }
        fn now_ms(&self) -> u64 {
            1_000
        }
        fn fill_random(&self, dst: &mut [u8]) -> Result<(), tearleads_client::ports::PortError> {
            dst.fill(0);
            Ok(())
        }
    }

    fn call_set_backoff(
        state: &mut WasmEngineState,
        payload: Vec<u8>,
    ) -> Result<RpcResponse, String> {
        let req = RpcRequest {
            method: TEST_SET_LANE_BACKOFF_METHOD.to_owned(),
            payload,
        };
        let bytes = dispatch_engine_proto_with_state(&DummyHost, state, &req.encode_to_vec());
        RpcResponse::decode(bytes.as_slice()).map_err(|err| err.to_string())
    }

    #[test]
    fn set_lane_backoff_validates_and_applies_across_sync_init() -> Result<(), String> {
        let mut state = WasmEngineState::new();
        let bad_len = call_set_backoff(&mut state, vec![0; 8])?;
        assert!(matches!(
            bad_len.result,
            Some(rpc_response::Result::Error(_))
        ));
        let bad_zero = call_set_backoff(
            &mut state,
            [0_u64.to_le_bytes(), 500_u64.to_le_bytes()].concat(),
        )?;
        assert!(matches!(
            bad_zero.result,
            Some(rpc_response::Result::Error(_))
        ));
        let bad_order = call_set_backoff(
            &mut state,
            [500_u64.to_le_bytes(), 100_u64.to_le_bytes()].concat(),
        )?;
        assert!(matches!(
            bad_order.result,
            Some(rpc_response::Result::Error(_))
        ));

        let ok = call_set_backoff(
            &mut state,
            [100_u64.to_le_bytes(), 1_000_u64.to_le_bytes()].concat(),
        )?;
        assert!(matches!(ok.result, Some(rpc_response::Result::Payload(_))));

        let init_req = RpcRequest {
            method: "tearleads.engine.v1.EngineSyncService/SyncInit".to_owned(),
            payload: SyncInitRequest {
                api_origin: "https://api.tearleads.test".to_owned(),
                app_kind: Some("documents".to_owned()),
                user_id: "u1".to_owned(),
                device_id: "d1".to_owned(),
            }
            .encode_to_vec(),
        };
        let _ = dispatch_engine_proto_with_state(&DummyHost, &mut state, &init_req.encode_to_vec());
        let rt = state.sync.as_mut().ok_or("sync initialized")?;
        assert_eq!(rt.engine.scheduler().backoff_bounds(), (100, 1_000));
        assert_eq!(rt.record_adoption_retry_backoff("ctr-1", 10_000), 10_100);
        assert_eq!(rt.record_adoption_retry_backoff("ctr-1", 10_100), 10_300);

        // Updating after SyncInit updates the live scheduler too.
        let ok2 = call_set_backoff(
            &mut state,
            [50_u64.to_le_bytes(), 250_u64.to_le_bytes()].concat(),
        )?;
        assert!(matches!(ok2.result, Some(rpc_response::Result::Payload(_))));
        let rt_after = state.sync.as_ref().ok_or("sync present")?;
        assert_eq!(rt_after.engine.scheduler().backoff_bounds(), (50, 250));
        // Default state without SetLaneBackoff stays at (2_000, 60_000).
        let default_rt = crate::sync_runtime::WasmSyncRuntime::new(SyncEngineConfig {
            api_origin: "https://api.tearleads.test".to_owned(),
            app_kind: "documents".to_owned(),
            user_id: "u1".to_owned(),
            device_id: "d1".to_owned(),
        });
        assert_eq!(
            default_rt.engine.scheduler().backoff_bounds(),
            (2_000, 60_000)
        );
        Ok(())
    }
}
