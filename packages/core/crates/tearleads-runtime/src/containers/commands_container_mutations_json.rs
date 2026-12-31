//! `#[cfg(test)]` JSON command dispatch wrappers over the production
//! container mutation cores in `commands_container_mutations.rs`.

use serde_json::{Value, json};
use tearleads_engine::editing::CreateChildContainerInput;

use super::{create_child_container_core, move_container_core};
use crate::commands::{opt_bool, opt_str, req_str};
use crate::documents::commands_doc_relink_restore::cmd_relink_document;
use crate::documents::commands_projection::encode_projection_container_node;
use crate::host_bridge::{EngineHostCallbacks, format_epoch_ms_iso};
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
        "createChildContainer" => Some(cmd_create_child_container(host, state, params)),
        "moveContainer" => Some(
            req_str(params, "containerId")
                .and_then(|cid| {
                    move_container_core(host, state, cid, req_str(params, "targetParentId")?)
                })
                .map(|res| {
                    json!({
                        "container": encode_projection_container_node(&res.container),
                        "previousParentId": res.previous_parent_id,
                        "moved": res.moved,
                        "intentEnqueued": res.intent_enqueued,
                    })
                }),
        ),
        "relinkDocument" => Some(cmd_relink_document(host, state, params)),
        _ => None,
    }
}

fn cmd_create_child_container<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let res = create_child_container_core(
        host,
        state,
        &CreateChildContainerInput {
            parent_id: req_str(params, "parentId")?,
            organization_id: opt_str(params, "organizationId")?,
            name: req_str(params, "name")?,
            icon: opt_str(params, "icon")?,
            system_slot: opt_str(params, "systemSlot")?,
            container_id: opt_str(params, "containerId")?,
            defer_remote_sync: opt_bool(params, "deferRemoteSync", false)?,
            await_parent_listing: opt_bool(params, "awaitParentListing", false)?,
            runtime_seed: req_str(params, "runtimePeerSeed")?,
            user_id: opt_str(params, "userId")?,
            now_iso: &now_iso,
        },
    )?;
    Ok(json!({
        "container": encode_projection_container_node(&res.container),
        "intentEnqueued": res.intent_enqueued,
    }))
}
