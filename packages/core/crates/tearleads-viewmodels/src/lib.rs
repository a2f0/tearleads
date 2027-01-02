//! UI-framework-agnostic, slice-scoped `ViewModel` layer for Tearleads.
//!
//! Deliberately excludes `wasm_bindgen`, `web_sys`, DOM primitives, and any UI
//! framework types so React (`useSyncExternalStore`), Leptos/Dioxus, or native
//! `SwiftUI`/Compose frontends can all bind directly to the same `ViewModel`s.

/// Headless document-type catalog, calendar recurrence, to-do ordering, and
/// document editor state machines.
pub mod documents;
mod handlers;
/// Headless runtime lifecycle state machines and host profile policy (`SliceId::Runtime`).
pub mod runtime;
/// Slice identifiers and revision counters.
pub mod slice;
/// Headless store state machines partitioned across ViewModel slices.
pub mod slices;

use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse};
use thiserror::Error;

/// Protobuf RPC method prefix owned by `tearleads-viewmodels`.
pub const VIEWMODELS_METHOD_PREFIX: &str = "tearleads.viewmodels.v1.";

/// Domain and RPC errors produced by `tearleads-viewmodels`.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum ViewModelError {
    /// Failed to decode a Protobuf payload.
    #[error("failed to decode request: {0}")]
    Decode(String),
    /// Request failed domain validation.
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
    /// Unknown RPC method under `tearleads.viewmodels.v1`.
    #[error("unimplemented method: {0}")]
    Unimplemented(String),
}

impl ViewModelError {
    const fn code(&self) -> ErrorCode {
        match self {
            Self::Decode(_) => ErrorCode::DecodeError,
            Self::InvalidArgument(_) => ErrorCode::InvalidArgument,
            Self::Unimplemented(_) => ErrorCode::Unimplemented,
        }
    }
}

/// Dispatches a decoded `tearleads.viewmodels.v1.*` [`RpcRequest`].
#[must_use]
pub fn dispatch_request(request: &RpcRequest) -> RpcResponse {
    tearleads_proto::encode_rpc_result(
        handlers::route_rpc(&request.method, &request.payload),
        ViewModelError::code,
    )
}

/// Dispatches only the stateless browser/renderer page-helper subset of
/// `tearleads.viewmodels.v1.*`.
#[must_use]
pub fn dispatch_page_request(request: &RpcRequest) -> RpcResponse {
    tearleads_proto::encode_rpc_result(
        handlers::route_page_rpc(&request.method, &request.payload),
        ViewModelError::code,
    )
}

/// Decodes and dispatches an encoded `tearleads.viewmodels.v1.*` [`RpcRequest`].
#[must_use]
pub fn dispatch_bytes(request_bytes: &[u8]) -> Vec<u8> {
    tearleads_proto::dispatch_encoded_rpc(request_bytes, dispatch_request)
}

#[cfg(test)]
mod test_rpc;
