//! Device-first container mutation core helpers (`createChildContainer`,
//! `ensureSystemContainer`, `renameContainer`, `setContainerIcon`,
//! `setContainerPrimaryDocument`, `moveContainer`, `cancelContainerMove`,
//! `discardBlockedContainerCreate`) for `tearleads-engine-wasm`.

use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_core::canonical::StringSet;
use tearleads_engine::editing::{
    CONTAINER_METADATA_APP_KIND, CancelContainerMoveResult, CreateChildContainerInput,
    CreateChildContainerResult, EditingError, EnsureSystemContainerInput,
    EnsureSystemContainerResult, MoveContainerResult, ProjectionContainerNode,
    cancel_container_move, create_child_container, discard_blocked_container_create,
    ensure_system_container, move_container, rename_container, set_container_icon,
    set_container_primary_document,
};
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::{RecordWriter, SyncError};

use crate::documents::commands_documents::resolve_record_writer;
use crate::documents::commands_sessions_parse::map_editing_error;
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;
use crate::sync::intents::sync_refused_moves::clear_refused_move_for_state;

#[cfg(test)]
#[path = "commands_container_mutations_json.rs"]
mod json_dispatch;
#[cfg(test)]
pub(crate) use json_dispatch::{cmd_edit_container_metadata, dispatch_mutation_or_seed_method};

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

fn resolve_metadata_writer<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    rng: &mut HostRng<'_, H>,
    runtime_seed: &str,
    user_id: Option<&str>,
    container_id: &str,
) -> Result<RecordWriter, (&'static str, String)> {
    resolve_record_writer(
        storage,
        rng,
        CONTAINER_METADATA_APP_KIND,
        container_id,
        runtime_seed,
        user_id,
    )
}

/// Container metadata CRDT mutation applied by [`edit_container_metadata_core`].
#[derive(Clone, Copy)]
pub(crate) enum ContainerMetadataEdit<'a> {
    Rename(&'a str),
    SetIcon(Option<&'a str>),
    SetPrimaryDocument(Option<&'a str>),
}

/// Shared execution core for `createChildContainer`.
#[inline(never)]
pub(crate) fn create_child_container_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    input: &CreateChildContainerInput<'_>,
) -> Result<CreateChildContainerResult, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let res =
        create_child_container(&mut storage, &mut rng, input).map_err(|e| map_editing_error(&e))?;
    if res.intent_enqueued {
        auto_enqueue_local_intents(state);
    }
    Ok(res)
}

/// Shared execution core for `ensureSystemContainer`.
#[inline(never)]
pub(crate) fn ensure_system_container_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    input: &EnsureSystemContainerInput<'_>,
) -> Result<EnsureSystemContainerResult, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let res = ensure_system_container(&mut storage, &mut rng, input)
        .map_err(|e| map_editing_error(&e))?;
    if res.intent_enqueued || res.documents_moved {
        auto_enqueue_local_intents(state);
    }
    if res.metadata_updated {
        auto_enqueue_metadata_sync(
            state,
            &res.container.id,
            res.container.metadata_document_id.as_deref(),
        );
    }
    Ok(res)
}

/// Shared execution core for `renameContainer`, `setContainerIcon`, and
/// `setContainerPrimaryDocument`. If the stored metadata CRDT does not open,
/// requests a fresh metadata sync so the edit can be repeated.
#[inline(never)]
pub(crate) fn edit_container_metadata_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    container_id: &str,
    runtime_seed: &str,
    user_id: Option<&str>,
    edit: ContainerMetadataEdit<'_>,
) -> Result<ProjectionContainerNode, (&'static str, String)> {
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let writer =
        resolve_metadata_writer(&mut storage, &mut rng, runtime_seed, user_id, container_id)?;
    let result = match edit {
        ContainerMetadataEdit::Rename(name) => rename_container(
            &mut storage,
            &mut rng,
            container_id,
            name,
            &writer,
            &now_iso,
        ),
        ContainerMetadataEdit::SetIcon(icon) => set_container_icon(
            &mut storage,
            &mut rng,
            container_id,
            icon,
            &writer,
            &now_iso,
        ),
        ContainerMetadataEdit::SetPrimaryDocument(doc_id) => set_container_primary_document(
            &mut storage,
            &mut rng,
            container_id,
            doc_id,
            &writer,
            &now_iso,
        ),
    };
    let node = match result {
        Ok(node) => node,
        Err(err) => {
            if matches!(err, EditingError::Sync(SyncError::Crdt(_)))
                && let Ok(Some(folder)) = get_container(&mut storage, container_id)
            {
                auto_enqueue_metadata_sync(
                    state,
                    container_id,
                    folder.metadata_document_id.as_deref(),
                );
            }
            return Err(map_editing_error(&err));
        }
    };
    auto_enqueue_metadata_sync(state, &node.id, node.metadata_document_id.as_deref());
    Ok(node)
}

pub(crate) fn ensure_intent_not_in_flight(
    state: &WasmEngineState,
    lane: LocalIntentLane,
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

/// Shared execution core for `moveContainer`.
#[inline(never)]
pub(crate) fn move_container_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    container_id: &str,
    target_parent_id: &str,
) -> Result<MoveContainerResult, (&'static str, String)> {
    ensure_intent_not_in_flight(
        state,
        LocalIntentLane::ContainerCreate,
        container_id,
        "container_create_in_flight",
        "move",
    )?;
    ensure_intent_not_in_flight(
        state,
        LocalIntentLane::ContainerMove,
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
    // Moving or re-targeting the folder clears any prior refusal backoff and wakes replay.
    if res.moved || res.intent_enqueued {
        clear_refused_move_for_state(state, LocalIntentLane::ContainerMove, container_id);
        auto_enqueue_local_intents(state);
    }
    Ok(res)
}

/// Shared execution core for `cancelContainerMove`.
#[inline(never)]
pub(crate) fn cancel_container_move_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    container_id: &str,
) -> Result<CancelContainerMoveResult, (&'static str, String)> {
    ensure_intent_not_in_flight(
        state,
        LocalIntentLane::ContainerMove,
        container_id,
        "container_move_in_flight",
        "cancel move for",
    )?;
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let res = cancel_container_move(&mut storage, &mut rng, container_id, &now_iso)
        .map_err(|e| map_editing_error(&e))?;
    if res.cancelled {
        clear_refused_move_for_state(state, LocalIntentLane::ContainerMove, container_id);
        auto_enqueue_local_intents(state);
    }
    Ok(res)
}

/// Shared execution core for `discardBlockedContainerCreate`.
#[inline(never)]
pub(crate) fn discard_blocked_container_create_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    container_id: &str,
) -> Result<bool, (&'static str, String)> {
    ensure_intent_not_in_flight(
        state,
        LocalIntentLane::ContainerCreate,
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
            let mut ids = StringSet::new();
            ids.insert(container_id.to_owned());
            rt.engine.drop_container_lanes(&ids);
        }
    }
    Ok(discarded)
}
