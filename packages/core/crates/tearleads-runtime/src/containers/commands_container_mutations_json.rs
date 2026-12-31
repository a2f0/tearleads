//! `#[cfg(test)]` JSON command dispatch wrapper for `relinkDocument`.

use serde_json::Value;

use crate::documents::commands_doc_relink_restore::cmd_relink_document;
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;

/// Dispatches device-first container/document mutation commands,
/// returning `None` for methods owned by other dispatchers.
pub(crate) fn dispatch_mutation_method<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Option<Result<Value, (&'static str, String)>> {
    match method {
        "relinkDocument" => Some(cmd_relink_document(host, state, params)),
        _ => None,
    }
}
