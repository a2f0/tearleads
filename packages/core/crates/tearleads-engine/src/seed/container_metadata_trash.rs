//! Online system container (Contacts / Trash) provisioning for Continuity v9 seeding.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{get_container, list_child_containers};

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
use super::refusals_remote_helpers::projection_leaf_container_id;
use super::runner_online::SeedContinuityOnlineInput;

pub(super) struct SystemContainerEnsureSpec<'a> {
    pub(super) label: &'a str,
    pub(super) existing_id: Option<String>,
    pub(super) deterministic_id: &'a str,
    pub(super) system_slot: &'a str,
    pub(super) display: ContainerDisplayTarget<'a>,
    pub(super) moved_error_detail: &'a str,
}

pub(super) fn ensure_system_container_online<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    spec: &SystemContainerEnsureSpec<'_>,
    input: &mut SeedContinuityOnlineInput<'_>,
) -> Result<String, SeedError> {
    if let Some(ref existing_id) = spec.existing_id {
        if get_container(lane.storage, existing_id)?
            .is_some_and(|c| c.metadata_document_id.is_none())
        {
            return Err(SeedError::InvalidSpec(format!(
                "local seeded {} container {existing_id} has no metadata_document_id; offline demo seeding and online API seeding must use separate databases",
                spec.label
            )));
        }
        let proj = current_container_projection(
            lane.storage,
            lane.client,
            lane.held_citations,
            &mut input.container_projections,
            existing_id,
            &input.mutation_ctx,
        )?;
        ensure_container_metadata_committed(
            lane,
            existing_id,
            proj.as_value(),
            spec.display,
            &input.mutation_ctx,
            &mut input.known_keks,
        )?;
        return Ok(existing_id.clone());
    }
    if let Some(latest_root) = input.container_projections.get(input.root_id) {
        input.root_projection = latest_root.clone();
    }
    let outcome = create_or_fetch_named_container(
        lane,
        &mut input.root_projection,
        &NamedContainerTarget {
            container_id: spec.deterministic_id,
            system_slot: Some(spec.system_slot),
            display: spec.display,
        },
        &input.mutation_ctx,
        &mut input.known_keks,
    )?;
    let _ = input
        .container_projections
        .insert(input.root_id.to_owned(), input.root_projection.clone());
    let proj = match outcome {
        NamedContainerOutcome::Created(p) | NamedContainerOutcome::ExistingInPlace(p) => p,
        NamedContainerOutcome::MovedElsewhere(_) => {
            return Err(SeedError::InvalidSpec(format!(
                "existing {} container {} {}",
                spec.label, spec.deterministic_id, spec.moved_error_detail
            )));
        }
    };
    let resolved_id = projection_leaf_container_id(&proj)
        .unwrap_or(spec.deterministic_id)
        .to_owned();
    let _ = input
        .container_projections
        .insert(resolved_id.clone(), proj);
    Ok(resolved_id)
}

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
    let existing_id = list_child_containers(storage, input.root_id)?
        .into_iter()
        .find(|c| c.system_slot.as_deref() == Some(trash_slot.as_str()))
        .map(|c| c.id);
    let trash_id = crate::auth::derive_system_container_id(input.root_id, &trash_slot);
    let mut lane = SyncLanePorts::new(storage, sync_client, crypto, rng, held_citations);
    ensure_system_container_online(
        &mut lane,
        &SystemContainerEnsureSpec {
            label: TRASH_CONTAINER_NAME,
            existing_id,
            deterministic_id: &trash_id,
            system_slot: &trash_slot,
            display: ContainerDisplayTarget {
                display_name: TRASH_CONTAINER_NAME,
                icon: Some(TRASH_CONTAINER_ICON),
            },
            moved_error_detail: "disagrees with expected root parent or system slot",
        },
        input,
    )
}
