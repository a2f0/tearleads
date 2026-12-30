//! Stateful Protobuf handlers for `EngineRemoteWorkflowService`
//! (`RemoteContainerMutation`, `RemoteAuthWorkflow`, `RemoteOrgWorkflow`,
//! `RemoteRootAdmin`, `TakeRemoteWorkflowResult`, `SeedLocalContinuity`,
//! `SeedLocalSyncRefusals`, `SeedVerifyLocal`).

use tearleads_proto::engine::v1::{
    EngineRemoteWorkflowServiceHandler, RemoteAuthWorkflowRequest, RemoteAuthWorkflowResponse,
    RemoteContainerMutationRequest, RemoteContainerMutationResponse, RemoteOrgWorkflowRequest,
    RemoteOrgWorkflowResponse, RemoteRootAdminRequest, RemoteRootAdminResponse, RemoteWorkflowKind,
    SeedLocalContinuityRequest, SeedLocalContinuityResponse, SeedLocalSyncRefusalsRequest,
    SeedLocalSyncRefusalsResponse, SeedVerifyLocalRequest, SeedVerifyLocalResponse, SyncStatus,
    TakeRemoteWorkflowResultRequest, TakeRemoteWorkflowResultResponse,
};

use crate::auth::proto_remote_auth::decode_remote_auth_workflow_request;
use crate::containers::proto_remote_containers::decode_remote_container_mutation_request;
use crate::host_bridge::EngineHostCallbacks;
use crate::org::proto_remote_org::decode_remote_org_workflow_request;
use crate::org::proto_remote_root::decode_remote_root_admin_request;
use crate::proto_dispatch::{EngineDispatchCtx, EngineProtoError};
use crate::remote::commands_remote::{
    RemoteTapeRawOutput, start_auth_spec_raw, start_container_mutation_decoded_raw,
    start_org_workflow_decoded_raw, start_tape_spec_raw,
};
use crate::remote::remote_secrets::take_remote_workflow_result_core;
use crate::remote::remote_tape::RemoteTapeSpec;
use crate::remote::seed::proto_remote_seed;
use crate::sync::proto_sync::finalize_sync_workflow_slices;
use crate::sync::proto_sync_status::encode_sync_status_proto;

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
    now_iso: Option<&str>,
    claim_token: Option<&str>,
) -> Result<Option<SyncStatus>, EngineProtoError> {
    let raw = start_tape_spec_raw(ctx.host, ctx.state, spec, now_iso, claim_token)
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
        let decoded =
            decode_remote_container_mutation_request(&request, self.state.open_root_identity())?;
        let raw = start_container_mutation_decoded_raw(
            self.host,
            self.state,
            decoded,
            request.now_iso.as_deref(),
            request.claim_token.as_deref(),
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        let status = finish_remote_workflow_proto(self, raw)?;
        Ok(RemoteContainerMutationResponse { status })
    }

    fn remote_auth_workflow(
        &mut self,
        request: RemoteAuthWorkflowRequest,
    ) -> Result<RemoteAuthWorkflowResponse, Self::Error> {
        let parsed =
            decode_remote_auth_workflow_request(&request, self.state.open_root_identity())?;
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
        let decoded =
            decode_remote_org_workflow_request(&request, self.state.open_root_identity())?;
        let raw = start_org_workflow_decoded_raw(
            self.host,
            self.state,
            decoded,
            request.now_iso.as_deref(),
            request.claim_token.as_deref(),
        )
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
        request: SeedLocalContinuityRequest,
    ) -> Result<SeedLocalContinuityResponse, Self::Error> {
        proto_remote_seed::seed_local_continuity(self, request)
    }

    fn seed_local_sync_refusals(
        &mut self,
        request: SeedLocalSyncRefusalsRequest,
    ) -> Result<SeedLocalSyncRefusalsResponse, Self::Error> {
        proto_remote_seed::seed_local_sync_refusals(self, &request)
    }

    fn seed_verify_local(
        &mut self,
        request: SeedVerifyLocalRequest,
    ) -> Result<SeedVerifyLocalResponse, Self::Error> {
        proto_remote_seed::seed_verify_local(self, request)
    }
}
