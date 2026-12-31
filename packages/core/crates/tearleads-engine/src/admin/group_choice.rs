//! Whether a group is the one that the user chose by its name.
//!
//! The server makes the list that the user chose from. So only what is signed counts here:
//! the organization's policy says which groups are Admins and Members, and the policy of any
//! other group holds its name.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use super::group_change_reads::GroupNow;
use super::group_metadata::{GroupNameFailure, open_group_name, trimmed_group_name};
use super::group_names::ContainerKeys;
use super::policy_history_directory::GroupRole;
pub use super::policy_mutations::parse::UnverifiedContainerProjectionWire;
use crate::sync::mutations::query_single_container_projection;
use crate::sync::{MutationPorts, SyncError};

/// Whether `group` has the name `chosen`, which the user saw. `open_container` opens the keys
/// of the container that a projection ends at. Nothing has verified that projection, and
/// nothing has to: its key opens the signed name, or it does not.
///
/// # Errors
/// Returns [`SyncError`] if the name cannot be read.
pub fn is_chosen_group<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    group: &GroupNow,
    chosen: &str,
    open_container: impl FnOnce(
        &mut S,
        UnverifiedContainerProjectionWire<'_>,
    ) -> Result<ContainerKeys, SyncError>,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let chosen = trimmed_group_name(chosen);
    match group.role {
        GroupRole::Admins => return Ok(chosen == "Admins"),
        GroupRole::Members => return Ok(chosen == "Members"),
        GroupRole::Custom => {}
    }
    if ["Admins", "Members"]
        .iter()
        .any(|name| chosen.eq_ignore_ascii_case(name))
    {
        // Somebody gave the group this name. The user meant the built-in one.
        return Ok(false);
    }
    let organization_id = &group.organization.organization_id;
    let opened = open_group_name(
        ports.crypto,
        &group.summary,
        organization_id,
        GroupRole::Custom,
        |container_id| {
            let found = query_single_container_projection(
                ports.storage,
                ports.client,
                ports.held,
                container_id,
            )?;
            open_container(
                ports.storage,
                UnverifiedContainerProjectionWire::from_wire(&found),
            )
        },
    );
    match opened {
        Ok(name) => Ok(trimmed_group_name(&name) == chosen),
        Err(GroupNameFailure::Missing(err) | GroupNameFailure::Unreadable(err)) => Err(err),
    }
}
