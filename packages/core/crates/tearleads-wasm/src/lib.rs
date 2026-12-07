//! Thin WebAssembly boundary over `tearleads-core`.
//!
//! All requests and responses cross the boundary as encoded Protobuf bytes
//! (`tearleads.core.v1.RpcRequest` -> `tearleads.core.v1.RpcResponse`), keeping
//! JS glue minimal and preventing Rust panics from crossing into host runtimes.

use wasm_bindgen::prelude::wasm_bindgen;
use zeroize::Zeroize as _;

/// Executes an encoded `tearleads.core.v1.RpcRequest` and returns an encoded
/// `tearleads.core.v1.RpcResponse`.
#[wasm_bindgen]
#[must_use]
pub fn dispatch(mut request_bytes: Vec<u8>) -> Vec<u8> {
    let response = tearleads_core::dispatch_bytes(&request_bytes);
    request_bytes.zeroize();
    response
}

/// Returns the semantic version of the compiled core module.
#[wasm_bindgen]
#[must_use]
pub fn core_version() -> String {
    tearleads_core::CORE_VERSION.to_owned()
}
