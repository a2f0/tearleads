//! Thin WebAssembly boundary over `tearleads-core`, `tearleads-client`, and
//! `tearleads-viewmodels`.
//!
//! All requests and responses cross the boundary as encoded Protobuf bytes
//! (`tearleads.core.v1.RpcRequest` -> `tearleads.core.v1.RpcResponse`), keeping
//! JS glue minimal and preventing Rust panics from crossing into host runtimes.

use tearleads_proto::Message as _;
use tearleads_proto::v1::{ErrorCode, ErrorResponse, RpcRequest, RpcResponse, rpc_response};
use wasm_bindgen::prelude::wasm_bindgen;
use zeroize::Zeroize as _;

fn dispatch_all(request_bytes: &[u8]) -> Vec<u8> {
    let response = match RpcRequest::decode(request_bytes) {
        Ok(request) => {
            if request
                .method
                .starts_with(tearleads_client::CLIENT_METHOD_PREFIX)
            {
                tearleads_client::dispatch_request(&request)
            } else if request
                .method
                .starts_with(tearleads_viewmodels::VIEWMODELS_METHOD_PREFIX)
            {
                tearleads_viewmodels::dispatch_request(&request)
            } else {
                tearleads_core::dispatch_request(&request)
            }
        }
        Err(err) => RpcResponse {
            result: Some(rpc_response::Result::Error(ErrorResponse {
                code: ErrorCode::DecodeError.into(),
                message: format!("failed to decode request: {err}"),
            })),
        },
    };
    response.encode_to_vec()
}

/// Executes an encoded `tearleads.core.v1.RpcRequest` and returns an encoded
/// `tearleads.core.v1.RpcResponse`.
#[wasm_bindgen]
#[must_use]
pub fn dispatch(mut request_bytes: Vec<u8>) -> Vec<u8> {
    let response = dispatch_all(&request_bytes);
    request_bytes.zeroize();
    response
}

/// Returns the semantic version of the compiled core module.
#[wasm_bindgen]
#[must_use]
pub fn core_version() -> String {
    tearleads_core::CORE_VERSION.to_owned()
}
