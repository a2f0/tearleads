//! A member asks to leave an organization, or takes that back.

use serde_json::Value;
use tearleads_engine::admin::group_change_reads::read_members_head;
use tearleads_engine::admin::org_grants::{
    file_organization_leave_request, sign_organization_leave_request,
    withdraw_organization_leave_request,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::json_obj;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::{MutationPorts, SyncError};

use super::{OrgWorkflowExecCtx, encode_membership};
use crate::host_bridge::EngineHostCallbacks;
use crate::org::commands_remote_org::founder::{has_read_policy, not_ready, reads_who_founded};
use crate::org::commands_remote_org_local::LeaveOrgPayload;

/// Files or withdraws the request to leave. The engine reads which state of Members the
/// request is about. The outcome is `not_ready`, and nothing was sent, if this device does
/// not know the organization yet.
#[inline(never)]
pub(super) fn exec_leave_org<H: EngineHostCallbacks>(
    ctx: OrgWorkflowExecCtx<'_, '_, '_, '_, H>,
    organization_id: &str,
    payload: &LeaveOrgPayload,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let slices = vec!["org-manager", "system-monitor"];
    let signer = match payload {
        LeaveOrgPayload::Withdraw => {
            let membership = withdraw_organization_leave_request(ctx.client, organization_id)?;
            let answer = json_obj! {
                "outcome": "withdrawn",
                "membership": encode_membership(&membership),
            };
            return Ok((answer, slices));
        }
        LeaveOrgPayload::SignWithEnrolledDevice { .. } => {
            let why = "the enrolled device's signing key was not loaded";
            return Err(SyncError::protocol(why));
        }
        LeaveOrgPayload::Sign { signer } => signer,
    };
    let has_read = has_read_policy(ctx.storage, organization_id)?;
    let is_known = match ctx.executor {
        _ if has_read => true,
        None => false,
        Some(exec) => {
            let mut ports = MutationPorts {
                exec,
                storage: ctx.storage,
                client: ctx.client.as_sync_client_mut(),
                crypto: &PureRustBulkCrypto,
                rng: ctx.rng,
                held: ctx.held,
            };
            reads_who_founded(&mut ports, organization_id, ctx.now_iso)?
        }
    };
    if !is_known {
        return Ok(not_ready());
    }
    let members_head = read_members_head(ctx.storage, ctx.client, organization_id, ctx.now_iso)?;
    let signer = signer.borrow(RecipientCheckpoints::load(ctx.storage)?);
    let request = sign_organization_leave_request(
        ctx.rng,
        &signer,
        organization_id,
        ctx.now_iso,
        &members_head,
    )?;
    let membership = file_organization_leave_request(ctx.client, &request)?;
    let answer = json_obj! {
        "outcome": "filed",
        "membership": encode_membership(&membership),
        "leaveRequest": request.to_json(),
    };
    Ok((answer, slices))
}
