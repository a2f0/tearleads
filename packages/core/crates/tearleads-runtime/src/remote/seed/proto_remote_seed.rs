//! Protobuf handlers of `EngineRemoteWorkflowService` that fill a local database with
//! made-up content (`SeedLocalContinuity`, `SeedLocalSyncRefusals`) and check it
//! (`SeedVerifyLocal`).
//!
//! Only with the Cargo feature `dev-services`. The engine file that the app downloads
//! has `proto_remote_seed_off.rs` in this place.

use tearleads_proto::engine::v1::{
    BlockedContainerCreateIds, SeedLocalContinuityRequest, SeedLocalContinuityResponse,
    SeedLocalSyncRefusalsRequest, SeedLocalSyncRefusalsResponse, SeedRefusalDocumentLocalIds,
    SeedVerifyLocalRequest, SeedVerifyLocalResponse,
};
use tearleads_viewmodels::slice::SliceId;

use crate::containers::proto_containers_recovery::usize_to_u64;
use crate::documents::proto_documents_encode::extract_blob_override;
use crate::host_bridge::EngineHostCallbacks;
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};
use crate::remote::seed::commands_seed::{
    SeedLocalCommonCore, build_memory_assets_raw, require_local_seeding_enabled,
    seed_local_continuity_core, seed_local_sync_refusals_core, seed_verify_local_core,
};

pub(crate) fn seed_local_continuity<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    mut request: SeedLocalContinuityRequest,
) -> Result<SeedLocalContinuityResponse, EngineProtoError> {
    require_local_seeding_enabled(ctx.state).map_err(EngineProtoError::from_cmd_err)?;
    let organization_id = require_non_empty(&request.organization_id, "organizationId")?.to_owned();
    let root_id = require_non_empty(&request.root_id, "rootId")?.to_owned();
    let writer_user_id = require_non_empty(&request.writer_user_id, "writerUserId")?.to_owned();
    if request.signing_private_key.is_empty() {
        return Err(EngineProtoError::invalid_argument(
            "missing required 'signingPrivateKey' bytes",
        ));
    }
    let identity_trust_domain = validate_opt_non_empty(
        request.identity_trust_domain.as_deref(),
        "identityTrustDomain",
    )?
    .map(str::to_owned);
    let reference_date =
        validate_opt_non_empty(request.reference_date.as_deref(), "referenceDate")?
            .map(str::to_owned);
    let raw_assets = std::mem::take(&mut request.assets);
    let assets = build_memory_assets_raw(raw_assets.len(), raw_assets)
        .map_err(EngineProtoError::from_cmd_err)?;
    let r = seed_local_continuity_core(
        ctx.host,
        ctx.state,
        &organization_id,
        reference_date.as_deref(),
        request.apply_member_additions,
        SeedLocalCommonCore {
            root_id: &root_id,
            writer_user_id: &writer_user_id,
            signing_private_key: &request.signing_private_key,
            explicit_epoch1_key: request.epoch1_user_encryption_secret_key.as_deref(),
            identity_trust_domain: identity_trust_domain.as_deref(),
            assets,
            blob_override: extract_blob_override(request.encryption.as_ref()),
        },
    )
    .map_err(EngineProtoError::from_cmd_err)?;
    ctx.state.editing_sessions.clear();
    ctx.state.bump_slices(&SliceId::ALL);
    Ok(SeedLocalContinuityResponse {
        dataset_sha256: r.dataset_sha256,
        contacts_container_id: r.contacts_container_id,
        documents_created: usize_to_u64(r.documents_created),
        documents_skipped_existing: usize_to_u64(r.documents_skipped_existing),
        documents_skipped_purged: usize_to_u64(r.documents_skipped_purged),
        folders_created: usize_to_u64(r.folders_created),
        folders_existing: usize_to_u64(r.folders_existing),
        folders_left: usize_to_u64(r.folders_left),
        attachments_written: usize_to_u64(r.attachments_written),
        note_additions_applied: usize_to_u64(r.note_additions_applied),
        file_additions_applied: usize_to_u64(r.file_additions_applied),
    })
}

pub(crate) fn seed_local_sync_refusals<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &SeedLocalSyncRefusalsRequest,
) -> Result<SeedLocalSyncRefusalsResponse, EngineProtoError> {
    let organization_id = require_non_empty(&request.organization_id, "organizationId")?;
    let root_id = require_non_empty(&request.root_id, "rootId")?;
    let target_folder_id =
        validate_opt_non_empty(request.target_folder_id.as_deref(), "targetFolderId")?
            .unwrap_or(root_id);
    if request.signing_private_key.is_empty() {
        return Err(EngineProtoError::invalid_argument(
            "missing required 'signingPrivateKey' bytes",
        ));
    }
    let include_notice = request.include_local_sync_notice.unwrap_or(true);
    let r = seed_local_sync_refusals_core(
        ctx.host,
        ctx.state,
        organization_id,
        root_id,
        target_folder_id,
        &request.signing_private_key,
        include_notice,
    )
    .map_err(EngineProtoError::from_cmd_err)?;
    ctx.state.editing_sessions.clear();
    ctx.state.bump_slices(&SliceId::ALL);
    Ok(SeedLocalSyncRefusalsResponse {
        blocked_container_create_ids: Some(BlockedContainerCreateIds {
            foreign_parent: r.blocked_container_create_ids.foreign_parent,
            path_too_deep: r.blocked_container_create_ids.path_too_deep,
        }),
        detached_organization_id: r.detached_organization_id,
        detached_pending_folder_move_id: r.detached_pending_folder_move_id,
        detached_retained_folder_id: r.detached_retained_folder_id,
        document_local_ids: Some(SeedRefusalDocumentLocalIds {
            active_orphan: r.document_local_ids.active_orphan,
            detached_orphan: r.document_local_ids.detached_orphan,
            incoming_quarantined: r.document_local_ids.incoming_quarantined,
            move_access_denied: r.document_local_ids.move_access_denied,
            move_destination_deleted: r.document_local_ids.move_destination_deleted,
            move_partially_applied: r.document_local_ids.move_partially_applied,
            rekey_exhausted: r.document_local_ids.rekey_exhausted,
            remotely_purged: r.document_local_ids.remotely_purged,
            request_too_large: r.document_local_ids.request_too_large,
            two_factor_required: r.document_local_ids.two_factor_required,
            write_access_denied: r.document_local_ids.write_access_denied,
        }),
        fixture_count: usize_to_u64(r.fixture_count),
        notice_id: r.notice_id,
    })
}

pub(crate) fn seed_verify_local<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    mut request: SeedVerifyLocalRequest,
) -> Result<SeedVerifyLocalResponse, EngineProtoError> {
    let root_id = require_non_empty(&request.root_id, "rootId")?.to_owned();
    let writer_user_id = require_non_empty(&request.writer_user_id, "writerUserId")?.to_owned();
    if request.signing_private_key.is_empty() {
        return Err(EngineProtoError::invalid_argument(
            "missing required 'signingPrivateKey' bytes",
        ));
    }
    let identity_trust_domain = validate_opt_non_empty(
        request.identity_trust_domain.as_deref(),
        "identityTrustDomain",
    )?
    .map(str::to_owned);
    let verify_date = validate_opt_non_empty(
        request.verify_folders_reference_date.as_deref(),
        "verifyFoldersReferenceDate",
    )?
    .map(str::to_owned);
    let raw_assets = std::mem::take(&mut request.assets);
    let assets = build_memory_assets_raw(raw_assets.len(), raw_assets)
        .map_err(EngineProtoError::from_cmd_err)?;
    let r = seed_verify_local_core(
        ctx.host,
        ctx.state,
        verify_date.as_deref(),
        request.expect_member_additions,
        SeedLocalCommonCore {
            root_id: &root_id,
            writer_user_id: &writer_user_id,
            signing_private_key: &request.signing_private_key,
            explicit_epoch1_key: request.epoch1_user_encryption_secret_key.as_deref(),
            identity_trust_domain: identity_trust_domain.as_deref(),
            assets,
            blob_override: extract_blob_override(request.encryption.as_ref()),
        },
    )
    .map_err(EngineProtoError::from_cmd_err)?;
    Ok(SeedVerifyLocalResponse {
        verified: true,
        documents_verified: usize_to_u64(r.documents_verified),
        folders_verified: usize_to_u64(r.folders_verified),
        attachments_verified: usize_to_u64(r.attachments_verified),
        plaintext_bytes_verified: r.plaintext_bytes_verified,
    })
}
