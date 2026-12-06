//! Thin WebAssembly boundary over `tearleads-core`.
//!
//! All requests and responses cross the boundary as encoded Protobuf bytes
//! (`tearleads.core.v1.CoreRequest` -> `tearleads.core.v1.CoreResponse`), keeping
//! JS glue minimal and preventing Rust panics from crossing into host runtimes.

use wasm_bindgen::prelude::wasm_bindgen;

/// Executes an encoded `tearleads.core.v1.CoreRequest` and returns an encoded
/// `tearleads.core.v1.CoreResponse`.
#[wasm_bindgen]
#[must_use]
pub fn dispatch(request_bytes: &[u8]) -> Vec<u8> {
    tearleads_core::dispatch_bytes(request_bytes)
}

/// Returns the semantic version of the compiled core module.
#[wasm_bindgen]
#[must_use]
pub fn core_version() -> String {
    tearleads_core::CORE_VERSION.to_owned()
}
