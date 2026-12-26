//! C ABI v7 entry points for the in-process native Rust sync driver, push-event
//! polling, and bounded headless background sync.

use std::sync::Arc;
use std::time::Duration;

use super::background::run_background_sync;
use super::events::{MAX_POLL_TIMEOUT_MS, encode_poll_response_json};
use super::runtime::{DriverShared, NativeSyncDriver, NativeSyncDriverConfig};
use crate::buffer::{
    STATUS_ERROR, STATUS_OK, ffi_guard, read_input_slice, write_error_json, write_output_buffer,
};
use crate::engine_entry::lookup_engine;

fn enable_native_sync_inner(handle: u64, raw: &[u8]) -> Result<(), String> {
    let config = NativeSyncDriverConfig::parse_json(raw)?;
    let initial_shared = if config.enabled {
        Some(DriverShared::new(&config)?)
    } else {
        None
    };
    let entry = lookup_engine(handle)?;
    if let Some(prev) = entry.sync_state.begin_driver_reconfigure()? {
        prev.shutdown();
    }
    let Some(shared) = initial_shared else {
        entry.events.close();
        entry
            .sync_state
            .finish_driver_reconfigure(None)
            .map_err(|(msg, _)| msg)?;
        return Ok(());
    };
    let weak = Arc::downgrade(&entry);
    let driver = match NativeSyncDriver::start(weak, Arc::clone(&entry.events), shared) {
        Ok(d) => Arc::new(d),
        Err(msg) => {
            entry.sync_state.abort_driver_reconfigure();
            return Err(msg);
        }
    };
    entry
        .sync_state
        .finish_driver_reconfigure(Some(driver))
        .map_err(|(msg, orphan)| {
            if let Some(d) = orphan {
                d.shutdown();
            }
            entry.events.close();
            msg
        })
}

/// Enables or disables the in-process Rust `NativeSyncDriver` on an open
/// native engine handle.
///
/// `config_ptr`/`config_len` must be a UTF-8 JSON object:
/// `{ "enabled": true|false, "apiOrigin"?: string, "httpTimeoutMs"?: number, "wsConnectTimeoutMs"?: number }`.
///
/// Disabling or reconfiguring an active driver shuts down the prior driver and
/// closes its push-event queue (`poll_events` returns `closed: true`); callers
/// that re-enable the driver must restart their `poll_events` loop.
///
/// # Safety
/// `config_ptr`/`config_len` must reference readable memory; `out_err_ptr` and
/// `out_err_len` must be valid writable pointers (or null). Because enabling
/// native sync dispatches engine calls from a dedicated worker thread, any
/// `guard_fn_addr` installed by `tearleads_native_engine_open_persistent` on
/// `handle` must be thread-safe (safe to invoke from arbitrary OS threads).
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_engine_enable_native_sync(
    handle: u64,
    config_ptr: *const u8,
    config_len: u64,
    out_err_ptr: *mut u64,
    out_err_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading validated config slice and writing optional error pointers.
    unsafe {
        ffi_guard(out_err_ptr, out_err_len, || {
            match read_input_slice(config_ptr, config_len)
                .and_then(|raw| enable_native_sync_inner(handle, raw))
            {
                Ok(()) => STATUS_OK,
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_err_ptr, out_err_len);
                    STATUS_ERROR
                }
            }
        })
    }
}

/// Blocks up to `timeout_ms` (clamped to 30,000 ms) waiting for push events
/// emitted by the native sync driver on `handle`, draining all queued events
/// into a UTF-8 JSON buffer `{ "closed": bool, "events": [...] }`.
///
/// # Safety
/// `out_ptr` and `out_len` must be valid writable pointers.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_engine_poll_events(
    handle: u64,
    timeout_ms: u32,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point writing caller out pointers.
    unsafe {
        ffi_guard(out_ptr, out_len, || {
            let Ok(entry) = lookup_engine(handle) else {
                write_output_buffer(encode_poll_response_json(&[], true), out_ptr, out_len);
                return STATUS_OK;
            };
            let clamped = timeout_ms.min(MAX_POLL_TIMEOUT_MS);
            let (events, closed) = entry.events.poll(Duration::from_millis(u64::from(clamped)));
            write_output_buffer(encode_poll_response_json(&events, closed), out_ptr, out_len);
            STATUS_OK
        })
    }
}

/// Executes one bounded, cancellable headless background sync pass (`cold_start`
/// or `drain`) on `handle` and returns a UTF-8 JSON summary.
///
/// # Safety
/// `req_ptr`/`req_len` must reference readable memory; `out_ptr` and `out_len`
/// must be valid writable pointers. Any `guard_fn_addr` installed on `handle`
/// must remain valid and safe to invoke on the calling thread for the full
/// duration of this call.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_engine_run_background_sync(
    handle: u64,
    req_ptr: *const u8,
    req_len: u64,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading request bytes and writing output buffer.
    unsafe {
        ffi_guard(out_ptr, out_len, || {
            let result = read_input_slice(req_ptr, req_len)
                .and_then(|raw| Ok((lookup_engine(handle)?, raw)))
                .and_then(|(entry, raw)| run_background_sync(&entry, raw));
            match result {
                Ok(json_bytes) => {
                    write_output_buffer(json_bytes, out_ptr, out_len);
                    STATUS_OK
                }
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_ptr, out_len);
                    STATUS_ERROR
                }
            }
        })
    }
}

/// Requests immediate cancellation of any in-progress
/// `tearleads_native_engine_run_background_sync` call on `handle`.
///
/// # Safety
/// Safe to call with any handle value; returns an error if `handle` is unknown.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_engine_cancel_background_sync(handle: u64) -> i32 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let Ok(entry) = lookup_engine(handle) else {
            return STATUS_ERROR;
        };
        entry.sync_state.request_bg_cancel();
        STATUS_OK
    }))
    .unwrap_or(STATUS_ERROR)
}
