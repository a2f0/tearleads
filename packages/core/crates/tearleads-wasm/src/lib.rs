//! Thin WebAssembly boundary over `tearleads-core`, `tearleads-client`, and
//! `tearleads-viewmodels`.
//!
//! Delegates all Protobuf RPC routing and request zeroization to
//! `tearleads-ffi` so WebAssembly and native hosts share one dispatcher with
//! zero drift.

use wasm_bindgen::prelude::wasm_bindgen;

/// Executes an encoded `tearleads.core.v1.RpcRequest` and returns an encoded
/// `tearleads.core.v1.RpcResponse`.
#[wasm_bindgen]
#[must_use]
pub fn dispatch(request_bytes: Vec<u8>) -> Vec<u8> {
    tearleads_ffi::dispatch_owned_bytes(request_bytes)
}

/// Returns the semantic version of the compiled core module.
#[wasm_bindgen]
#[must_use]
pub fn core_version() -> String {
    tearleads_core::CORE_VERSION.to_owned()
}

#[cfg(test)]
mod tests {
    use tearleads_proto::Message as _;
    use tearleads_proto::client::v1::{GetEngineInfoRequest, GetEngineInfoResponse};
    use tearleads_proto::v1::{PingRequest, PingResponse, RpcRequest, RpcResponse, rpc_response};
    use tearleads_proto::viewmodels::v1::{
        CreateViewModelSessionRequest, CreateViewModelSessionResponse,
        DisposeViewModelSessionRequest, DisposeViewModelSessionResponse,
    };

    use super::*;

    fn call<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
        method: &str,
        request: &Req,
    ) -> Resp {
        let envelope = RpcRequest {
            method: method.to_owned(),
            payload: request.encode_to_vec(),
        };
        let encoded = dispatch(envelope.encode_to_vec());
        let response = RpcResponse::decode(encoded.as_slice()).unwrap();
        match &response.result {
            Some(rpc_response::Result::Payload(bytes)) => Resp::decode(bytes.as_slice()).unwrap(),
            other => panic!("expected payload response, got {other:?}"),
        }
    }

    #[test]
    fn wasm_dispatch_routes_core_client_and_viewmodel_namespaces() {
        let ping: PingResponse = call(
            "tearleads.core.v1.CoreService/Ping",
            &PingRequest {
                message: "wasm".to_owned(),
            },
        );
        assert_eq!(ping.message, "wasm");
        assert_eq!(core_version(), tearleads_core::CORE_VERSION);

        let info: GetEngineInfoResponse = call(
            "tearleads.client.v1.ClientEngineService/GetEngineInfo",
            &GetEngineInfoRequest {},
        );
        assert_eq!(info.supported_ports.len(), 7);

        let created: CreateViewModelSessionResponse = call(
            "tearleads.viewmodels.v1.ViewModelService/CreateViewModelSession",
            &CreateViewModelSessionRequest {
                scope_key: "wasm-unit-scope".to_owned(),
            },
        );
        let disposed: DisposeViewModelSessionResponse = call(
            "tearleads.viewmodels.v1.ViewModelService/DisposeViewModelSession",
            &DisposeViewModelSessionRequest {
                session_id: created.session_id,
                scope_key: "wasm-unit-scope".to_owned(),
            },
        );
        assert!(disposed.disposed);
    }
}
