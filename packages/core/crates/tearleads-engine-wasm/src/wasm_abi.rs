//! Minimal `wasm32` C ABI exports (6 symbols) and synchronous Dedicated Worker
//! host imports (5 `tearleads_host` symbols), mirroring `tearleads-wasm` with
//! zero `wasm-bindgen` glue. Pure-Rust buffer helpers are compiled under
//! `#[cfg(test)]` as well so host tests and Miri verify raw-pointer ownership,
//! aliasing, and strict-provenance invariants across allocation and free paths.

#[cfg(target_arch = "wasm32")]
use core::cell::RefCell;
use core::ptr;
use core::sync::atomic::{AtomicUsize, Ordering};

#[cfg(target_arch = "wasm32")]
use tearleads_client::ports::PortError;
use zeroize::Zeroize as _;

#[cfg(target_arch = "wasm32")]
use crate::host_bridge::EngineHostCallbacks;
#[cfg(target_arch = "wasm32")]
use crate::proto_dispatch::dispatch_engine_proto_with_state;
#[cfg(target_arch = "wasm32")]
use crate::session_state::WasmEngineState;

static LAST_RESULT_LEN: AtomicUsize = AtomicUsize::new(0);

#[cfg(target_arch = "wasm32")]
thread_local! {
    static ENGINE_STATE: RefCell<WasmEngineState> = RefCell::new(WasmEngineState::new());
}

#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)]
#[link(wasm_import_module = "tearleads_host")]
unsafe extern "C" {
    /// Executes one SQL request frame on the co-located `sqlite3.wasm` handle.
    /// Host allocates the response frame via `tearleads_engine_alloc`,
    /// records its length for `host_last_len`, and returns the pointer.
    fn host_sql_exec(req_ptr: *const u8, req_len: usize) -> *mut u8;

    /// Executes one synchronous blob request frame in the Dedicated Worker.
    /// Host allocates the response frame via `tearleads_engine_alloc`,
    /// records its length for `host_last_len`, and returns the pointer.
    fn host_blob_op(req_ptr: *const u8, req_len: usize) -> *mut u8;

    /// Returns the byte length of the buffer returned by the most recent
    /// `host_sql_exec` or `host_blob_op` call.
    fn host_last_len() -> usize;

    /// Returns current UTC Unix epoch time in milliseconds (`Date.now()`).
    fn host_now_ms() -> f64;

    /// Fills `(dst_ptr, dst_len)` using `crypto.getRandomValues`. Returns `0`
    /// on success, non-zero on failure.
    fn host_random_bytes(dst_ptr: *mut u8, dst_len: usize) -> i32;
}

/// Takes ownership of an exact-sized `Box<[u8]>` buffer previously allocated
/// via [`tearleads_engine_alloc`], returning an empty `Vec` for `(null, _)` or
/// `(_, 0)`.
///
/// # Safety
/// When `ptr` is non-null and `len > 0`, `(ptr, len)` must be an exact buffer
/// allocated by [`tearleads_engine_alloc`] that has not yet been freed or
/// consumed.
#[allow(unsafe_code)]
unsafe fn take_owned_abi_buffer(ptr: *mut u8, len: usize) -> Vec<u8> {
    if ptr.is_null() || len == 0 {
        return Vec::new();
    }
    let slice_ptr = ptr::slice_from_raw_parts_mut(ptr, len);
    // SAFETY: Caller transfers ownership of an exact `Box<[u8]>` from `tearleads_engine_alloc`.
    let boxed = unsafe { Box::from_raw(slice_ptr) };
    boxed.into_vec()
}

/// Converts `response` into an owned ABI output buffer, recording its byte
/// length in `LAST_RESULT_LEN` and zeroizing any oversized backing buffer.
fn publish_abi_response(response: Vec<u8>) -> *mut u8 {
    if response.is_empty() {
        LAST_RESULT_LEN.store(0, Ordering::Relaxed);
        return ptr::null_mut();
    }
    let boxed = into_exact_boxed_slice(response);
    let len = boxed.len();
    LAST_RESULT_LEN.store(len, Ordering::Relaxed);
    Box::into_raw(boxed).cast::<u8>()
}

#[cfg(target_arch = "wasm32")]
#[derive(Debug, Clone, Copy)]
struct WasmWorkerHost;

#[cfg(target_arch = "wasm32")]
impl EngineHostCallbacks for WasmWorkerHost {
    #[allow(unsafe_code)]
    fn sql_exec(&self, request: &[u8]) -> Vec<u8> {
        // SAFETY: `request` is valid for `request.len()` bytes for the call duration.
        let resp_ptr = unsafe { host_sql_exec(request.as_ptr(), request.len()) };
        let resp_len = unsafe { host_last_len() };
        // SAFETY: Host allocated an exact `Box<[u8]>` via `tearleads_engine_alloc(resp_len)`.
        unsafe { take_owned_abi_buffer(resp_ptr, resp_len) }
    }

    #[allow(unsafe_code)]
    fn blob_op(&self, request: &[u8]) -> Vec<u8> {
        // SAFETY: `request` is valid for `request.len()` bytes for the call duration.
        let resp_ptr = unsafe { host_blob_op(request.as_ptr(), request.len()) };
        let resp_len = unsafe { host_last_len() };
        // SAFETY: Host allocated an exact `Box<[u8]>` via `tearleads_engine_alloc(resp_len)`.
        unsafe { take_owned_abi_buffer(resp_ptr, resp_len) }
    }

    #[allow(unsafe_code)]
    fn now_ms(&self) -> u64 {
        // SAFETY: Pure host timestamp read (`Date.now()`).
        let raw = unsafe { host_now_ms() };
        if raw.is_finite() && (0.0..=9_007_199_254_740_991.0).contains(&raw) {
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            {
                raw as u64
            }
        } else {
            0
        }
    }

    #[allow(unsafe_code)]
    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        if dst.is_empty() {
            return Ok(());
        }
        // SAFETY: `dst` is uniquely borrowed and valid for `dst.len()` writable bytes.
        let rc = unsafe { host_random_bytes(dst.as_mut_ptr(), dst.len()) };
        if rc == 0 {
            Ok(())
        } else {
            Err(PortError::CryptoFailed(format!(
                "host_random_bytes failed with status {rc}"
            )))
        }
    }
}

fn into_exact_boxed_slice(mut bytes: Vec<u8>) -> Box<[u8]> {
    if bytes.capacity() == bytes.len() {
        bytes.into_boxed_slice()
    } else {
        let exact = Box::<[u8]>::from(bytes.as_slice());
        bytes.zeroize();
        exact
    }
}

/// Allocates a zero-initialized, exact-sized `len`-byte buffer, returning null
/// when `len == 0`.
fn alloc_abi_buffer(len: usize) -> *mut u8 {
    if len == 0 {
        return ptr::null_mut();
    }
    Box::into_raw(vec![0_u8; len].into_boxed_slice()).cast::<u8>()
}

/// Zeroizes and frees an exact-sized `Box<[u8]>` buffer allocated by
/// [`alloc_abi_buffer`] or [`publish_abi_response`].
///
/// # Safety
/// `(ptr, len)` must be `(null, _)` / `(_, 0)` or an exact buffer allocated by
/// this module that has not yet been freed or transferred.
#[allow(unsafe_code)]
unsafe fn free_abi_buffer(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let slice_ptr = ptr::slice_from_raw_parts_mut(ptr, len);
    // SAFETY: `(ptr, len)` originated from `Box::into_raw` on an exact `Box<[u8]>`.
    let mut boxed = unsafe { Box::from_raw(slice_ptr) };
    boxed.zeroize();
}

/// Allocates a zero-initialized, exact-sized `len`-byte buffer in linear memory.
/// Returns null when `len == 0`.
#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn tearleads_engine_alloc(len: usize) -> *mut u8 {
    alloc_abi_buffer(len)
}

/// Zeroizes and frees an exact-sized buffer allocated by [`tearleads_engine_alloc`]
/// or returned by [`tearleads_engine_proto_call`].
///
/// # Safety
/// `(ptr, len)` must be `(null, _)` / `(_, 0)` or an exact buffer allocated by
/// this module that has not yet been freed or transferred.
#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_engine_free(ptr: *mut u8, len: usize) {
    // SAFETY: Delegates directly to `free_abi_buffer` under the caller's contract.
    unsafe { free_abi_buffer(ptr, len) };
}

/// Executes one binary Protobuf `tearleads.core.v1.RpcRequest` targeting
/// stateful `tearleads.engine.*` services on `wasm32`, wiping the request
/// buffer before returning an owned `RpcResponse` pointer whose length is read
/// via [`tearleads_engine_result_len`].
///
/// # Safety
/// When `req_ptr` is non-null and `req_len > 0`, `(req_ptr, req_len)` must be
/// an exact buffer allocated via [`tearleads_engine_alloc`].
#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_engine_proto_call(req_ptr: *mut u8, req_len: usize) -> *mut u8 {
    // SAFETY: Caller transfers ownership of an exact `Box<[u8]>` from `tearleads_engine_alloc`.
    let mut request_bytes = unsafe { take_owned_abi_buffer(req_ptr, req_len) };

    let response = ENGINE_STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        dispatch_engine_proto_with_state(&WasmWorkerHost, &mut state, &request_bytes)
    });
    request_bytes.zeroize();
    publish_abi_response(response)
}

/// Returns the byte length of the buffer returned by the most recent
/// [`tearleads_engine_proto_call`].
#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn tearleads_engine_result_len() -> usize {
    LAST_RESULT_LEN.load(Ordering::Relaxed)
}

/// Returns a pointer to the static UTF-8 semantic version string.
#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
#[must_use]
pub const extern "C" fn tearleads_engine_version_ptr() -> *const u8 {
    tearleads_core::CORE_VERSION.as_ptr()
}

/// Returns the byte length of the static UTF-8 semantic version string.
#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
#[must_use]
pub const extern "C" fn tearleads_engine_version_len() -> usize {
    tearleads_core::CORE_VERSION.len()
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    unsafe_code
)]
mod tests {
    use super::*;

    #[test]
    fn engine_wasm_abi_buffers_round_trip_under_miri() {
        assert!(alloc_abi_buffer(0).is_null());
        assert_eq!(unsafe { take_owned_abi_buffer(ptr::null_mut(), 8) }, b"");
        assert_eq!(unsafe { take_owned_abi_buffer(ptr::null_mut(), 0) }, b"");
        unsafe { free_abi_buffer(ptr::null_mut(), 0) };
        unsafe { free_abi_buffer(ptr::null_mut(), 16) };

        let payload = b"engine-abi-frame";
        let ptr_buf = alloc_abi_buffer(payload.len());
        assert!(!ptr_buf.is_null());
        unsafe { ptr::copy_nonoverlapping(payload.as_ptr(), ptr_buf, payload.len()) };
        assert_eq!(
            unsafe { take_owned_abi_buffer(ptr_buf, payload.len()) },
            payload
        );

        assert!(publish_abi_response(Vec::new()).is_null());
        assert_eq!(LAST_RESULT_LEN.load(Ordering::Relaxed), 0);

        for (mut buf, expected) in [
            (vec![1_u8, 2, 3, 4], &b"\x01\x02\x03\x04"[..]),
            (Vec::with_capacity(128), &b"sensitive-proto-response"[..]),
        ] {
            if buf.is_empty() {
                buf.extend_from_slice(expected);
            }
            let out = publish_abi_response(buf);
            let len = LAST_RESULT_LEN.load(Ordering::Relaxed);
            assert!(!out.is_null());
            assert_eq!(len, expected.len());
            assert_eq!(unsafe { core::slice::from_raw_parts(out, len) }, expected);
            unsafe { free_abi_buffer(out, len) };
        }
    }
}
