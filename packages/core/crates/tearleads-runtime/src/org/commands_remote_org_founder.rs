//! Who founded an organization, and so who may sign its policy. A device that has met nobody
//! there learns it from the folder with the names of the groups.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::container_roles::list_folders_with_role;
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::keying::container::derive_organization_metadata_container_system_slot;
use tearleads_engine::json_obj;
use tearleads_engine::sync::SyncError;

use crate::containers::commands_remote_containers::HostMutationPorts;
use crate::host_bridge::EngineHostCallbacks;

/// What the page hears if this device does not know the folders of the organization yet. It
/// has them listed, and asks again.
pub(crate) fn not_ready() -> (Value, Vec<&'static str>) {
    (json_obj! { "outcome": "not_ready" }, Vec::new())
}

/// Whether this device has read the policy of an organization before. It knows then who may
/// sign it.
pub(crate) fn has_read_policy<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<bool, SyncError> {
    let policy = get_current_principal_policy_bundle(storage, "organization", organization_id)?;
    Ok(policy.is_some())
}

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
pub(crate) fn reads_who_founded<H: EngineHostCallbacks>(
    ports: &mut HostMutationPorts<'_, '_, '_, '_, H>,
    organization_id: &str,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let slot = derive_organization_metadata_container_system_slot(organization_id)?;
    let mut refusal = None;
    for id in list_folders_with_role(ports.storage, organization_id, &slot)? {
        match ports.current_folder(&id, now_iso) {
            Ok(folder) if is_names_folder(folder.as_value(), organization_id, &slot) => {
                return Ok(true);
            }
            // The server only claims that it is the one.
            Ok(_) => {}
            // The run goes on once the server has answered.
            Err(err @ SyncError::Port(_)) => return Err(err),
            Err(err) => refusal = refusal.or(Some(err)),
        }
    }
    refusal.map_or(Ok(false), Err)
}
