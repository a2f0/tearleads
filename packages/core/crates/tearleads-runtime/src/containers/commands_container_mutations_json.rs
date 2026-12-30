//! `#[cfg(test)]` JSON command dispatch wrappers over the production
//! container mutation cores in `commands_container_mutations.rs`.

use serde_json::{Value, json};
use tearleads_engine::editing::{
    CreateChildContainerInput, EnsureSystemContainerAction, EnsureSystemContainerInput,
};

use super::{
    ContainerMetadataEdit, cancel_container_move_core, create_child_container_core,
    discard_blocked_container_create_core, edit_container_metadata_core,
    ensure_system_container_core, move_container_core,
};
use crate::commands::{opt_bool, opt_str, req_str};
use crate::containers::commands_container_delete_purge::{
    DeleteContainerOutcome, PurgeContainerOutcome, delete_container_core,
    purge_or_empty_trash_core, remote_mode_status_json,
};
use crate::containers::commands_document_purge::cmd_purge_document;
use crate::documents::commands_doc_relink_restore::{
    cmd_relink_document, cmd_restore_document_content,
};
use crate::documents::commands_projection::encode_projection_container_node;
use crate::host_bridge::{EngineHostCallbacks, format_epoch_ms_iso};
#[cfg(feature = "dev-services")]
use crate::remote::seed::commands_seed::{
    cmd_seed_local_continuity, cmd_seed_local_sync_refusals, cmd_seed_verify_local,
};
use crate::session_state::WasmEngineState;

/// Dispatches device-first container/document mutation and local seed commands,
/// returning `None` for methods owned by other dispatchers.
pub(crate) fn dispatch_mutation_or_seed_method<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Option<Result<Value, (&'static str, String)>> {
    match method {
        "createChildContainer" => Some(cmd_create_child_container(host, state, params)),
        "ensureSystemContainer" => Some(cmd_ensure_system_container(host, state, params)),
        "renameContainer" => Some(cmd_rename_container(host, state, params)),
        "setContainerIcon" => Some(cmd_set_container_icon(host, state, params)),
        "moveContainer" => Some(cmd_move_container(host, state, params)),
        "cancelContainerMove" => Some(cmd_cancel_container_move(host, state, params)),
        "discardBlockedContainerCreate" => {
            Some(cmd_discard_blocked_container_create(host, state, params))
        }
        "deleteContainer" => Some(cmd_delete_container(host, state, params)),
        "purgeContainer" => Some(cmd_purge_container(host, state, params)),
        "emptyTrash" => Some(cmd_empty_trash(host, state, params)),
        "purgeDocument" => Some(cmd_purge_document(host, state, params)),
        "relinkDocument" => Some(cmd_relink_document(host, state, params)),
        "restoreDocumentContent" => Some(cmd_restore_document_content(host, state, params)),
        #[cfg(feature = "dev-services")]
        "seedLocalContinuity" => Some(cmd_seed_local_continuity(host, state, params)),
        #[cfg(feature = "dev-services")]
        "seedLocalSyncRefusals" => Some(cmd_seed_local_sync_refusals(host, state, params)),
        #[cfg(feature = "dev-services")]
        "seedVerifyLocal" => Some(cmd_seed_verify_local(host, state, params)),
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

fn cmd_ensure_system_container<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let organization_id = match params.get("organizationId") {
        None | Some(Value::Null) => "",
        Some(Value::String(s)) => s.as_str(),
        Some(_) => {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "field 'organizationId' must be a string",
            ));
        }
    };
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let res = ensure_system_container_core(
        host,
        state,
        &EnsureSystemContainerInput {
            parent_id: req_str(params, "parentId")?,
            organization_id,
            system_slot: req_str(params, "systemSlot")?,
            local_copy_id: opt_str(params, "localCopyId")?,
            name: req_str(params, "name")?,
            icon: opt_str(params, "icon")?,
            defer_remote_sync: opt_bool(params, "deferRemoteSync", false)?,
            promote_local_only: opt_bool(params, "promoteLocalOnly", false)?,
            await_parent_listing: opt_bool(params, "awaitParentListing", false)?,
            runtime_seed: req_str(params, "runtimePeerSeed")?,
            user_id: opt_str(params, "userId")?,
            now_iso: &now_iso,
        },
    )?;
    Ok(json!({
        "container": encode_projection_container_node(&res.container),
        "created": res.action == EnsureSystemContainerAction::Created,
        "promoted": res.action == EnsureSystemContainerAction::Promoted,
        "intentEnqueued": res.intent_enqueued,
        "metadataUpdated": res.metadata_updated,
        "documentsMoved": res.documents_moved,
    }))
}

pub(crate) fn cmd_edit_container_metadata<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
    edit: ContainerMetadataEdit<'_>,
) -> Result<Value, (&'static str, String)> {
    let node = edit_container_metadata_core(
        host,
        state,
        req_str(params, "containerId")?,
        req_str(params, "runtimePeerSeed")?,
        opt_str(params, "userId")?,
        edit,
    )?;
    Ok(json!({ "container": encode_projection_container_node(&node) }))
}

fn cmd_rename_container<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let name = req_str(params, "name")?;
    cmd_edit_container_metadata(host, state, params, ContainerMetadataEdit::Rename(name))
}

fn cmd_set_container_icon<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let icon = opt_str(params, "icon")?;
    cmd_edit_container_metadata(host, state, params, ContainerMetadataEdit::SetIcon(icon))
}

fn cmd_move_container<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let res = move_container_core(
        host,
        state,
        req_str(params, "containerId")?,
        req_str(params, "targetParentId")?,
    )?;
    Ok(json!({
        "container": encode_projection_container_node(&res.container),
        "previousParentId": res.previous_parent_id,
        "moved": res.moved,
        "intentEnqueued": res.intent_enqueued,
    }))
}

fn cmd_cancel_container_move<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let res = cancel_container_move_core(host, state, req_str(params, "containerId")?)?;
    Ok(json!({
        "container": encode_projection_container_node(&res.container),
        "cancelled": res.cancelled,
        "restoredParentId": res.restored_parent_id,
    }))
}

fn cmd_discard_blocked_container_create<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    let discarded = discard_blocked_container_create_core(host, state, container_id)?;
    Ok(json!({
        "containerId": container_id,
        "discarded": discarded,
    }))
}

fn cmd_delete_container<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    let required_ancestor_id = opt_str(params, "requiredAncestorId")?.map(str::to_owned);
    match delete_container_core(host, state, container_id, required_ancestor_id)? {
        DeleteContainerOutcome::Local { container_id } => Ok(json!({
            "mode": "local",
            "containerId": container_id,
            "deleted": true,
            "deletedAt": null,
        })),
        DeleteContainerOutcome::Remote { effects, workflow } => {
            Ok(remote_mode_status_json(state, &effects, workflow.as_ref()))
        }
    }
}

fn run_purge_or_empty_trash_json<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    root_id: &str,
    keep_root: bool,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let continuation = opt_str(params, "continuation")?;
    match purge_or_empty_trash_core(host, state, root_id, keep_root, continuation)? {
        PurgeContainerOutcome::Local(out) => Ok(json!({
            "mode": "local",
            "rootContainerId": out.root_container_id,
            "purgedDocumentCount": out.purged_document_count,
            "unlinkedDocumentCount": out.unlinked_document_count,
            "deletedContainerIds": out.deleted_container_ids,
        })),
        PurgeContainerOutcome::Remote { effects, workflow } => {
            Ok(remote_mode_status_json(state, &effects, workflow.as_ref()))
        }
    }
}

fn cmd_purge_container<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    run_purge_or_empty_trash_json(host, state, req_str(params, "containerId")?, false, params)
}

fn cmd_empty_trash<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let trash_id = req_str(params, "trashContainerId")?;
    run_purge_or_empty_trash_json(host, state, trash_id, true, params)
}
