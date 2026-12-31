//! A member asks to leave an organization, or takes that back.

use serde_json::Value;
use tearleads_engine::admin::group_change_reads::read_members_head;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_grants::{
    file_organization_leave_request, sign_organization_leave_request,
    withdraw_organization_leave_request,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::json_obj;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::{MutationPorts, SyncError};

use super::encode_membership;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::org::commands_remote_org::founder::{has_read_policy, not_ready, reads_who_founded};
use crate::org::commands_remote_org_local::LeaveOrgPayload;
use crate::sync::sync_effects::StepHttpPort;

/// Files or withdraws the request to leave. The engine reads which state of Members the
/// request is about. The outcome is `not_ready`, and nothing was sent, if this device does
/// not know the organization yet.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(super) fn exec_leave_org<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    organization_id: &str,
    payload: &LeaveOrgPayload,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let slices = vec!["org-manager", "system-monitor"];
    let signer = match payload {
        LeaveOrgPayload::Withdraw => {
            let membership = withdraw_organization_leave_request(client, organization_id)?;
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
    let has_read = has_read_policy(storage, organization_id)?;
    let is_known = match executor {
        _ if has_read => true,
        None => false,
        Some(exec) => {
            let mut ports = MutationPorts {
                exec,
                storage,
                client: client.as_sync_client_mut(),
                crypto: &PureRustBulkCrypto,
                rng,
                held,
            };
            reads_who_founded(&mut ports, organization_id, now_iso)?
        }
    };
    if !is_known {
        return Ok(not_ready());
    }
    let members_head = read_members_head(storage, client, organization_id, now_iso)?;
    let signer = signer.borrow(RecipientCheckpoints::load(storage)?);
    let request =
        sign_organization_leave_request(rng, &signer, organization_id, now_iso, &members_head)?;
    let membership = file_organization_leave_request(client, &request)?;
    let answer = json_obj! {
        "outcome": "filed",
        "membership": encode_membership(&membership),
        "leaveRequest": request.to_json(),
    };
    Ok((answer, slices))
}
