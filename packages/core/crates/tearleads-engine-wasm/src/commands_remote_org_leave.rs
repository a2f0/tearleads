//! A member asks to leave an organization, or takes that back.

use serde_json::Value;
use tearleads_client::repos::container_roles::list_folders_with_role;
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::keying::container::derive_organization_metadata_container_system_slot;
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
use crate::commands_remote_containers::HostMutationPorts;
use crate::commands_remote_org_parse::LeaveOrgPayload;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync_effects::StepHttpPort;

/// Whether the signed state in `folder` makes it the root of `organization_id` that keeps the
/// names of its groups.
fn is_names_folder(folder: &Value, organization_id: &str, slot: &str) -> bool {
    let signed = |field| folder.pointer(field).and_then(Value::as_str);
    let is_root = folder.pointer("/path/1").is_none();
    is_root
        && signed("/path/0/state/organizationId") == Some(organization_id)
        && signed("/path/0/state/systemSlot") == Some(slot)
}

/// Reads the folder with the names of the groups, whose signature shows who founded the
/// organization, and so who may sign its policy. Returns `false` if this device knows of no
/// such folder yet, as before the first listing of a new device.
fn reads_who_founded<H: EngineHostCallbacks>(
    ports: &mut HostMutationPorts<'_, '_, '_, '_, H>,
    organization_id: &str,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let slot = derive_organization_metadata_container_system_slot(organization_id)?;
    let mut refusal = None;
    for id in list_folders_with_role(ports.storage, organization_id, &slot)? {
        match ports.current_folder(&id, now_iso) {
            Ok(folder) if is_names_folder(&folder, organization_id, &slot) => return Ok(true),
            // The server only claims that it is the one.
            Ok(_) => {}
            // The run goes on once the server has answered.
            Err(err @ SyncError::Port(_)) => return Err(err),
            Err(err) => refusal = refusal.or(Some(err)),
        }
    }
    refusal.map_or(Ok(false), Err)
}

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
    let policy = get_current_principal_policy_bundle(storage, "organization", organization_id)?;
    // Who has read the policy before knows who may sign it.
    let is_known = match executor {
        _ if policy.is_some() => true,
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
        return Ok((json_obj! { "outcome": "not_ready" }, Vec::new()));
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
