//! Legacy JSON command handlers for step-driven Sans-I/O sync (test-only).

use serde_json::Value;
use tearleads_client::ports::PortError;

use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::{SyncHostDeps, WasmEngineState};
use crate::sync::sync_effects::{
    MAX_SYNC_HTTP_BLOB_BODY_BYTES, MAX_SYNC_HTTP_BODY_BYTES, decode_http_response,
};
use crate::sync::sync_runtime::WasmSyncRuntime;

fn req_u64(params: &Value, field: &str) -> Result<u64, (&'static str, String)> {
    params.get(field).and_then(Value::as_u64).ok_or_else(|| {
        (
            "invalid_params",
            format!("'{field}' must be a non-negative integer"),
        )
    })
}

fn split_sync(
    state: &mut WasmEngineState,
) -> Result<(&mut WasmSyncRuntime, SyncHostDeps<'_>), (&'static str, String)> {
    state.split_sync_mut()
}

pub(crate) fn cmd_sync_step<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
) -> Result<Value, (&'static str, String)> {
    let (runtime, mut sync_deps) = split_sync(state)?;
    let effects = runtime.step(host, &mut sync_deps);
    Ok(runtime.status_json(&effects))
}

pub(crate) fn cmd_sync_http_response<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let request_id = req_u64(params, "requestId")?;
    let (runtime, mut sync_deps) = split_sync(state)?;
    let max_body_bytes = if runtime.driver.is_attachment_sync_request(request_id) {
        MAX_SYNC_HTTP_BLOB_BODY_BYTES
    } else {
        MAX_SYNC_HTTP_BODY_BYTES
    };
    let (effects, workflow) = match decode_http_response(params, max_body_bytes) {
        Ok(response) => runtime.deliver_http(host, &mut sync_deps, request_id, Ok(response)),
        Err((_code, message)) => runtime.deliver_http(
            host,
            &mut sync_deps,
            request_id,
            Err(PortError::Io(message)),
        ),
    };
    let status = runtime.status_json_with_workflow(&effects, workflow.as_ref());
    if runtime.take_primary_doc_cache_dirty() {
        state.primary_doc_cache.clear();
    }
    Ok(status)
}
