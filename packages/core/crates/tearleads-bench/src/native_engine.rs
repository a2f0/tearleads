//! Safe owner of one `tearleads-native` C ABI engine handle.
//!
//! Every `engine.*` benchmark goes through the three symbols a Bun, desktop,
//! or mobile host calls: `tearleads_native_engine_open_memory`,
//! `tearleads_native_engine_proto_call` (`callRawProto` in
//! `packages/core/src/nativeEngine.ts`), and `tearleads_native_engine_close`.
//! The measured work is therefore the shipped command bus over
//! `NativeSqliteConnection`, including the handle lookup, the instance lock,
//! and the copy of the response out of library memory.

use std::ptr;

use tearleads_native::{
    tearleads_native_engine_close, tearleads_native_engine_open_memory,
    tearleads_native_engine_proto_call, tearleads_native_free,
};
use tearleads_proto::Message;
use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

/// `STATUS_OK` of the `tearleads-native` C ABI.
const STATUS_OK: i32 = 0;

/// Protobuf wire tag for `RpcResponse.payload` (field 1, length-delimited).
const RPC_RESPONSE_PAYLOAD_TAG: u8 = 0x0a;

/// Copies a library-owned output buffer and releases it, as a host does.
#[allow(unsafe_code)]
fn take_native_bytes(ptr_addr: u64, len: u64) -> Result<Vec<u8>, String> {
    if ptr_addr == 0 || len == 0 {
        return Ok(Vec::new());
    }
    let addr = usize::try_from(ptr_addr).map_err(|_| "native output address overflow")?;
    let byte_len = usize::try_from(len).map_err(|_| "native output length overflow")?;
    let raw = ptr::with_exposed_provenance::<u8>(addr);
    // SAFETY: `(ptr_addr, len)` is a live output buffer that a
    // `tearleads_native_*` symbol just returned to this call, and it is read
    // once before being freed below.
    let copy = unsafe { std::slice::from_raw_parts(raw, byte_len) }.to_vec();
    // SAFETY: The buffer is freed exactly once, with the pair it was returned as.
    unsafe { tearleads_native_free(ptr_addr, len) };
    Ok(copy)
}

/// Encodes one `tearleads.core.v1.RpcRequest` envelope for `method`.
pub(crate) fn encode_envelope<Req: Message>(method: &str, request: &Req) -> Vec<u8> {
    RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    }
    .encode_to_vec()
}

/// Fails unless `response` is an encoded `RpcResponse` carrying a payload.
///
/// Checks one byte on the success path, so a timed operation can prove it did
/// not measure an error response without paying for a decode.
///
/// # Errors
/// Returns the decoded error response, or a decode failure.
pub(crate) fn expect_payload(response: &[u8]) -> Result<(), String> {
    if response.first() == Some(&RPC_RESPONSE_PAYLOAD_TAG) {
        return Ok(());
    }
    let decoded =
        RpcResponse::decode(response).map_err(|err| format!("invalid RpcResponse: {err}"))?;
    Err(format!("expected an RpcResponse payload, got {decoded:?}"))
}

/// Decodes the payload of an encoded `RpcResponse` as `Resp`.
///
/// # Errors
/// Returns the engine's error response, or a decode failure.
pub(crate) fn decode_payload<Resp: Message + Default>(response: &[u8]) -> Result<Resp, String> {
    let mut envelope =
        RpcResponse::decode(response).map_err(|err| format!("invalid RpcResponse: {err}"))?;
    match envelope.result.take() {
        Some(rpc_response::Result::Payload(bytes)) => {
            Resp::decode(bytes.as_slice()).map_err(|err| format!("invalid payload: {err}"))
        }
        other => Err(format!("expected an RpcResponse payload, got {other:?}")),
    }
}

/// An open in-memory native engine, closed on drop.
#[derive(Debug)]
pub(crate) struct NativeEngine {
    handle: u64,
}

impl NativeEngine {
    /// Opens an in-memory engine: native `SQLite3MultipleCiphers` plus an
    /// in-memory blob store, with no schema yet.
    ///
    /// # Errors
    /// Returns the library's error payload if the open fails.
    #[allow(unsafe_code)]
    pub(crate) fn open_memory() -> Result<Self, String> {
        let mut handle = 0_u64;
        let mut err_ptr = 0_u64;
        let mut err_len = 0_u64;
        // SAFETY: All three out pointers are valid, writable, and outlive the call.
        let status = unsafe {
            tearleads_native_engine_open_memory(&raw mut handle, &raw mut err_ptr, &raw mut err_len)
        };
        if status != STATUS_OK {
            let detail = take_native_bytes(err_ptr, err_len)?;
            return Err(format!(
                "tearleads_native_engine_open_memory failed ({status}): {}",
                String::from_utf8_lossy(&detail)
            ));
        }
        Ok(Self { handle })
    }

    /// Sends one encoded `RpcRequest` and returns the encoded `RpcResponse`,
    /// the same round trip as a host's `callRawProto`.
    ///
    /// # Errors
    /// Returns the library's error payload if the call fails below the RPC
    /// layer; an engine error still arrives as an encoded `RpcResponse`.
    #[allow(unsafe_code)]
    pub(crate) fn call_raw(&self, envelope: &[u8]) -> Result<Vec<u8>, String> {
        let mut out_ptr = 0_u64;
        let mut out_len = 0_u64;
        let request_len = u64::try_from(envelope.len()).map_err(|_| "request length overflow")?;
        // SAFETY: `envelope` is readable for `request_len` bytes for the whole
        // call (an empty slice passes a dangling pointer with length 0, which
        // the callee never reads), and both out pointers are valid and writable.
        let status = unsafe {
            tearleads_native_engine_proto_call(
                self.handle,
                envelope.as_ptr(),
                request_len,
                &raw mut out_ptr,
                &raw mut out_len,
            )
        };
        let bytes = take_native_bytes(out_ptr, out_len)?;
        if status != STATUS_OK {
            return Err(format!(
                "tearleads_native_engine_proto_call failed ({status}): {}",
                String::from_utf8_lossy(&bytes)
            ));
        }
        Ok(bytes)
    }

    /// Calls `method` and decodes its response payload. For fixture setup and
    /// untimed checks; timed operations use [`Self::call_raw`].
    ///
    /// # Errors
    /// Returns a diagnostic naming `method` if the call or the decode fails.
    pub(crate) fn call<Req: Message, Resp: Message + Default>(
        &self,
        method: &str,
        request: &Req,
    ) -> Result<Resp, String> {
        let response = self.call_raw(&encode_envelope(method, request))?;
        decode_payload(&response).map_err(|err| format!("{method}: {err}"))
    }
}

impl Drop for NativeEngine {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        // SAFETY: `handle` came from `open_memory` and is closed only here.
        let _ = unsafe { tearleads_native_engine_close(self.handle) };
    }
}
