//! Device-first container mutation, delete, purge, and Trash emptying
//! Protobuf handler helpers for `EngineContainerService`.

use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_core::canonical::StringSet;
use tearleads_engine::editing::{
    CreateChildContainerInput, EnsureSystemContainerAction, EnsureSystemContainerInput,
    cancel_container_move, create_child_container, discard_blocked_container_create,
    ensure_system_container, move_container, rename_container, set_container_icon,
};
use tearleads_proto::engine::v1::{
    CancelContainerMoveRequest, CancelContainerMoveResponse, CreateChildContainerRequest,
    CreateChildContainerResponse, DeleteContainerRequest, DeleteContainerResponse,
    DiscardBlockedContainerCreateRequest, DiscardBlockedContainerCreateResponse, EmptyTrashRequest,
    EmptyTrashResponse, EnsureSystemContainerRequest, EnsureSystemContainerResponse,
    LocalDeleteContainerResult, LocalPurgeContainerResult, MoveContainerRequest,
    MoveContainerResponse, PurgeContainerRequest, PurgeContainerResponse, RenameContainerRequest,
    RenameContainerResponse, SetContainerIconRequest, SetContainerIconResponse,
    delete_container_response, empty_trash_response, purge_container_response,
};
use tearleads_viewmodels::slice::SliceId;

use crate::commands_container_delete_purge::{
    DeleteContainerOutcome, PurgeContainerOutcome, delete_container_core, purge_or_empty_trash_core,
};
use crate::commands_container_mutations::{
    auto_enqueue_local_intents, auto_enqueue_metadata_sync, ensure_intent_not_in_flight,
    resolve_metadata_writer,
};
use crate::commands_sessions_parse::map_editing_error;
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::proto_containers_recovery::{
    encode_projection_node, metadata_edit_error, reconcile_editing_sessions_refresh, usize_to_u64,
};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};
use crate::proto_sync_status::encode_sync_status_proto;
use crate::slice_dirty::push_host_effect_slices;

const CONTAINER_MUTATION_SLICES: &[SliceId] = &[
    SliceId::Explorer,
    SliceId::Favorites,
    SliceId::OrgManager,
    SliceId::SyncQueues,
    SliceId::SystemMonitor,
];

pub(crate) const DELETE_PURGE_SLICES: &[SliceId] = &[
    SliceId::Explorer,
    SliceId::DocumentSession,
    SliceId::DocumentHistory,
    SliceId::Calendar,
    SliceId::Favorites,
    SliceId::Contacts,
    SliceId::OrgManager,
    SliceId::SyncQueues,
    SliceId::SystemMonitor,
];

pub(crate) fn handle_create_child_container<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &CreateChildContainerRequest,
) -> Result<CreateChildContainerResponse, EngineProtoError> {
    let parent_id = require_non_empty(&request.parent_id, "parentId")?;
    let organization_id =
        validate_opt_non_empty(request.organization_id.as_deref(), "organizationId")?;
    let name = require_non_empty(&request.name, "name")?;
    let icon = validate_opt_non_empty(request.icon.as_deref(), "icon")?;
    let system_slot = validate_opt_non_empty(request.system_slot.as_deref(), "systemSlot")?;
    let container_id = validate_opt_non_empty(request.container_id.as_deref(), "containerId")?;
    let runtime_seed = require_non_empty(&request.runtime_peer_seed, "runtimePeerSeed")?;
    let user_id = validate_opt_non_empty(request.user_id.as_deref(), "userId")?;
    let now_iso = format_epoch_ms_iso(ctx.host.now_ms());

    let mut storage = HostStoragePort::new(ctx.host);
    let mut rng = HostRng::new(ctx.host);
    let res = create_child_container(
        &mut storage,
        &mut rng,
        &CreateChildContainerInput {
            parent_id,
            organization_id,
            name,
            icon,
            system_slot,
            container_id,
            defer_remote_sync: request.defer_remote_sync,
            await_parent_listing: request.await_parent_listing,
            runtime_seed,
            user_id,
            now_iso: &now_iso,
        },
    )
    .map_err(|err| EngineProtoError::from_cmd_err(map_editing_error(&err)))?;
    if res.intent_enqueued {
        auto_enqueue_local_intents(ctx.state);
    }
    ctx.state.bump_slices(CONTAINER_MUTATION_SLICES);
    Ok(CreateChildContainerResponse {
        container: Some(encode_projection_node(res.container)),
        intent_enqueued: res.intent_enqueued,
    })
}

pub(crate) fn handle_ensure_system_container<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &EnsureSystemContainerRequest,
) -> Result<EnsureSystemContainerResponse, EngineProtoError> {
    let parent_id = require_non_empty(&request.parent_id, "parentId")?;
    let organization_id = request.organization_id.as_str();
    let system_slot = require_non_empty(&request.system_slot, "systemSlot")?;
    let name = require_non_empty(&request.name, "name")?;
    let icon = validate_opt_non_empty(request.icon.as_deref(), "icon")?;
    let runtime_seed = require_non_empty(&request.runtime_peer_seed, "runtimePeerSeed")?;
    let user_id = validate_opt_non_empty(request.user_id.as_deref(), "userId")?;
    let now_iso = format_epoch_ms_iso(ctx.host.now_ms());

    let mut storage = HostStoragePort::new(ctx.host);
    let mut rng = HostRng::new(ctx.host);
    let res = ensure_system_container(
        &mut storage,
        &mut rng,
        &EnsureSystemContainerInput {
            parent_id,
            organization_id,
            system_slot,
            local_copy_id: validate_opt_non_empty(request.local_copy_id.as_deref(), "localCopyId")?,
            name,
            icon,
            defer_remote_sync: request.defer_remote_sync,
            promote_local_only: request.promote_local_only,
            await_parent_listing: request.await_parent_listing,
            runtime_seed,
            user_id,
            now_iso: &now_iso,
        },
    )
    .map_err(|err| EngineProtoError::from_cmd_err(map_editing_error(&err)))?;
    if res.intent_enqueued || res.documents_moved {
        auto_enqueue_local_intents(ctx.state);
    }
    if res.metadata_updated {
        auto_enqueue_metadata_sync(
            ctx.state,
            &res.container.id,
            res.container.metadata_document_id.as_deref(),
        );
    }
    let created = res.action == EnsureSystemContainerAction::Created;
    let promoted = res.action == EnsureSystemContainerAction::Promoted;
    if res.documents_moved {
        ctx.state.primary_doc_cache.clear();
        ctx.state.bump_slices(DELETE_PURGE_SLICES);
    } else if created || promoted || res.intent_enqueued || res.metadata_updated {
        ctx.state.bump_slices(CONTAINER_MUTATION_SLICES);
    }
    Ok(EnsureSystemContainerResponse {
        container: Some(encode_projection_node(res.container)),
        created,
        promoted,
        intent_enqueued: res.intent_enqueued,
        metadata_updated: res.metadata_updated,
        documents_moved: res.documents_moved,
    })
}

pub(crate) fn handle_rename_container<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &RenameContainerRequest,
) -> Result<RenameContainerResponse, EngineProtoError> {
    let container_id = require_non_empty(&request.container_id, "containerId")?;
    let name = require_non_empty(&request.name, "name")?;
    let runtime_seed = require_non_empty(&request.runtime_peer_seed, "runtimePeerSeed")?;
    let user_id = validate_opt_non_empty(request.user_id.as_deref(), "userId")?;
    let now_iso = format_epoch_ms_iso(ctx.host.now_ms());

    let mut storage = HostStoragePort::new(ctx.host);
    let mut rng = HostRng::new(ctx.host);
    let writer =
        resolve_metadata_writer(&mut storage, &mut rng, runtime_seed, user_id, container_id)
            .map_err(EngineProtoError::from_cmd_err)?;
    let node = rename_container(
        &mut storage,
        &mut rng,
        container_id,
        name,
        &writer,
        &now_iso,
    )
    .map_err(|err| metadata_edit_error(ctx, container_id, &err))?;
    auto_enqueue_metadata_sync(ctx.state, &node.id, node.metadata_document_id.as_deref());
    ctx.state.bump_slices(CONTAINER_MUTATION_SLICES);
    Ok(RenameContainerResponse {
        container: Some(encode_projection_node(node)),
    })
}

pub(crate) fn handle_set_container_icon<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &SetContainerIconRequest,
) -> Result<SetContainerIconResponse, EngineProtoError> {
    let container_id = require_non_empty(&request.container_id, "containerId")?;
    let icon = validate_opt_non_empty(request.icon.as_deref(), "icon")?;
    let runtime_seed = require_non_empty(&request.runtime_peer_seed, "runtimePeerSeed")?;
    let user_id = validate_opt_non_empty(request.user_id.as_deref(), "userId")?;
    let now_iso = format_epoch_ms_iso(ctx.host.now_ms());

    let mut storage = HostStoragePort::new(ctx.host);
    let mut rng = HostRng::new(ctx.host);
    let writer =
        resolve_metadata_writer(&mut storage, &mut rng, runtime_seed, user_id, container_id)
            .map_err(EngineProtoError::from_cmd_err)?;
    let node = set_container_icon(
        &mut storage,
        &mut rng,
        container_id,
        icon,
        &writer,
        &now_iso,
    )
    .map_err(|err| metadata_edit_error(ctx, container_id, &err))?;
    auto_enqueue_metadata_sync(ctx.state, &node.id, node.metadata_document_id.as_deref());
    ctx.state.bump_slices(CONTAINER_MUTATION_SLICES);
    Ok(SetContainerIconResponse {
        container: Some(encode_projection_node(node)),
    })
}

pub(crate) fn handle_move_container<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &MoveContainerRequest,
) -> Result<MoveContainerResponse, EngineProtoError> {
    let container_id = require_non_empty(&request.container_id, "containerId")?;
    let target_parent_id = require_non_empty(&request.target_parent_id, "targetParentId")?;
    ensure_intent_not_in_flight(
        ctx.state,
        LocalIntentLane::ContainerCreate,
        container_id,
        "container_create_in_flight",
        "move",
    )
    .map_err(EngineProtoError::from_cmd_err)?;
    ensure_intent_not_in_flight(
        ctx.state,
        LocalIntentLane::ContainerMove,
        container_id,
        "container_move_in_flight",
        "move",
    )
    .map_err(EngineProtoError::from_cmd_err)?;
    let now_iso = format_epoch_ms_iso(ctx.host.now_ms());
    let mut storage = HostStoragePort::new(ctx.host);
    let mut rng = HostRng::new(ctx.host);
    let res = move_container(
        &mut storage,
        &mut rng,
        container_id,
        target_parent_id,
        &now_iso,
    )
    .map_err(|err| EngineProtoError::from_cmd_err(map_editing_error(&err)))?;
    // Moving or re-targeting the folder clears any prior refusal backoff and wakes replay.
    if res.moved || res.intent_enqueued {
        crate::sync_refused_moves::clear_refused_move_for_state(
            ctx.state,
            LocalIntentLane::ContainerMove,
            container_id,
        );
        auto_enqueue_local_intents(ctx.state);
    }
    ctx.state.bump_slices(CONTAINER_MUTATION_SLICES);
    Ok(MoveContainerResponse {
        container: Some(encode_projection_node(res.container)),
        previous_parent_id: res.previous_parent_id,
        moved: res.moved,
        intent_enqueued: res.intent_enqueued,
    })
}

pub(crate) fn handle_cancel_container_move<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &CancelContainerMoveRequest,
) -> Result<CancelContainerMoveResponse, EngineProtoError> {
    let container_id = require_non_empty(&request.container_id, "containerId")?;
    ensure_intent_not_in_flight(
        ctx.state,
        LocalIntentLane::ContainerMove,
        container_id,
        "container_move_in_flight",
        "cancel move for",
    )
    .map_err(EngineProtoError::from_cmd_err)?;
    let now_iso = format_epoch_ms_iso(ctx.host.now_ms());
    let mut storage = HostStoragePort::new(ctx.host);
    let mut rng = HostRng::new(ctx.host);
    let res = cancel_container_move(&mut storage, &mut rng, container_id, &now_iso)
        .map_err(|err| EngineProtoError::from_cmd_err(map_editing_error(&err)))?;
    if res.cancelled {
        crate::sync_refused_moves::clear_refused_move_for_state(
            ctx.state,
            LocalIntentLane::ContainerMove,
            container_id,
        );
        auto_enqueue_local_intents(ctx.state);
    }
    ctx.state.bump_slices(CONTAINER_MUTATION_SLICES);
    Ok(CancelContainerMoveResponse {
        container: Some(encode_projection_node(res.container)),
        cancelled: res.cancelled,
        restored_parent_id: res.restored_parent_id,
    })
}

pub(crate) fn handle_discard_blocked_container_create<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &DiscardBlockedContainerCreateRequest,
) -> Result<DiscardBlockedContainerCreateResponse, EngineProtoError> {
    let container_id = require_non_empty(&request.container_id, "containerId")?;
    ensure_intent_not_in_flight(
        ctx.state,
        LocalIntentLane::ContainerCreate,
        container_id,
        "container_create_in_flight",
        "discard",
    )
    .map_err(EngineProtoError::from_cmd_err)?;
    let mut storage = HostStoragePort::new(ctx.host);
    let discarded = discard_blocked_container_create(&mut storage, container_id)
        .map_err(|err| EngineProtoError::from_cmd_err(map_editing_error(&err)))?;
    if discarded {
        ctx.state.primary_doc_cache.clear();
        if let Some(ref mut rt) = ctx.state.sync {
            let mut ids = StringSet::new();
            ids.insert(container_id.to_owned());
            rt.engine.drop_container_lanes(&ids);
        }
        ctx.state.bump_slices(CONTAINER_MUTATION_SLICES);
    }
    Ok(DiscardBlockedContainerCreateResponse {
        container_id: container_id.to_owned(),
        discarded,
    })
}

pub(crate) fn bump_delete_purge_slices(
    state: &mut crate::session_state::WasmEngineState,
    effects: &[tearleads_client::execution::HostEffect],
) {
    let mut dirty = DELETE_PURGE_SLICES.to_vec();
    push_host_effect_slices(effects, &mut dirty);
    state.bump_slices(&dirty);
}

pub(crate) fn handle_delete_container<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &DeleteContainerRequest,
) -> Result<DeleteContainerResponse, EngineProtoError> {
    let container_id = require_non_empty(&request.container_id, "containerId")?;
    let required_ancestor_id = validate_opt_non_empty(
        request.required_ancestor_id.as_deref(),
        "requiredAncestorId",
    )?
    .map(str::to_owned);
    let outcome = delete_container_core(ctx.host, ctx.state, container_id, required_ancestor_id)
        .map_err(EngineProtoError::from_cmd_err)?;
    match outcome {
        DeleteContainerOutcome::Local { container_id } => {
            ctx.state.bump_slices(DELETE_PURGE_SLICES);
            Ok(DeleteContainerResponse {
                outcome: Some(delete_container_response::Outcome::Local(
                    LocalDeleteContainerResult {
                        container_id,
                        deleted: true,
                        deleted_at: None,
                    },
                )),
            })
        }
        DeleteContainerOutcome::Remote { effects, workflow } => {
            bump_delete_purge_slices(ctx.state, &effects);
            let sync_status = ctx
                .state
                .sync
                .as_ref()
                .map(|rt| encode_sync_status_proto(rt, &effects, workflow.as_ref()))
                .ok_or_else(|| {
                    EngineProtoError::from_cmd_err((
                        "sync_not_initialized",
                        "sync runtime missing after starting remote deleteContainer".to_owned(),
                    ))
                })?;
            Ok(DeleteContainerResponse {
                outcome: Some(delete_container_response::Outcome::RemoteSyncStatus(
                    sync_status,
                )),
            })
        }
    }
}

enum PurgeOrEmptyResult {
    Local(LocalPurgeContainerResult),
    Remote(Box<tearleads_proto::engine::v1::SyncStatus>),
}

fn finish_purge_or_empty_trash<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    root_id: &str,
    keep_root: bool,
    continuation: Option<&str>,
) -> Result<PurgeOrEmptyResult, EngineProtoError> {
    let outcome = purge_or_empty_trash_core(ctx.host, ctx.state, root_id, keep_root, continuation)
        .map_err(EngineProtoError::from_cmd_err)?;
    let _ = reconcile_editing_sessions_refresh(ctx);
    match outcome {
        PurgeContainerOutcome::Local(out) => {
            ctx.state.bump_slices(DELETE_PURGE_SLICES);
            Ok(PurgeOrEmptyResult::Local(LocalPurgeContainerResult {
                root_container_id: out.root_container_id,
                purged_document_count: usize_to_u64(out.purged_document_count),
                unlinked_document_count: usize_to_u64(out.unlinked_document_count),
                deleted_container_ids: out.deleted_container_ids,
            }))
        }
        PurgeContainerOutcome::Remote { effects, workflow } => {
            bump_delete_purge_slices(ctx.state, &effects);
            let sync_status = ctx
                .state
                .sync
                .as_ref()
                .map(|rt| encode_sync_status_proto(rt, &effects, workflow.as_ref()))
                .ok_or_else(|| {
                    EngineProtoError::from_cmd_err((
                        "sync_not_initialized",
                        "sync runtime missing after starting remote purge/emptyTrash".to_owned(),
                    ))
                })?;
            Ok(PurgeOrEmptyResult::Remote(Box::new(sync_status)))
        }
    }
}

pub(crate) fn handle_purge_container<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &PurgeContainerRequest,
) -> Result<PurgeContainerResponse, EngineProtoError> {
    let container_id = require_non_empty(&request.container_id, "containerId")?;
    let outcome = match finish_purge_or_empty_trash(
        ctx,
        container_id,
        false,
        validate_opt_non_empty(request.continuation.as_deref(), "continuation")?,
    )? {
        PurgeOrEmptyResult::Local(local) => purge_container_response::Outcome::Local(local),
        PurgeOrEmptyResult::Remote(remote) => {
            purge_container_response::Outcome::RemoteSyncStatus(*remote)
        }
    };
    Ok(PurgeContainerResponse {
        outcome: Some(outcome),
    })
}

pub(crate) fn handle_empty_trash<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &EmptyTrashRequest,
) -> Result<EmptyTrashResponse, EngineProtoError> {
    let trash_container_id = require_non_empty(&request.trash_container_id, "trashContainerId")?;
    let outcome = match finish_purge_or_empty_trash(
        ctx,
        trash_container_id,
        true,
        validate_opt_non_empty(request.continuation.as_deref(), "continuation")?,
    )? {
        PurgeOrEmptyResult::Local(local) => empty_trash_response::Outcome::Local(local),
        PurgeOrEmptyResult::Remote(remote) => {
            empty_trash_response::Outcome::RemoteSyncStatus(*remote)
        }
    };
    Ok(EmptyTrashResponse {
        outcome: Some(outcome),
    })
}
