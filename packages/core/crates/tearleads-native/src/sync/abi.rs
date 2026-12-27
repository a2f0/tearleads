//! C ABI v7 entry points for the in-process native Rust sync driver, push-event
//! polling, and bounded headless background sync.

use std::sync::Arc;
use std::time::Duration;

use tearleads_proto::engine::v1 as pb;

use super::background::run_background_sync;
use super::events::{MAX_POLL_TIMEOUT_MS, encode_poll_response_json};
use super::proto::{decode_rpc_payload, encode_rpc_request};
use super::runtime::{DriverShared, NativeSyncDriver, NativeSyncDriverConfig};
use crate::buffer::{
    STATUS_ERROR, STATUS_OK, ffi_guard, read_input_slice, write_error_json, write_output_buffer,
};
use crate::engine_entry::{NativeEngineEntry, lookup_engine};

pub(crate) fn assert_no_active_sync_session(
    entry: &NativeEngineEntry,
    reject_active_session: bool,
) -> Result<(), String> {
    let req = encode_rpc_request(
        "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
        &pb::GetSyncStatusRequest {},
    );
    let resp_bytes = {
        let Ok(mut guard) = entry.instance.lock() else {
            return Err("Native engine instance lock poisoned.".to_owned());
        };
        let Some(inst) = guard.as_mut() else {
            return Err("Native engine handle is closed.".to_owned());
        };
        inst.dispatch_raw(&req)
    };
    let Some(status) = decode_rpc_payload::<pb::GetSyncStatusResponse>(&resp_bytes)
        .ok()
        .and_then(|r| r.status)
    else {
        return Ok(());
    };
    let has_inflight_http = !status.active_http_request_ids.is_empty();
    let has_socket = !matches!(
        pb::RealtimeState::try_from(status.realtime_state),
        Ok(pb::RealtimeState::Disconnected | pb::RealtimeState::Closed)
    );
    let session_active = status.lifecycle != i32::from(pb::SyncLifecycle::LoggedOut);
    if has_inflight_http || has_socket || (reject_active_session && session_active) {
        return Err(
            "Cannot reconfigure native sync or run cold_start while a sync session or transport operation is active; call SyncLogout or ClearSession first."
                .to_owned(),
        );
    }
    Ok(())
}

fn enable_native_sync_inner(handle: u64, raw: &[u8]) -> Result<u64, String> {
    let config = NativeSyncDriverConfig::parse_json(raw)?;
    let initial_shared = if config.enabled {
        Some(DriverShared::new(&config)?)
    } else {
        None
    };
    let entry = lookup_engine(handle)?;
    let mut reconfig = entry.sync_state.begin_driver_reconfigure()?;
    assert_no_active_sync_session(&entry, reconfig.has_previous())?;
    if let Some(prev) = reconfig.take_previous() {
        prev.shutdown();
    }
    let Some(shared) = initial_shared else {
        entry.events.close();
        reconfig.finish(None).map_err(|(msg, _)| msg)?;
        return Ok(0);
    };
    let weak = Arc::downgrade(&entry);
    let driver = Arc::new(NativeSyncDriver::start(
        weak,
        Arc::clone(&entry.events),
        shared,
    )?);
    let epoch = driver.epoch();
    reconfig.finish(Some(driver)).map_err(|(msg, orphan)| {
        if let Some(d) = orphan {
            d.shutdown();
        }
        entry.events.close();
        msg
    })?;
    Ok(epoch)
}

/// Enables or disables the in-process Rust `NativeSyncDriver` on an open
/// native engine handle.
///
/// `config_ptr`/`config_len` must be a UTF-8 JSON object:
/// `{ "enabled": true|false, "apiOrigin"?: string, "httpTimeoutMs"?: number, "wsConnectTimeoutMs"?: number }`.
///
/// On `STATUS_OK`, writes UTF-8 JSON `{"ok":true,"epoch":N}` to `(out_ptr, out_len)`
/// (`epoch >= 1` when enabled, `0` when disabled). Hosts pass `epoch` to
/// `tearleads_native_engine_poll_events` so stale pollers exit cleanly with
/// `closed: true` across live reconfigurations without draining a newer epoch.
///
/// Disabling or reconfiguring is rejected while a sync session or transport
/// operation is active (call `SyncLogout` or `ClearSession` first).
///
/// # Safety
/// `config_ptr`/`config_len` must reference readable memory; `out_ptr` and
/// `out_len` must be valid writable pointers (or null). Because enabling
/// native sync dispatches engine calls from a dedicated worker thread, any
/// `guard_fn_addr` installed by `tearleads_native_engine_open_persistent` on
/// `handle` must be thread-safe (safe to invoke from arbitrary OS threads).
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_engine_enable_native_sync(
    handle: u64,
    config_ptr: *const u8,
    config_len: u64,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading validated config slice and writing output pointers.
    unsafe {
        ffi_guard(out_ptr, out_len, || {
            match read_input_slice(config_ptr, config_len)
                .and_then(|raw| enable_native_sync_inner(handle, raw))
            {
                Ok(epoch) => {
                    write_output_buffer(
                        format!("{{\"ok\":true,\"epoch\":{epoch}}}").into_bytes(),
                        out_ptr,
                        out_len,
                    );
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

/// Blocks up to `timeout_ms` (clamped to 30,000 ms) waiting for push events
/// emitted by the native sync driver epoch `expected_epoch` on `handle`,
/// draining queued events into UTF-8 JSON `{ "closed": bool, "epoch": u64, "events": [...] }`.
/// Returns `closed: true` immediately without draining if `expected_epoch` does
/// not match the active epoch.
///
/// # Safety
/// `out_ptr` and `out_len` must be valid writable pointers.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_engine_poll_events(
    handle: u64,
    expected_epoch: u64,
    timeout_ms: u32,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point writing caller out pointers.
    unsafe {
        ffi_guard(out_ptr, out_len, || {
            let Ok(entry) = lookup_engine(handle) else {
                write_output_buffer(
                    encode_poll_response_json(&[], expected_epoch, true),
                    out_ptr,
                    out_len,
                );
                return STATUS_OK;
            };
            let clamped = timeout_ms.min(MAX_POLL_TIMEOUT_MS);
            let (events, closed) = entry
                .events
                .poll(expected_epoch, Duration::from_millis(u64::from(clamped)));
            write_output_buffer(
                encode_poll_response_json(&events, expected_epoch, closed),
                out_ptr,
                out_len,
            );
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
