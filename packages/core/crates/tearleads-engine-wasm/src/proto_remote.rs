//! Stateful Protobuf handlers for `EngineRemoteWorkflowService`
//! (`RemoteContainerMutation`, `RemoteAuthWorkflow`, `RemoteOrgWorkflow`,
//! `RemoteRootAdmin`, `TakeRemoteWorkflowResult`, `SeedLocalContinuity`,
//! `SeedLocalSyncRefusals`, `SeedVerifyLocal`).

use serde_json::Value;
use tearleads_proto::engine::v1::{
    BlockedContainerCreateIds, EngineRemoteWorkflowServiceHandler, RemoteAuthWorkflowRequest,
    RemoteAuthWorkflowResponse, RemoteContainerMutationRequest, RemoteContainerMutationResponse,
    RemoteOrgWorkflowRequest, RemoteOrgWorkflowResponse, RemoteRootAdminRequest,
    RemoteRootAdminResponse, RemoteWorkflowKind, SeedLocalContinuityRequest,
    SeedLocalContinuityResponse, SeedLocalSyncRefusalsRequest, SeedLocalSyncRefusalsResponse,
    SeedRefusalDocumentLocalIds, SeedVerifyLocalRequest, SeedVerifyLocalResponse, SyncStatus,
    TakeRemoteWorkflowResultRequest, TakeRemoteWorkflowResultResponse,
};
use tearleads_viewmodels::slice::SliceId;

use crate::commands_remote::{
    RemoteTapeRawOutput, start_auth_spec_raw, start_remote_container_mutation_raw,
    start_remote_org_workflow_raw, start_tape_spec_raw,
};
use crate::commands_seed::{
    SeedLocalCommonCore, build_memory_assets_raw, require_local_seeding_enabled,
    seed_local_continuity_core, seed_local_sync_refusals_core, seed_verify_local_core,
};
use crate::host_bridge::EngineHostCallbacks;
use crate::proto_containers_recovery::usize_to_u64;
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};
use crate::proto_documents_encode::extract_blob_override;
use crate::proto_remote_auth::decode_remote_auth_workflow_request;
use crate::proto_remote_root::decode_remote_root_admin_request;
use crate::proto_sync::finalize_sync_workflow_slices;
use crate::proto_sync_status::encode_sync_status_proto;
use crate::remote_secrets::take_remote_workflow_result_core;
use crate::remote_tape::RemoteTapeSpec;

fn parse_params_json_object(raw: &str) -> Result<Value, EngineProtoError> {
    let parsed: Value = serde_json::from_str(raw).map_err(|err| {
        EngineProtoError::invalid_argument(format!("invalid 'paramsJson': {err}"))
    })?;
    if !parsed.is_object() {
        return Err(EngineProtoError::invalid_argument(
            "'paramsJson' must encode a JSON object",
        ));
    }
    Ok(parsed)
}

fn encode_remote_kind_proto(kind: &str) -> Result<i32, EngineProtoError> {
    match kind {
        "remoteContainerMutation" => Ok(RemoteWorkflowKind::RemoteContainerMutation.into()),
        "remoteAuthWorkflow" => Ok(RemoteWorkflowKind::RemoteAuthWorkflow.into()),
        "remoteOrgWorkflow" => Ok(RemoteWorkflowKind::RemoteOrgWorkflow.into()),
        "remoteRootAdmin" => Ok(RemoteWorkflowKind::RemoteRootAdmin.into()),
        "containerDeletePurge" => Ok(RemoteWorkflowKind::ContainerDeletePurge.into()),
        _ => Err(EngineProtoError::from_cmd_err((
            "encode_error",
            format!("unsupported remote workflow kind '{kind}'"),
        ))),
    }
}

pub(crate) fn start_and_finish_remote_tape<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    spec: RemoteTapeSpec,
    requires_session: bool,
    now_iso: Option<&str>,
    claim_token: Option<&str>,
) -> Result<Option<SyncStatus>, EngineProtoError> {
    let raw = start_tape_spec_raw(
        ctx.host,
        ctx.state,
        spec,
        requires_session,
        now_iso,
        claim_token,
    )
    .map_err(EngineProtoError::from_cmd_err)?;
    finish_remote_workflow_proto(ctx, raw)
}

fn finish_remote_workflow_proto<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    (effects, workflow): RemoteTapeRawOutput,
) -> Result<Option<SyncStatus>, EngineProtoError> {
    let rt = ctx
        .state
        .require_sync_ref()
        .map_err(EngineProtoError::from_cmd_err)?;
    let status = Some(encode_sync_status_proto(rt, &effects, workflow.as_ref()));
    finalize_sync_workflow_slices(ctx, &effects, false);
    Ok(status)
}

impl<H: EngineHostCallbacks> EngineRemoteWorkflowServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn remote_container_mutation(
        &mut self,
        request: RemoteContainerMutationRequest,
    ) -> Result<RemoteContainerMutationResponse, Self::Error> {
        let params = parse_params_json_object(&request.params_json)?;
        let raw = start_remote_container_mutation_raw(self.host, self.state, &params)
            .map_err(EngineProtoError::from_cmd_err)?;
        let status = finish_remote_workflow_proto(self, raw)?;
        Ok(RemoteContainerMutationResponse { status })
    }

    fn remote_auth_workflow(
        &mut self,
        request: RemoteAuthWorkflowRequest,
    ) -> Result<RemoteAuthWorkflowResponse, Self::Error> {
        let parsed = decode_remote_auth_workflow_request(&request)?;
        let raw = start_auth_spec_raw(
            self.host,
            self.state,
            parsed,
            request.now_iso.as_deref(),
            request.claim_token.as_deref(),
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        let status = finish_remote_workflow_proto(self, raw)?;
        Ok(RemoteAuthWorkflowResponse { status })
    }

    fn remote_org_workflow(
        &mut self,
        request: RemoteOrgWorkflowRequest,
    ) -> Result<RemoteOrgWorkflowResponse, Self::Error> {
        let params = parse_params_json_object(&request.params_json)?;
        let raw = start_remote_org_workflow_raw(self.host, self.state, &params)
            .map_err(EngineProtoError::from_cmd_err)?;
        let status = finish_remote_workflow_proto(self, raw)?;
        Ok(RemoteOrgWorkflowResponse { status })
    }

    fn remote_root_admin(
        &mut self,
        request: RemoteRootAdminRequest,
    ) -> Result<RemoteRootAdminResponse, Self::Error> {
        let spec = RemoteTapeSpec::RootAdmin(Box::new(decode_remote_root_admin_request(&request)?));
        let status = start_and_finish_remote_tape(
            self,
            spec,
            true,
            request.now_iso.as_deref(),
            request.claim_token.as_deref(),
        )?;
        Ok(RemoteRootAdminResponse { status })
    }

    fn take_remote_workflow_result(
        &mut self,
        request: TakeRemoteWorkflowResultRequest,
    ) -> Result<TakeRemoteWorkflowResultResponse, Self::Error> {
        let Some(stored) =
            take_remote_workflow_result_core(self.state, request.workflow_id, &request.claim_token)
                .map_err(EngineProtoError::from_cmd_err)?
        else {
            return Ok(TakeRemoteWorkflowResultResponse {
                found: false,
                workflow_id: request.workflow_id,
                kind: None,
                operation: None,
                data_json: None,
            });
        };
        let kind = encode_remote_kind_proto(stored.kind)?;
        let data_json = std::str::from_utf8(&stored.payload_json)
            .map(str::to_owned)
            .map_err(|err| {
                EngineProtoError::from_cmd_err((
                    "decode_error",
                    format!("corrupted workflow payload: {err}"),
                ))
            })?;
        Ok(TakeRemoteWorkflowResultResponse {
            found: true,
            workflow_id: stored.workflow_id,
            kind: Some(kind),
            operation: Some(stored.operation.to_owned()),
            data_json: Some(data_json),
        })
    }

    fn seed_local_continuity(
        &mut self,
        mut request: SeedLocalContinuityRequest,
    ) -> Result<SeedLocalContinuityResponse, Self::Error> {
        require_local_seeding_enabled(self.state).map_err(EngineProtoError::from_cmd_err)?;
        let organization_id =
            require_non_empty(&request.organization_id, "organizationId")?.to_owned();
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
            self.host,
            self.state,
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
        self.state.editing_sessions.clear();
        self.state.bump_slices(&SliceId::ALL);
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

    fn seed_local_sync_refusals(
        &mut self,
        request: SeedLocalSyncRefusalsRequest,
    ) -> Result<SeedLocalSyncRefusalsResponse, Self::Error> {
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
            self.host,
            self.state,
            organization_id,
            root_id,
            target_folder_id,
            &request.signing_private_key,
            include_notice,
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        self.state.editing_sessions.clear();
        self.state.bump_slices(&SliceId::ALL);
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

    fn seed_verify_local(
        &mut self,
        mut request: SeedVerifyLocalRequest,
    ) -> Result<SeedVerifyLocalResponse, Self::Error> {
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
            self.host,
            self.state,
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
}
