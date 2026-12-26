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

/// Dispatches an encoded `tearleads.core.v1.RpcRequest` across the slim
/// browser/renderer page-helper subset only, wiping the caller's request buffer
/// before returning the encoded `RpcResponse`.
#[must_use]
pub fn dispatch_page_owned_bytes(mut request_bytes: Vec<u8>) -> Vec<u8> {
    let response = dispatch_page_bytes(&request_bytes);
    request_bytes.zeroize();
    response
}

/// Dispatches an encoded `tearleads.core.v1.RpcRequest` across `tearleads-core`,
/// `tearleads-client`, and `tearleads-viewmodels`.
#[must_use]
pub fn dispatch_bytes(request_bytes: &[u8]) -> Vec<u8> {
    dispatch_bytes_with(request_bytes, dispatch_request)
}

/// Dispatches an encoded `tearleads.core.v1.RpcRequest` across the slim
/// browser/renderer page-helper subset only.
#[must_use]
pub fn dispatch_page_bytes(request_bytes: &[u8]) -> Vec<u8> {
    dispatch_bytes_with(request_bytes, dispatch_page_request)
}

fn dispatch_bytes_with(request_bytes: &[u8], router: fn(&RpcRequest) -> RpcResponse) -> Vec<u8> {
    let response = match RpcRequest::decode(request_bytes) {
        Ok(request) => router(&request),
        Err(err) => RpcResponse {
            result: Some(rpc_response::Result::Error(ErrorResponse {
                code: ErrorCode::DecodeError.into(),
                message: format!("failed to decode request: {err}"),
            })),
        },
    };
    response.encode_to_vec()
}

#[inline]
fn route_by_prefix(
    request: &RpcRequest,
    client: impl FnOnce(&RpcRequest) -> RpcResponse,
    viewmodels: impl FnOnce(&RpcRequest) -> RpcResponse,
    core: impl FnOnce(&RpcRequest) -> RpcResponse,
) -> RpcResponse {
    if request
        .method
        .starts_with(tearleads_client::CLIENT_METHOD_PREFIX)
    {
        client(request)
    } else if request
        .method
        .starts_with(tearleads_viewmodels::VIEWMODELS_METHOD_PREFIX)
    {
        viewmodels(request)
    } else {
        core(request)
    }
}

/// Routes a decoded [`RpcRequest`] to the crate that owns its package prefix.
#[must_use]
pub fn dispatch_request(request: &RpcRequest) -> RpcResponse {
    route_by_prefix(
        request,
        tearleads_client::dispatch_request,
        tearleads_viewmodels::dispatch_request,
        tearleads_core::dispatch_request,
    )
}

/// Routes a decoded [`RpcRequest`] to the browser/renderer page-helper subset
/// of the crate that owns its package prefix.
#[must_use]
pub fn dispatch_page_request(request: &RpcRequest) -> RpcResponse {
    route_by_prefix(
        request,
        tearleads_client::dispatch_page_request,
        tearleads_viewmodels::dispatch_page_request,
        tearleads_core::dispatch_page_request,
    )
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

    fn call_with<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
        dispatcher: fn(Vec<u8>) -> Vec<u8>,
        method: &str,
        req: &Req,
    ) -> Resp {
        let envelope = RpcRequest {
            method: method.to_owned(),
            payload: req.encode_to_vec(),
        };
        let raw = dispatcher(envelope.encode_to_vec());
        let resp = RpcResponse::decode(raw.as_slice()).unwrap();
        match &resp.result {
            Some(rpc_response::Result::Payload(bytes)) => Resp::decode(bytes.as_slice()).unwrap(),
            other => panic!("expected payload response for {method}, got {other:?}"),
        }
    }

    fn call<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
        method: &str,
        req: &Req,
    ) -> Resp {
        call_with(dispatch_owned_bytes, method, req)
    }

    fn call_page<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
        method: &str,
        req: &Req,
    ) -> Resp {
        call_with(dispatch_page_owned_bytes, method, req)
    }

    fn sample_runtime_request() -> TransitionAppRuntimeRequest {
        TransitionAppRuntimeRequest {
            status: AppRuntimeStatus::Keyless.into(),
            generation: 0,
            event_kind: AppRuntimeEventKind::IdentitySelected.into(),
            event_generation: 0,
            has_identity: true,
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
        assert_eq!(info.supported_ports.len(), 9);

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
            &sample_runtime_request(),
        );
        assert_eq!(runtime.status, i32::from(AppRuntimeStatus::OpeningEngine));
        assert_eq!(runtime.effect, i32::from(AppRuntimeEffect::OpenEngine));
        assert_eq!(runtime.generation, 1);
    }

    #[test]
    fn page_dispatch_allows_page_helpers_and_refuses_excluded_services() {
        use tearleads_proto::client::v1::{
            ClassifyDatabaseErrorChainRequest, ClassifyDatabaseErrorChainResponse,
            DatabaseFailureKind,
        };
        use tearleads_proto::v1::{
            ErrorCode, Sha256Request, Sha256Response, ValidateSeedPhraseRequest,
            ValidateSeedPhraseResponse,
        };
        use tearleads_proto::viewmodels::v1::{DocumentProjectionMode, ProjectDocumentRequest};

        let sha: Sha256Response = call_page(
            "tearleads.core.v1.HashService/Sha256",
            &Sha256Request {
                data: b"abc".to_vec(),
            },
        );
        assert_eq!(sha.digest.len(), 32);

        let validated: ValidateSeedPhraseResponse = call_page(
            "tearleads.core.v1.IdentityService/ValidateSeedPhrase",
            &ValidateSeedPhraseRequest {
                seed_phrase: "not a phrase".to_owned(),
            },
        );
        assert_ne!(validated.status, 0);

        let db: ClassifyDatabaseErrorChainResponse = call_page(
            "tearleads.client.v1.ClientPersistenceService/ClassifyDatabaseErrorChain",
            &ClassifyDatabaseErrorChainRequest {
                messages: vec!["database is locked".to_owned()],
                has_unavailable_error_instance: false,
                busy_message: "database is locked".to_owned(),
            },
        );
        assert_eq!(db.kind, i32::from(DatabaseFailureKind::Busy));

        let rt: TransitionAppRuntimeResponse = call_page(
            "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionAppRuntime",
            &sample_runtime_request(),
        );
        assert_eq!(rt.status, i32::from(AppRuntimeStatus::OpeningEngine));

        for excluded in [
            "tearleads.core.v1.PqcService/MlDsa87Keygen",
            "tearleads.core.v1.EnvelopeService/WrapDek",
            "tearleads.core.v1.IdentityService/DeriveIdentityKeyPairs",
            "tearleads.core.v1.ContainerKeyingService/VerifyAccessManifest",
            "tearleads.core.v1.CanonicalService/CanonicalizeJson",
            "tearleads.core.v1.HashService/HmacSha256",
            "tearleads.core.v1.HashService/Sha256StreamUpdate",
            "tearleads.core.v1.HashService/Sha256StreamFinalize",
            "tearleads.core.v1.UserDeviceStateService/FormatDevicePairingToken",
            "tearleads.client.v1.ClientEngineService/GetEngineInfo",
            "tearleads.client.v1.ClientSyncService/ClassifySyncRefusal",
            "tearleads.viewmodels.v1.ViewModelService/CreateViewModelSession",
        ] {
            let envelope = RpcRequest {
                method: excluded.to_owned(),
                payload: Vec::new(),
            };
            let raw = dispatch_page_owned_bytes(envelope.encode_to_vec());
            let resp = RpcResponse::decode(raw.as_slice()).unwrap();
            match &resp.result {
                Some(rpc_response::Result::Error(err)) => {
                    assert_eq!(err.code, i32::from(ErrorCode::Unimplemented), "{excluded}");
                }
                other => panic!("expected Unimplemented for {excluded}, got {other:?}"),
            }
        }

        let search_req = ProjectDocumentRequest {
            mode: i32::from(DocumentProjectionMode::Search),
            ..ProjectDocumentRequest::default()
        };
        let search_envelope = RpcRequest {
            method: "tearleads.viewmodels.v1.DocumentProjectorService/ProjectDocument".to_owned(),
            payload: search_req.encode_to_vec(),
        };
        let search_raw = dispatch_page_owned_bytes(search_envelope.encode_to_vec());
        let search_resp = RpcResponse::decode(search_raw.as_slice()).unwrap();
        match &search_resp.result {
            Some(rpc_response::Result::Error(err)) => {
                assert_eq!(
                    err.code,
                    i32::from(ErrorCode::Unimplemented),
                    "non-State ProjectDocument should be Unimplemented on page router"
                );
            }
            other => panic!("expected Unimplemented for Search ProjectDocument, got {other:?}"),
        }
    }
}
