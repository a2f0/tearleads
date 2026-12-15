//! Minimal `wasm32` C ABI exports (7 symbols) and synchronous Dedicated Worker
//! host imports (5 `tearleads_host` symbols), mirroring `tearleads-wasm` with
//! zero `wasm-bindgen` glue. Compiled only on `target_arch = "wasm32"` via
//! `lib.rs`.

use core::cell::RefCell;
use core::ptr;
use core::sync::atomic::{AtomicUsize, Ordering};

use tearleads_client::ports::PortError;
use zeroize::Zeroize as _;

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::EngineHostCallbacks;
use crate::proto_dispatch::dispatch_engine_proto_with_state;
use crate::session_state::WasmEngineState;

static LAST_RESULT_LEN: AtomicUsize = AtomicUsize::new(0);

thread_local! {
    static ENGINE_STATE: RefCell<WasmEngineState> = RefCell::new(WasmEngineState::new());
}

#[allow(unsafe_code)]
#[link(wasm_import_module = "tearleads_host")]
unsafe extern "C" {
    /// Executes one SQL JSON request on the co-located `sqlite3.wasm` handle.
    /// Host allocates the UTF-8 JSON response via `tearleads_engine_alloc`,
    /// records its length for `host_last_len`, and returns the pointer.
    fn host_sql_exec(req_ptr: *const u8, req_len: usize) -> *mut u8;

    /// Executes one synchronous blob JSON request in the Dedicated Worker.
    /// Host allocates the UTF-8 JSON response via `tearleads_engine_alloc`,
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

#[derive(Debug, Clone, Copy)]
struct WasmWorkerHost;

impl WasmWorkerHost {
    #[allow(unsafe_code)]
    fn take_host_buffer(ptr: *mut u8, len: usize) -> Vec<u8> {
        if ptr.is_null() || len == 0 {
            return Vec::new();
        }
        let slice_ptr = ptr::slice_from_raw_parts_mut(ptr, len);
        // SAFETY: Host allocated an exact `Box<[u8]>` via `tearleads_engine_alloc(len)`.
        let boxed = unsafe { Box::from_raw(slice_ptr) };
        boxed.into_vec()
    }
}

impl EngineHostCallbacks for WasmWorkerHost {
    #[allow(unsafe_code)]
    fn sql_exec(&self, request_json: &[u8]) -> Vec<u8> {
        // SAFETY: `request_json` is valid for `request_json.len()` bytes for the call duration.
        let resp_ptr = unsafe { host_sql_exec(request_json.as_ptr(), request_json.len()) };
        let resp_len = unsafe { host_last_len() };
        Self::take_host_buffer(resp_ptr, resp_len)
    }

    #[allow(unsafe_code)]
    fn blob_op(&self, request_json: &[u8]) -> Vec<u8> {
        // SAFETY: `request_json` is valid for `request_json.len()` bytes for the call duration.
        let resp_ptr = unsafe { host_blob_op(request_json.as_ptr(), request_json.len()) };
        let resp_len = unsafe { host_last_len() };
        Self::take_host_buffer(resp_ptr, resp_len)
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

/// Allocates a zero-initialized, exact-sized `len`-byte buffer in linear memory.
/// Returns null when `len == 0`.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn tearleads_engine_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return ptr::null_mut();
    }
    let boxed = vec![0_u8; len].into_boxed_slice();
    Box::into_raw(boxed).cast::<u8>()
}

/// Zeroizes and frees an exact-sized buffer allocated by [`tearleads_engine_alloc`]
/// or returned by [`tearleads_engine_call`] / [`tearleads_engine_proto_call`].
///
/// # Safety
/// `(ptr, len)` must be `(null, _)` / `(_, 0)` or an exact buffer allocated by
/// this module that has not yet been freed or transferred.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_engine_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let slice_ptr = ptr::slice_from_raw_parts_mut(ptr, len);
    // SAFETY: `(ptr, len)` originated from `Box::into_raw` on an exact `Box<[u8]>`.
    let mut boxed = unsafe { Box::from_raw(slice_ptr) };
    boxed.zeroize();
}

#[allow(unsafe_code)]
unsafe fn run_engine_call(req_ptr: *mut u8, req_len: usize, is_proto: bool) -> *mut u8 {
    let mut request_bytes = if req_ptr.is_null() || req_len == 0 {
        Vec::new()
    } else {
        let slice_ptr = ptr::slice_from_raw_parts_mut(req_ptr, req_len);
        // SAFETY: Caller transfers ownership of an exact `Box<[u8]>` from `tearleads_engine_alloc`.
        let boxed = unsafe { Box::from_raw(slice_ptr) };
        boxed.into_vec()
    };

    let response = ENGINE_STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        if is_proto {
            dispatch_engine_proto_with_state(&WasmWorkerHost, &mut state, &request_bytes)
        } else {
            dispatch_engine_command_with_state(&WasmWorkerHost, &mut state, &request_bytes)
        }
    });
    request_bytes.zeroize();
    if response.is_empty() {
        LAST_RESULT_LEN.store(0, Ordering::Relaxed);
        return ptr::null_mut();
    }
    let boxed = into_exact_boxed_slice(response);
    let len = boxed.len();
    LAST_RESULT_LEN.store(len, Ordering::Relaxed);
    Box::into_raw(boxed).cast::<u8>()
}

/// Executes one coarse JSON engine command on `wasm32`, wiping the request
/// buffer before returning an owned response pointer whose length is read via
/// [`tearleads_engine_result_len`].
///
/// # Safety
/// When `req_ptr` is non-null and `req_len > 0`, `(req_ptr, req_len)` must be
/// an exact buffer allocated via [`tearleads_engine_alloc`].
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_engine_call(req_ptr: *mut u8, req_len: usize) -> *mut u8 {
    // SAFETY: Caller upholds the `tearleads_engine_alloc` transfer contract.
    unsafe { run_engine_call(req_ptr, req_len, false) }
}

/// Executes one binary Protobuf `tearleads.core.v1.RpcRequest` targeting
/// stateful `tearleads.engine.*` services on `wasm32`, wiping the request
/// buffer before returning an owned `RpcResponse` pointer whose length is read
/// via [`tearleads_engine_result_len`].
///
/// # Safety
/// When `req_ptr` is non-null and `req_len > 0`, `(req_ptr, req_len)` must be
/// an exact buffer allocated via [`tearleads_engine_alloc`].
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_engine_proto_call(req_ptr: *mut u8, req_len: usize) -> *mut u8 {
    // SAFETY: Caller upholds the `tearleads_engine_alloc` transfer contract.
    unsafe { run_engine_call(req_ptr, req_len, true) }
}

/// Returns the byte length of the buffer returned by the most recent
/// [`tearleads_engine_call`] or [`tearleads_engine_proto_call`].
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn tearleads_engine_result_len() -> usize {
    LAST_RESULT_LEN.load(Ordering::Relaxed)
}

/// Returns a pointer to the static UTF-8 semantic version string.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
#[must_use]
pub const extern "C" fn tearleads_engine_version_ptr() -> *const u8 {
    tearleads_core::CORE_VERSION.as_ptr()
}

/// Returns the byte length of the static UTF-8 semantic version string.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
#[must_use]
pub const extern "C" fn tearleads_engine_version_len() -> usize {
    tearleads_core::CORE_VERSION.len()
}
