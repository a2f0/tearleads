//! Test-only legacy JSON command wrappers for `remoteAuthWorkflow` and
//! `remoteOrgWorkflow`.
//!
//! Removal condition: delete once legacy JSON executor unit tests invoke
//! `EngineRemoteWorkflowService` over typed Protobuf requests directly.

use serde_json::Value;

use crate::auth::commands_remote_auth::parse_auth_workflow_spec;
use crate::commands::{opt_str, req_str};
use crate::host_bridge::EngineHostCallbacks;
use crate::org::commands_remote_org::parse_org_workflow_spec;
use crate::org::proto_remote_org::DecodedRemoteOrgWorkflow;
use crate::remote::commands_remote::{
    RemoteTapeRawOutput, start_auth_spec_raw, start_org_workflow_decoded_raw,
};
use crate::remote::remote_secrets::opt_claim_token_str;
use crate::session_state::WasmEngineState;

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
