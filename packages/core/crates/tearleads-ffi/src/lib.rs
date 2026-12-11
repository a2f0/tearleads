//! Native host FFI adapter boundary over `tearleads-core`, `tearleads-client`,
//! and `tearleads-viewmodels`.
//!
//! Exposes the same unified Protobuf RPC routing as `tearleads-wasm` for native
//! mobile (`UniFFI` Swift/Kotlin), desktop, and CLI hosts with zero `wasm-bindgen`
//! or `WebView` dependencies, plus non-`wasm32` native bulk-crypto and host
//! runtime composition (`native_crypto`, `native_host`, `native_drivers`).

/// Native hardware-accelerated [`tearleads_client::ports::BulkCryptoPort`]
/// adapter and `.tbu` v19 backup chunk AEAD helpers (non-`wasm32` targets).
#[cfg(not(target_arch = "wasm32"))]
pub mod native_crypto;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod native_drivers;
/// Validated native host runtime composing all seven I/O ports and in-process
/// `ViewModel` sessions (non-`wasm32` targets).
#[cfg(not(target_arch = "wasm32"))]
pub mod native_host;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod native_tests;

use tearleads_proto::Message as _;
use tearleads_proto::v1::{ErrorCode, ErrorResponse, RpcRequest, RpcResponse, rpc_response};
use zeroize::Zeroize as _;

/// Semantic version of the native FFI boundary crate.
pub const FFI_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Dispatches an encoded `tearleads.core.v1.RpcRequest` across the core,
/// client-engine, and `ViewModel` service namespaces, wiping the caller's request
/// buffer before returning the encoded `RpcResponse`.
#[must_use]
pub fn dispatch_owned_bytes(mut request_bytes: Vec<u8>) -> Vec<u8> {
    let response = dispatch_bytes(&request_bytes);
    request_bytes.zeroize();
    response
}

/// Dispatches an encoded `tearleads.core.v1.RpcRequest` across `tearleads-core`,
/// `tearleads-client`, and `tearleads-viewmodels`.
#[must_use]
pub fn dispatch_bytes(request_bytes: &[u8]) -> Vec<u8> {
    let response = match RpcRequest::decode(request_bytes) {
        Ok(request) => dispatch_request(&request),
        Err(err) => RpcResponse {
            result: Some(rpc_response::Result::Error(ErrorResponse {
                code: ErrorCode::DecodeError.into(),
                message: format!("failed to decode request: {err}"),
            })),
        },
    };
    response.encode_to_vec()
}

/// Routes a decoded [`RpcRequest`] to the crate that owns its package prefix.
#[must_use]
pub fn dispatch_request(request: &RpcRequest) -> RpcResponse {
    if request
        .method
        .starts_with(tearleads_client::CLIENT_METHOD_PREFIX)
    {
        tearleads_client::dispatch_request(request)
    } else if request
        .method
        .starts_with(tearleads_viewmodels::VIEWMODELS_METHOD_PREFIX)
    {
        tearleads_viewmodels::dispatch_request(request)
    } else {
        tearleads_core::dispatch_request(request)
    }
}

#[cfg(test)]
mod tests {
    use tearleads_proto::client::v1::{GetEngineInfoRequest, GetEngineInfoResponse};
    use tearleads_proto::v1::{PingRequest, PingResponse, RpcRequest, RpcResponse, rpc_response};
    use tearleads_proto::viewmodels::v1::{
        AppRuntimeEffect, AppRuntimeEventKind, AppRuntimeStatus, CreateViewModelSessionRequest,
        CreateViewModelSessionResponse, DisposeViewModelSessionRequest,
        DisposeViewModelSessionResponse, TransitionAppRuntimeRequest, TransitionAppRuntimeResponse,
    };

    use super::*;

    fn call<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
        method: &str,
        req: &Req,
    ) -> Resp {
        let envelope = RpcRequest {
            method: method.to_owned(),
            payload: req.encode_to_vec(),
        };
        let raw = dispatch_owned_bytes(envelope.encode_to_vec());
        let resp = RpcResponse::decode(raw.as_slice()).unwrap();
        match &resp.result {
            Some(rpc_response::Result::Payload(bytes)) => Resp::decode(bytes.as_slice()).unwrap(),
            other => panic!("expected payload response, got {other:?}"),
        }
    }

    #[test]
    fn routes_core_client_and_viewmodel_namespaces() {
        let ping: PingResponse = call(
            "tearleads.core.v1.CoreService/Ping",
            &PingRequest {
                message: "native".to_owned(),
            },
        );
        assert_eq!(ping.message, "native");

        let info: GetEngineInfoResponse = call(
            "tearleads.client.v1.ClientEngineService/GetEngineInfo",
            &GetEngineInfoRequest {},
        );
        assert_eq!(info.supported_ports.len(), 7);

        let session: CreateViewModelSessionResponse = call(
            "tearleads.viewmodels.v1.ViewModelService/CreateViewModelSession",
            &CreateViewModelSessionRequest {
                scope_key: "native-test".to_owned(),
            },
        );
        assert!(session.session_id > 0);
        let disposed: DisposeViewModelSessionResponse = call(
            "tearleads.viewmodels.v1.ViewModelService/DisposeViewModelSession",
            &DisposeViewModelSessionRequest {
                session_id: session.session_id,
                scope_key: "native-test".to_owned(),
            },
        );
        assert!(disposed.disposed);

        let runtime: TransitionAppRuntimeResponse = call(
            "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionAppRuntime",
            &TransitionAppRuntimeRequest {
                status: AppRuntimeStatus::Keyless.into(),
                generation: 0,
                event_kind: AppRuntimeEventKind::IdentitySelected.into(),
                event_generation: 0,
                has_identity: true,
            },
        );
        assert_eq!(runtime.status, i32::from(AppRuntimeStatus::OpeningEngine));
        assert_eq!(runtime.effect, i32::from(AppRuntimeEffect::OpenEngine));
        assert_eq!(runtime.generation, 1);
    }
}
