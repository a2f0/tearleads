//! Primary-document and dormant recovery-folder Protobuf handler helpers for
//! `EngineContainerService`.

use tearleads_client::repos::containers::get_container;
use tearleads_engine::editing::{
    EditingError, ProjectionContainerNode as EngineProjectionNode, discard_recovery_folder,
    list_recovery_folders, set_container_primary_document,
};
use tearleads_engine::sync::SyncError;
use tearleads_proto::engine::v1::{
    DiscardRecoveryFolderRequest, DiscardRecoveryFolderResponse, ListRecoveryFoldersRequest,
    ListRecoveryFoldersResponse, ProjectionContainerNode, RecoveryFolderSummary,
    SetContainerPrimaryDocumentRequest, SetContainerPrimaryDocumentResponse,
};
use tearleads_viewmodels::slice::SliceId;

use crate::commands_container_mutations::{auto_enqueue_metadata_sync, resolve_metadata_writer};
use crate::commands_sessions_parse::map_editing_error;
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};

const PRIMARY_DOC_SLICES: &[SliceId] = &[
    SliceId::Explorer,
    SliceId::Favorites,
    SliceId::SyncQueues,
    SliceId::SystemMonitor,
];

const DISCARD_RECOVERY_SLICES: &[SliceId] = &[
    SliceId::Explorer,
    SliceId::DocumentSession,
    SliceId::Favorites,
    SliceId::OrgManager,
    SliceId::SyncQueues,
    SliceId::SystemMonitor,
];

pub(crate) fn usize_to_u64(value: usize) -> u64 {
    u64::try_from(value).unwrap_or(u64::MAX)
}

pub(crate) fn encode_projection_node(node: EngineProjectionNode) -> ProjectionContainerNode {
    ProjectionContainerNode {
        id: node.id,
        organization_id: node.organization_id,
        parent_id: node.parent_id,
        metadata_document_id: node.metadata_document_id,
        system_slot: node.system_slot,
        name: Some(node.name),
        icon: node.icon,
        primary_document_id: node.primary_document_id,
        effective_access_level: node.effective_access_level,
        root_lane_member: node.root_lane_member,
        metadata_ready: node.metadata_ready,
    }
}

pub(crate) fn reconcile_editing_sessions_refresh<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
) -> bool {
    if ctx.state.editing_sessions.is_empty() {
        return false;
    }
    let before_count = ctx.state.editing_sessions.len();
    let mut storage = HostStoragePort::new(ctx.host);
    let failures = ctx.state.editing_sessions.sync_refresh_all(&mut storage);
    !failures.is_empty() || ctx.state.editing_sessions.len() != before_count
}

/// Maps the error of an edit to a folder's name or icon. If the stored name does not open, the
/// next sync of it reads it again. That sync is asked for here, so that the edit can be repeated.
#[inline(never)]
pub(crate) fn metadata_edit_error<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    container_id: &str,
    err: &EditingError,
) -> EngineProtoError {
    if matches!(err, EditingError::Sync(SyncError::Crdt(_)))
        && let Ok(Some(folder)) = get_container(&mut HostStoragePort::new(ctx.host), container_id)
    {
        let name_document_id = folder.metadata_document_id.as_deref();
        auto_enqueue_metadata_sync(ctx.state, container_id, name_document_id);
    }
    EngineProtoError::from_cmd_err(map_editing_error(err))
}

pub(crate) fn handle_set_container_primary_document<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &SetContainerPrimaryDocumentRequest,
) -> Result<SetContainerPrimaryDocumentResponse, EngineProtoError> {
    let container_id = require_non_empty(&request.container_id, "containerId")?;
    let document_id = validate_opt_non_empty(request.document_id.as_deref(), "documentId")?;
    let runtime_seed = require_non_empty(&request.runtime_peer_seed, "runtimePeerSeed")?;
    let user_id = validate_opt_non_empty(request.user_id.as_deref(), "userId")?;
    let now_iso = format_epoch_ms_iso(ctx.host.now_ms());
    let mut storage = HostStoragePort::new(ctx.host);
    let mut rng = HostRng::new(ctx.host);
    let writer =
        resolve_metadata_writer(&mut storage, &mut rng, runtime_seed, user_id, container_id)
            .map_err(EngineProtoError::from_cmd_err)?;
    let node = set_container_primary_document(
        &mut storage,
        &mut rng,
        container_id,
        document_id,
        &writer,
        &now_iso,
    )
    .map_err(|err| metadata_edit_error(ctx, container_id, &err))?;
    auto_enqueue_metadata_sync(ctx.state, &node.id, node.metadata_document_id.as_deref());
    ctx.state.bump_slices(PRIMARY_DOC_SLICES);
    Ok(SetContainerPrimaryDocumentResponse {
        container: Some(encode_projection_node(node)),
    })
}

pub(crate) fn handle_list_recovery_folders<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: ListRecoveryFoldersRequest,
) -> Result<ListRecoveryFoldersResponse, EngineProtoError> {
    let current_org = validate_opt_non_empty(
        request.current_organization_id.as_deref(),
        "currentOrganizationId",
    )?;
    let accessible = match request.accessible_organizations {
        None => None,
        Some(filter) => {
            for entry in &filter.organization_ids {
                if entry.is_empty() {
                    return Err(EngineProtoError::invalid_argument(
                        "every entry in 'accessibleOrganizationIds' must be a non-empty string",
                    ));
                }
            }
            Some(filter.organization_ids)
        }
    };
    let mut storage = HostStoragePort::new(ctx.host);
    let folders = list_recovery_folders(&mut storage, current_org, accessible.as_deref())
        .map_err(|err| EngineProtoError::from_cmd_err(map_editing_error(&err)))?;
    let recovery_folders = folders
        .into_iter()
        .map(|folder| RecoveryFolderSummary {
            container_id: folder.container_id,
            organization_id: folder.organization_id,
            name: Some(folder.name),
            icon: folder.icon,
            primary_document_id: folder.primary_document_id,
            pending_update_count: usize_to_u64(folder.pending_update_count),
            has_structural_intent: folder.has_structural_intent,
            revision: folder.revision,
        })
        .collect();
    Ok(ListRecoveryFoldersResponse { recovery_folders })
}

pub(crate) fn handle_discard_recovery_folder<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &DiscardRecoveryFolderRequest,
) -> Result<DiscardRecoveryFolderResponse, EngineProtoError> {
    let container_id = require_non_empty(&request.container_id, "containerId")?;
    let organization_id = require_non_empty(&request.organization_id, "organizationId")?;
    let expected_revision = require_non_empty(&request.expected_revision, "expectedRevision")?;
    let now_iso = format_epoch_ms_iso(ctx.host.now_ms());
    let mut storage = HostStoragePort::new(ctx.host);
    let discarded = discard_recovery_folder(
        &mut storage,
        container_id,
        organization_id,
        expected_revision,
        &now_iso,
    )
    .map_err(|err| EngineProtoError::from_cmd_err(map_editing_error(&err)))?;
    let sessions_invalidated = reconcile_editing_sessions_refresh(ctx);
    if discarded {
        ctx.state.bump_slices(DISCARD_RECOVERY_SLICES);
    } else if sessions_invalidated {
        ctx.state.bump_slices(&[SliceId::DocumentSession]);
    }
    Ok(DiscardRecoveryFolderResponse {
        container_id: container_id.to_owned(),
        discarded,
    })
}
