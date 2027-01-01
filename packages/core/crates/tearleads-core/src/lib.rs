//! Pure, Sans-I/O protocol and cryptography core for Tearleads.
//!
//! This crate intentionally has no WebAssembly, JavaScript, filesystem, or
//! network dependencies. All callers communicate via explicit data types or
//! generated Protobuf RPC service dispatchers over `RpcRequest`/`RpcResponse`.

#[macro_use]
mod names;
mod debug_fields;

/// Canonical JSON, domain-separated framing, and signer names.
pub mod canonical;
/// AES-256-GCM and ML-KEM-1024 key wraps.
pub mod envelope;
mod handlers;
/// Hash primitives.
pub mod hash;
/// Identity seed phrases, the keys they derive, and identity bundle commitments.
pub mod identity;
pub mod keying;
/// FIPS 203 ML-KEM-1024 and FIPS 204 ML-DSA-87 post-quantum primitives.
pub mod pqc;
/// Offline-verifiable `.tlproof` v1 provenance bundles.
pub mod provenance;
pub mod transparency;
/// Keying verification refusal codes.
pub mod verification;

use tearleads_proto::Message;
use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse};
use thiserror::Error;

/// Semantic version of this core crate.
pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Domain errors produced by core operations.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum CoreError {
    /// Failed to decode a Protobuf request envelope or payload.
    #[error("failed to decode request: {0}")]
    Decode(String),
    /// A request was syntactically valid Protobuf but failed domain validation.
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
    /// The requested RPC method does not match any registered service.
    #[error("unimplemented method: {0}")]
    Unimplemented(String),
}

impl CoreError {
    const fn code(&self) -> ErrorCode {
        match self {
            Self::Decode(_) => ErrorCode::DecodeError,
            Self::InvalidArgument(_) => ErrorCode::InvalidArgument,
            Self::Unimplemented(_) => ErrorCode::Unimplemented,
        }
    }
}

/// Encodes `bytes` as lowercase hexadecimal without external dependencies.
#[must_use]
pub fn encode_lower_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &byte in bytes {
        let hi = usize::from(byte >> 4);
        let lo = usize::from(byte & 0x0f);
        if let (Some(&hi_ch), Some(&lo_ch)) = (HEX.get(hi), HEX.get(lo)) {
            out.push(char::from(hi_ch));
            out.push(char::from(lo_ch));
        }
    }
    out
}

/// The lowercase RFC 4122 UUID of `bytes`, with the version 4 and variant bits set.
#[must_use]
pub fn uuid_v4_from_bytes(mut bytes: [u8; 16]) -> String {
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let mut out = String::with_capacity(36);
    for (at, byte) in bytes.iter().enumerate() {
        if matches!(at, 4 | 6 | 8 | 10) {
            out.push('-');
        }
        out.push_str(&encode_lower_hex(&[*byte]));
    }
    out
}

/// Dispatches a decoded [`RpcRequest`] through the generated Protobuf service
/// routers and returns an [`RpcResponse`].
///
/// Domain and decode errors are encoded into [`ErrorResponse`] so FFI callers
/// always receive structured, deterministic error responses instead of panics.
#[must_use]
pub fn dispatch_request(request: &RpcRequest) -> RpcResponse {
    tearleads_proto::encode_rpc_result(
        handlers::route_rpc(&request.method, &request.payload),
        CoreError::code,
    )
}

/// Dispatches only the browser/renderer page-helper subset of
/// `tearleads.core.v1.*`.
#[must_use]
pub fn dispatch_page_request(request: &RpcRequest) -> RpcResponse {
    tearleads_proto::encode_rpc_result(
        handlers::route_page_rpc(&request.method, &request.payload),
        CoreError::code,
    )
}

/// Decodes a Protobuf [`RpcRequest`] from `request_bytes`, executes it, and
/// returns the encoded Protobuf [`RpcResponse`].
#[must_use]
pub fn dispatch_bytes(request_bytes: &[u8]) -> Vec<u8> {
    let response = match RpcRequest::decode(request_bytes) {
        Ok(request) => dispatch_request(&request),
        Err(err) => tearleads_proto::encode_rpc_result(
            Err(CoreError::Decode(err.to_string())),
            CoreError::code,
        ),
    };
    response.encode_to_vec()
}

#[cfg(test)]
mod tests {
    use tearleads_proto::v1::rpc_response;

    use super::*;

    #[test]
    fn dispatch_bytes_returns_structured_error_on_invalid_protobuf() {
        let encoded_resp = dispatch_bytes(&[0xff, 0xff, 0xff, 0xff, 0xff]);
        let resp = RpcResponse::decode(encoded_resp.as_slice()).unwrap();
        match &resp.result {
            Some(rpc_response::Result::Error(err)) => {
                assert_eq!(err.code, i32::from(ErrorCode::DecodeError));
                assert!(err.message.contains("failed to decode request"));
            }
            other => panic!("expected decode error response, got {other:?}"),
        }
    }
}
