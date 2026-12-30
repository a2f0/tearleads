//! Test-only legacy JSON command wrappers for `remoteContainerMutation`,
//! `remoteAuthWorkflow`, and `remoteOrgWorkflow`.
//!
//! Removal condition: delete once legacy JSON executor unit tests invoke
//! `EngineRemoteWorkflowService` over typed Protobuf requests directly.

use serde_json::Value;
use tearleads_engine::editing::DOCUMENTS_APP_KIND;

use crate::auth::commands_remote_auth::parse_auth_workflow_spec;
use crate::commands::{opt_str, req_str};
use crate::containers::commands_remote_containers::parse_container_mutation_spec;
use crate::containers::proto_remote_containers::DecodedRemoteContainerMutation;
use crate::host_bridge::EngineHostCallbacks;
use crate::org::commands_remote_org::parse_org_workflow_spec;
use crate::org::proto_remote_org::DecodedRemoteOrgWorkflow;
use crate::remote::commands_remote::{
    RemoteTapeRawOutput, start_auth_spec_raw, start_container_mutation_decoded_raw,
    start_org_workflow_decoded_raw,
};
use crate::remote::remote_secrets::opt_claim_token_str;
use crate::session_state::WasmEngineState;

pub(crate) fn start_remote_container_mutation_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    let read = match opt_str(params, "operation")? {
        Some("verifyDocumentHistory") => {
            let app_kind = opt_str(params, "appKind")?.unwrap_or(DOCUMENTS_APP_KIND);
            Some(DecodedRemoteContainerMutation::VerifyDocumentHistory {
                local_id: req_str(params, "localId")?.to_owned(),
                document_id: req_str(params, "documentId")?.to_owned(),
                app_kind: app_kind.to_owned(),
            })
        }
        Some("readFolderAccess") => Some(DecodedRemoteContainerMutation::ReadFolderAccess {
            container_id: req_str(params, "containerId")?.to_owned(),
        }),
        Some("readDocumentAccess") => Some(DecodedRemoteContainerMutation::ReadDocumentAccess {
            document_id: req_str(params, "documentId")?.to_owned(),
        }),
        Some("exportDocumentProvenance") => {
            Some(DecodedRemoteContainerMutation::ExportDocumentProvenance {
                document_id: req_str(params, "documentId")?.to_owned(),
                trust_manifest_json: opt_str(params, "trustManifestJson")?.map(ToOwned::to_owned),
            })
        }
        Some("recoverDetachedAttachments") => {
            let WasmEngineState {
                ref blob_encryption,
                ref mut sync,
                ..
            } = *state;
            let runtime = sync.as_mut().ok_or_else(|| {
                (
                    "sync_not_initialized",
                    "sync runtime is not initialized; call syncInit first".to_owned(),
                )
            })?;
            return runtime.start_recover_detached_attachments(
                host,
                blob_encryption.as_ref(),
                params,
            );
        }
        _ => None,
    };
    let decoded = match read {
        Some(read) => read,
        None => DecodedRemoteContainerMutation::Mutation(Box::new(parse_container_mutation_spec(
            params,
        )?)),
    };
    start_container_mutation_decoded_raw(
        host,
        state,
        decoded,
        opt_str(params, "nowIso")?,
        opt_claim_token_str(params)?,
    )
}

pub(crate) fn start_remote_auth_workflow_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    let parsed = parse_auth_workflow_spec(params)?;
    let now_iso = opt_str(params, "nowIso")?;
    let claim_token = opt_claim_token_str(params)?;
    start_auth_spec_raw(host, state, parsed, now_iso, claim_token)
}

pub(crate) fn start_remote_org_workflow_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    let operation = req_str(params, "operation")?;
    let decoded = if operation == "syncReadModel" {
        DecodedRemoteOrgWorkflow::SyncReadModel {
            organization_id: req_str(params, "organizationId")?.to_owned(),
            requester_user_id: req_str(params, "requesterUserId")?.to_owned(),
        }
    } else {
        DecodedRemoteOrgWorkflow::Spec(Box::new(parse_org_workflow_spec(operation, params)?))
    };
    start_org_workflow_decoded_raw(
        host,
        state,
        decoded,
        opt_str(params, "nowIso")?,
        opt_claim_token_str(params)?,
    )
}

fn encode_raw_status(
    state: &WasmEngineState,
    (effects, workflow): RemoteTapeRawOutput,
) -> Result<Value, (&'static str, String)> {
    let rt = state.sync.as_ref().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })?;
    Ok(rt.status_json_with_workflow(&effects, workflow.as_ref()))
}

pub(crate) fn cmd_remote_container_mutation<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let raw = start_remote_container_mutation_raw(host, state, params)?;
    encode_raw_status(state, raw)
}

pub(crate) fn cmd_remote_auth_workflow<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let raw = start_remote_auth_workflow_raw(host, state, params)?;
    encode_raw_status(state, raw)
}

pub(crate) fn cmd_remote_org_workflow<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let raw = start_remote_org_workflow_raw(host, state, params)?;
    encode_raw_status(state, raw)
}
