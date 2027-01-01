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
use crate::proto_dispatch::{EngineDispatchCtx, EngineProtoError, forward_engine_rpcs};
use crate::remote::commands_remote::{
    RemoteCall, remote_call, start_auth_spec_raw, start_container_mutation_decoded_raw,
    start_org_workflow_decoded_raw, start_tape_spec_raw,
};
use crate::remote::remote_secrets::take_remote_workflow_result_core;
use crate::remote::remote_tape::RemoteTapeSpec;
use crate::remote::seed::proto_remote_seed;
use crate::sync::proto_sync::finish_sync_workflow;
use crate::sync::proto_sync_helpers::SyncStepOutput;

fn encode_remote_kind_proto(kind: &str) -> Result<i32, EngineProtoError> {
    match kind {
        "remoteContainerMutation" => Ok(RemoteWorkflowKind::RemoteContainerMutation.into()),
        "remoteAuthWorkflow" => Ok(RemoteWorkflowKind::RemoteAuthWorkflow.into()),
        "remoteOrgWorkflow" => Ok(RemoteWorkflowKind::RemoteOrgWorkflow.into()),
        "remoteRootAdmin" => Ok(RemoteWorkflowKind::RemoteRootAdmin.into()),
        "containerDeletePurge" => Ok(RemoteWorkflowKind::ContainerDeletePurge.into()),
        _ => Err(EngineProtoError::from((
            "encode_error",
            format!("unsupported remote workflow kind '{kind}'"),
        ))),
    }
}

pub(crate) fn start_and_finish_remote_tape<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    spec: RemoteTapeSpec,
    call: RemoteCall<'_>,
) -> Result<Option<SyncStatus>, EngineProtoError> {
    let raw = start_tape_spec_raw(ctx.host, ctx.state, spec, call)?;
    finish_remote_workflow_proto(ctx, raw)
}

fn finish_remote_workflow_proto<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    (effects, workflow): SyncStepOutput,
) -> Result<Option<SyncStatus>, EngineProtoError> {
    finish_sync_workflow(ctx, &effects, workflow.as_ref(), false)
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
            remote_call!(request),
        )?;
        let status = finish_remote_workflow_proto(self, raw)?;
        Ok(RemoteContainerMutationResponse { status })
    }

    fn remote_auth_workflow(
        &mut self,
        request: RemoteAuthWorkflowRequest,
    ) -> Result<RemoteAuthWorkflowResponse, Self::Error> {
        let parsed =
            decode_remote_auth_workflow_request(&request, self.state.open_root_identity())?;
        let raw = start_auth_spec_raw(self.host, self.state, parsed, remote_call!(request))?;
        let status = finish_remote_workflow_proto(self, raw)?;
        Ok(RemoteAuthWorkflowResponse { status })
    }

    fn remote_org_workflow(
        &mut self,
        request: RemoteOrgWorkflowRequest,
    ) -> Result<RemoteOrgWorkflowResponse, Self::Error> {
        let decoded =
            decode_remote_org_workflow_request(&request, self.state.open_root_identity())?;
        let raw =
            start_org_workflow_decoded_raw(self.host, self.state, decoded, remote_call!(request))?;
        let status = finish_remote_workflow_proto(self, raw)?;
        Ok(RemoteOrgWorkflowResponse { status })
    }

    fn remote_root_admin(
        &mut self,
        request: RemoteRootAdminRequest,
    ) -> Result<RemoteRootAdminResponse, Self::Error> {
        let spec = RemoteTapeSpec::RootAdmin(Box::new(decode_remote_root_admin_request(&request)?));
        let status = start_and_finish_remote_tape(self, spec, remote_call!(request))?;
        Ok(RemoteRootAdminResponse { status })
    }

    fn take_remote_workflow_result(
        &mut self,
        request: TakeRemoteWorkflowResultRequest,
    ) -> Result<TakeRemoteWorkflowResultResponse, Self::Error> {
        let Some(stored) = take_remote_workflow_result_core(
            self.state,
            request.workflow_id,
            &request.claim_token,
        )?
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
                EngineProtoError::from((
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

    forward_engine_rpcs! { ctx, request;
        seed_local_continuity(SeedLocalContinuityRequest) -> SeedLocalContinuityResponse
            = proto_remote_seed::seed_local_continuity(ctx, request);
        seed_local_sync_refusals(SeedLocalSyncRefusalsRequest) -> SeedLocalSyncRefusalsResponse
            = proto_remote_seed::seed_local_sync_refusals(ctx, &request);
        seed_verify_local(SeedVerifyLocalRequest) -> SeedVerifyLocalResponse
            = proto_remote_seed::seed_verify_local(ctx, request);
    }
}
