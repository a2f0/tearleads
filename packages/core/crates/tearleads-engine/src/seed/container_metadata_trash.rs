//! Online Trash system container provisioning for Continuity v9 seeding.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::list_child_containers;

use crate::sync::coordinator::SyncLanePorts;
use crate::sync::http::SyncHttpClient;
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::container_metadata::{
    ContainerDisplayTarget, NamedContainerOutcome, NamedContainerTarget,
    create_or_fetch_named_container, ensure_container_metadata_committed,
};
use super::deterministic::{
    TRASH_CONTAINER_ICON, TRASH_CONTAINER_NAME, derive_organization_trash_system_slot,
};
use super::held_containers::current_container_projection;
use super::runner_online::SeedContinuityOnlineInput;

pub(super) fn ensure_trash_container_online<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    input: &mut SeedContinuityOnlineInput<'_>,
) -> Result<String, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let trash_slot = derive_organization_trash_system_slot(input.organization_id);
    let children = list_child_containers(storage, input.root_id)?;
    let display = ContainerDisplayTarget {
        display_name: TRASH_CONTAINER_NAME,
        icon: Some(TRASH_CONTAINER_ICON),
    };
    let mut lane = SyncLanePorts::new(storage, sync_client, crypto, rng, held_citations);
    if let Some(existing) = children
        .iter()
        .find(|c| c.system_slot.as_deref() == Some(trash_slot.as_str()))
    {
        if existing.metadata_document_id.is_none() {
            return Err(SeedError::InvalidSpec(format!(
                "local seeded Trash container {} has no metadata_document_id; offline demo seeding and online API seeding must use separate databases",
                existing.id
            )));
        }
        let proj = current_container_projection(
            lane.storage,
            lane.client,
            lane.held_citations,
            &mut input.container_projections,
            &existing.id,
            &input.mutation_ctx,
        )?;
        ensure_container_metadata_committed(
            &mut lane,
            &existing.id,
            proj.as_value(),
            display,
            &input.mutation_ctx,
            &mut input.known_keks,
        )?;
        return Ok(existing.id.clone());
    }
    let trash_id = crate::auth::derive_system_container_id(input.root_id, &trash_slot);
    let proj = match create_or_fetch_named_container(
        &mut lane,
        input.root_projection.clone(),
        &NamedContainerTarget {
            container_id: &trash_id,
            system_slot: Some(&trash_slot),
            display,
        },
        &input.mutation_ctx,
        &mut input.known_keks,
    )? {
        NamedContainerOutcome::Created(p) | NamedContainerOutcome::ExistingInPlace(p) => p,
        NamedContainerOutcome::MovedElsewhere(_) => {
            return Err(SeedError::InvalidSpec(format!(
                "existing Trash container {trash_id} disagrees with expected root parent or system slot"
            )));
        }
    };
    input.container_projections.insert(trash_id.clone(), proj);
    Ok(trash_id)
}
