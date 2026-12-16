//! Device-first container mutation command handlers (`createChildContainer`,
//! `ensureSystemContainer`, `renameContainer`, `setContainerIcon`,
//! `moveContainer`, `cancelContainerMove`, `discardBlockedContainerCreate`)
//! for `tearleads-engine-wasm`.

#[cfg(not(target_arch = "wasm32"))]
use std::collections::BTreeSet;

#[cfg(not(target_arch = "wasm32"))]
use serde_json::{Value, json};
use tearleads_client::repos::documents::get_document;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
#[cfg(not(target_arch = "wasm32"))]
use tearleads_engine::editing::{
    CreateChildContainerInput, EnsureSystemContainerAction, EnsureSystemContainerInput,
    cancel_container_move, create_child_container, discard_blocked_container_create,
    ensure_system_container, move_container, rename_container, set_container_icon,
};
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
#[cfg(not(target_arch = "wasm32"))]
use tearleads_engine::sync::document_write::random_uuid_v4;

#[cfg(not(target_arch = "wasm32"))]
use crate::commands::{opt_bool, opt_str, req_str};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_container_delete_purge::{
    DeleteContainerOutcome, PurgeContainerOutcome, cmd_purge_document, delete_container_core,
    purge_or_empty_trash_core, remote_mode_status_json,
};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_doc_relink_restore::{cmd_relink_document, cmd_restore_document_content};
use crate::commands_documents::derive_record_peer_id;
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_projection::encode_projection_container_node;
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_seed::{
    cmd_seed_local_continuity, cmd_seed_local_sync_refusals, cmd_seed_verify_local,
};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_sessions_parse::map_editing_error;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
#[cfg(not(target_arch = "wasm32"))]
use crate::host_bridge::{HostRng, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

/// Dispatches device-first container/document mutation and local seed commands,
/// returning `None` for methods owned by other dispatchers.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn dispatch_mutation_or_seed_method<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Option<Result<Value, (&'static str, String)>> {
    match method {
        #[cfg(not(target_arch = "wasm32"))]
        "createChildContainer" => Some(cmd_create_child_container(host, state, params)),
        #[cfg(not(target_arch = "wasm32"))]
        "ensureSystemContainer" => Some(cmd_ensure_system_container(host, state, params)),
        #[cfg(not(target_arch = "wasm32"))]
        "renameContainer" => Some(cmd_rename_container(host, state, params)),
        #[cfg(not(target_arch = "wasm32"))]
        "setContainerIcon" => Some(cmd_set_container_icon(host, state, params)),
        #[cfg(not(target_arch = "wasm32"))]
        "moveContainer" => Some(cmd_move_container(host, state, params)),
        #[cfg(not(target_arch = "wasm32"))]
        "cancelContainerMove" => Some(cmd_cancel_container_move(host, state, params)),
        #[cfg(not(target_arch = "wasm32"))]
        "discardBlockedContainerCreate" => {
            Some(cmd_discard_blocked_container_create(host, state, params))
        }
        #[cfg(not(target_arch = "wasm32"))]
        "deleteContainer" => Some(cmd_delete_container(host, state, params)),
        #[cfg(not(target_arch = "wasm32"))]
        "purgeContainer" => Some(cmd_purge_container(host, state, params)),
        #[cfg(not(target_arch = "wasm32"))]
        "emptyTrash" => Some(cmd_empty_trash(host, state, params)),
        #[cfg(not(target_arch = "wasm32"))]
        "purgeDocument" => Some(cmd_purge_document(host, state, params)),
        #[cfg(not(target_arch = "wasm32"))]
        "relinkDocument" => Some(cmd_relink_document(host, state, params)),
        #[cfg(not(target_arch = "wasm32"))]
        "restoreDocumentContent" => Some(cmd_restore_document_content(host, state, params)),
        "seedLocalContinuity" => Some(cmd_seed_local_continuity(host, state, params)),
        "seedLocalSyncRefusals" => Some(cmd_seed_local_sync_refusals(host, state, params)),
        "seedVerifyLocal" => Some(cmd_seed_verify_local(host, state, params)),
        _ => None,
    }
}

/// Auto-enqueues a `container-metadata` document sync lane whenever the sync
/// runtime is active and the container already has a server `metadata_document_id`.
#[inline(never)]
pub(crate) fn auto_enqueue_metadata_sync(
    state: &mut WasmEngineState,
    container_id: &str,
    metadata_document_id: Option<&str>,
) {
    let Some(doc_id) = metadata_document_id.filter(|s| !s.is_empty()) else {
        return;
    };
    if let Some(ref mut rt) = state.sync
        && rt.engine.lifecycle() == SyncEngineLifecycle::Active
    {
        rt.request_metadata_document_sync(container_id.to_owned(), doc_id.to_owned());
    }
}

/// Auto-enqueues `SyncLaneKind::LocalIntents` when the sync runtime is active.
#[inline(never)]
pub(crate) fn auto_enqueue_local_intents(state: &mut WasmEngineState) {
    if let Some(ref mut rt) = state.sync
        && rt.engine.lifecycle() == SyncEngineLifecycle::Active
    {
        rt.request_local_intents_replay();
    }
}

pub(crate) fn resolve_metadata_peer_id<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    runtime_seed: &str,
    user_id: Option<&str>,
    container_id: &str,
) -> Result<u64, (&'static str, String)> {
    let existing = get_document(storage, CONTAINER_METADATA_APP_KIND, container_id)
        .map_err(crate::cmd_errors::repo_err)?;
    let peer_salt = existing.as_ref().and_then(|d| d.peer_salt.as_deref());
    derive_record_peer_id(runtime_seed, user_id, container_id, peer_salt)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_create_child_container<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let parent_id = req_str(params, "parentId")?;
    let organization_id = opt_str(params, "organizationId")?;
    let name = req_str(params, "name")?;
    let icon = opt_str(params, "icon")?;
    let system_slot = opt_str(params, "systemSlot")?;
    let container_id = opt_str(params, "containerId")?;
    let defer_remote_sync = opt_bool(params, "deferRemoteSync", false)?;
    let await_parent_listing = opt_bool(params, "awaitParentListing", false)?;
    let runtime_seed = req_str(params, "runtimePeerSeed")?;
    let user_id = opt_str(params, "userId")?;
    let now_iso = format_epoch_ms_iso(host.now_ms());

    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let generated_id = if container_id.is_none() && system_slot.is_none() {
        Some(random_uuid_v4(&mut rng).map_err(crate::cmd_errors::rng_err)?)
    } else {
        None
    };
    let effective_container_id = container_id.or(generated_id.as_deref());
    let peer_key = effective_container_id.or(system_slot).unwrap_or(parent_id);
    let peer_id = derive_record_peer_id(runtime_seed, user_id, peer_key, None)?;
    let res = create_child_container(
        &mut storage,
        &mut rng,
        &CreateChildContainerInput {
            parent_id,
            organization_id,
            name,
            icon,
            system_slot,
            container_id: effective_container_id,
            defer_remote_sync,
            await_parent_listing,
            peer_id,
            now_iso: &now_iso,
        },
    )
    .map_err(|e| map_editing_error(&e))?;
    if res.intent_enqueued {
        auto_enqueue_local_intents(state);
    }
    Ok(json!({
        "container": encode_projection_container_node(&res.container),
        "intentEnqueued": res.intent_enqueued,
    }))
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_ensure_system_container<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let parent_id = req_str(params, "parentId")?;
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
    let system_slot = req_str(params, "systemSlot")?;
    let name = req_str(params, "name")?;
    let icon = opt_str(params, "icon")?;
    let defer_remote_sync = opt_bool(params, "deferRemoteSync", false)?;
    let promote_local_only = opt_bool(params, "promoteLocalOnly", false)?;
    let await_parent_listing = opt_bool(params, "awaitParentListing", false)?;
    let runtime_seed = req_str(params, "runtimePeerSeed")?;
    let user_id = opt_str(params, "userId")?;
    let now_iso = format_epoch_ms_iso(host.now_ms());

    let peer_id = derive_record_peer_id(runtime_seed, user_id, system_slot, None)?;
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let res = ensure_system_container(
        &mut storage,
        &mut rng,
        &EnsureSystemContainerInput {
            parent_id,
            organization_id,
            system_slot,
            name,
            icon,
            defer_remote_sync,
            promote_local_only,
            await_parent_listing,
            peer_id,
            now_iso: &now_iso,
        },
    )
    .map_err(|e| map_editing_error(&e))?;
    if res.intent_enqueued {
        auto_enqueue_local_intents(state);
    }
    if res.metadata_updated {
        auto_enqueue_metadata_sync(
            state,
            &res.container.id,
            res.container.metadata_document_id.as_deref(),
        );
    }
    Ok(json!({
        "container": encode_projection_container_node(&res.container),
        "created": res.action == EnsureSystemContainerAction::Created,
        "promoted": res.action == EnsureSystemContainerAction::Promoted,
        "intentEnqueued": res.intent_enqueued,
        "metadataUpdated": res.metadata_updated,
    }))
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_rename_container<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    let name = req_str(params, "name")?;
    let runtime_seed = req_str(params, "runtimePeerSeed")?;
    let user_id = opt_str(params, "userId")?;
    let now_iso = format_epoch_ms_iso(host.now_ms());

    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let peer_id = resolve_metadata_peer_id(&mut storage, runtime_seed, user_id, container_id)?;
    let node = rename_container(
        &mut storage,
        &mut rng,
        container_id,
        name,
        peer_id,
        &now_iso,
    )
    .map_err(|e| map_editing_error(&e))?;
    auto_enqueue_metadata_sync(state, &node.id, node.metadata_document_id.as_deref());
    Ok(json!({ "container": encode_projection_container_node(&node) }))
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_set_container_icon<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    let icon = opt_str(params, "icon")?;
    let runtime_seed = req_str(params, "runtimePeerSeed")?;
    let user_id = opt_str(params, "userId")?;
    let now_iso = format_epoch_ms_iso(host.now_ms());

    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let peer_id = resolve_metadata_peer_id(&mut storage, runtime_seed, user_id, container_id)?;
    let node = set_container_icon(
        &mut storage,
        &mut rng,
        container_id,
        icon,
        peer_id,
        &now_iso,
    )
    .map_err(|e| map_editing_error(&e))?;
    auto_enqueue_metadata_sync(state, &node.id, node.metadata_document_id.as_deref());
    Ok(json!({ "container": encode_projection_container_node(&node) }))
}

pub(crate) fn ensure_intent_not_in_flight(
    state: &WasmEngineState,
    lane: tearleads_client::repos::intents::LocalIntentLane,
    container_id: &str,
    code: &'static str,
    action: &str,
) -> Result<(), (&'static str, String)> {
    if state
        .sync
        .as_ref()
        .is_some_and(|rt| rt.driver.is_intent_in_flight(lane, container_id))
    {
        return Err((
            code,
            format!(
                "cannot {action} container '{container_id}' while its sync intent is in flight"
            ),
        ));
    }
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_move_container<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    let target_parent_id = req_str(params, "targetParentId")?;
    ensure_intent_not_in_flight(
        state,
        tearleads_client::repos::intents::LocalIntentLane::ContainerCreate,
        container_id,
        "container_create_in_flight",
        "move",
    )?;
    ensure_intent_not_in_flight(
        state,
        tearleads_client::repos::intents::LocalIntentLane::ContainerMove,
        container_id,
        "container_move_in_flight",
        "move",
    )?;
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let res = move_container(
        &mut storage,
        &mut rng,
        container_id,
        target_parent_id,
        &now_iso,
    )
    .map_err(|e| map_editing_error(&e))?;
    if res.intent_enqueued {
        auto_enqueue_local_intents(state);
    }
    Ok(json!({
        "container": encode_projection_container_node(&res.container),
        "previousParentId": res.previous_parent_id,
        "moved": res.moved,
        "intentEnqueued": res.intent_enqueued,
    }))
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_cancel_container_move<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    ensure_intent_not_in_flight(
        state,
        tearleads_client::repos::intents::LocalIntentLane::ContainerMove,
        container_id,
        "container_move_in_flight",
        "cancel move for",
    )?;
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let res = cancel_container_move(&mut storage, container_id, &now_iso)
        .map_err(|e| map_editing_error(&e))?;
    Ok(json!({
        "container": encode_projection_container_node(&res.container),
        "cancelled": res.cancelled,
        "restoredParentId": res.restored_parent_id,
    }))
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_discard_blocked_container_create<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    ensure_intent_not_in_flight(
        state,
        tearleads_client::repos::intents::LocalIntentLane::ContainerCreate,
        container_id,
        "container_create_in_flight",
        "discard",
    )?;
    let mut storage = HostStoragePort::new(host);
    let discarded = discard_blocked_container_create(&mut storage, container_id)
        .map_err(|e| map_editing_error(&e))?;
    if discarded {
        state.primary_doc_cache.clear();
        if let Some(ref mut rt) = state.sync {
            let mut ids = BTreeSet::new();
            ids.insert(container_id.to_owned());
            rt.engine.drop_container_lanes(&ids);
        }
    }
    Ok(json!({
        "containerId": container_id,
        "discarded": discarded,
    }))
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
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

#[cfg(not(target_arch = "wasm32"))]
fn run_purge_or_empty_trash_json<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    root_id: &str,
    keep_root: bool,
) -> Result<Value, (&'static str, String)> {
    match purge_or_empty_trash_core(host, state, root_id, keep_root)? {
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

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
fn cmd_purge_container<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    run_purge_or_empty_trash_json(host, state, req_str(params, "containerId")?, false)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
fn cmd_empty_trash<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    run_purge_or_empty_trash_json(host, state, req_str(params, "trashContainerId")?, true)
}
