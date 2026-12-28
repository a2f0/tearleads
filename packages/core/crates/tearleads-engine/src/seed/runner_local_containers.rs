//! Local Continuity system-container ensure (Contacts & Trash) and
//! offline-only workspace guard helpers.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{
    ContainerRecord, get_container, list_all_containers, list_child_containers, upsert_container,
};

use crate::auth::derive_system_container_id;
use crate::editing::{CreateChildContainerInput, create_child_container};

use super::SeedError;
use super::deterministic::{
    CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, TRASH_CONTAINER_ICON, TRASH_CONTAINER_NAME,
    derive_contacts_system_slot_v1, derive_contacts_system_slot_v2,
    derive_organization_trash_system_slot, seed_system_container_id,
};
use super::document_local_helpers::ensure_local_container_create_intent;
use super::runner::{
    LocalSeedSyncMode, SeedContinuityLocalInput, find_existing_contacts_container,
};
use super::runner_local_v9::{SeedDeterministicRng, effective_runtime_seed};

struct OfflineSystemContainerSpec<'a> {
    container_id: &'a str,
    organization_id: &'a str,
    root_id: &'a str,
    system_slot: String,
    display_name: &'a str,
    icon: &'a str,
    timestamp_iso: &'a str,
}

fn upsert_offline_system_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    spec: OfflineSystemContainerSpec<'_>,
) -> Result<(), SeedError> {
    upsert_container(
        storage,
        &ContainerRecord {
            id: spec.container_id.to_owned(),
            organization_id: spec.organization_id.to_owned(),
            parent_id: Some(spec.root_id.to_owned()),
            system_slot: Some(spec.system_slot),
            metadata_document_id: None,
            effective_access_level: "admin".to_owned(),
            display_name: Some(spec.display_name.to_owned()),
            icon: Some(spec.icon.to_owned()),
            root_lane_member: false,
            local_created_at: spec.timestamp_iso.to_owned(),
            local_updated_at: spec.timestamp_iso.to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    Ok(())
}

/// Rejects [`LocalSeedSyncMode::OfflineOnly`] when the organization or root
/// already holds server-synced containers (`server_created_at IS NOT NULL`),
/// preventing fabricated remote IDs and unqueued folders in synced databases.
pub(super) fn reject_offline_only_on_synced_workspace<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    root_id: &str,
) -> Result<(), SeedError> {
    let has_remote_container = list_all_containers(storage)?.into_iter().any(|ctr| {
        (ctr.organization_id == organization_id || ctr.id == root_id)
            && ctr.server_created_at.is_some()
    });
    if has_remote_container {
        return Err(SeedError::InvalidSpec(
            "offline-only Continuity seeding cannot run against a synced workspace; use LocalSeedSyncMode::DeviceFirstSync"
                .to_owned(),
        ));
    }
    Ok(())
}

/// Resolves the active Contacts system slot for local/offline seeding
/// (preferring v2 when available, falling back to v1 when unauthenticated) and
/// returns `(existing_container_id, active_slot)`.
fn resolve_local_contacts_slots_and_existing<S: StoragePort + ?Sized>(
    storage: &mut S,
    root_id: &str,
    signing_private_key: &[u8],
    epoch1_user_encryption_secret_key: Option<&[u8]>,
) -> Result<(Option<String>, String), SeedError> {
    let v1_slot = derive_contacts_system_slot_v1(signing_private_key)?;
    let v2_slot = match epoch1_user_encryption_secret_key.filter(|k| !k.is_empty()) {
        Some(k) => Some(derive_contacts_system_slot_v2(k)?),
        None => None,
    };
    let existing =
        find_existing_contacts_container(storage, root_id, &v1_slot, v2_slot.as_deref())?;
    let active_slot = v2_slot.unwrap_or(v1_slot);
    Ok((existing, active_slot))
}

pub(super) fn ensure_contacts_container_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SeedContinuityLocalInput<'_>,
    timestamp_iso: &str,
) -> Result<String, SeedError> {
    let (existing, active_slot) = resolve_local_contacts_slots_and_existing(
        storage,
        input.root_id,
        input.signing_private_key,
        input.epoch1_user_encryption_secret_key,
    )?;
    if let Some(id) = existing {
        if input.sync_mode == LocalSeedSyncMode::DeviceFirstSync
            && let Some(ctr) = get_container(storage, &id)?
        {
            ensure_local_container_create_intent(
                storage,
                &ctr,
                input.root_id,
                input.signing_private_key,
                timestamp_iso,
            )?;
        }
        return Ok(id);
    }
    let container_id =
        seed_system_container_id(input.signing_private_key, input.root_id, "contacts")?;
    if let Some(mut existing_by_id) = get_container(storage, &container_id)? {
        if existing_by_id.system_slot.is_none() {
            existing_by_id.system_slot = Some(active_slot);
            timestamp_iso.clone_into(&mut existing_by_id.local_updated_at);
            upsert_container(storage, &existing_by_id)?;
        }
        if input.sync_mode == LocalSeedSyncMode::DeviceFirstSync {
            ensure_local_container_create_intent(
                storage,
                &existing_by_id,
                input.root_id,
                input.signing_private_key,
                timestamp_iso,
            )?;
        }
        return Ok(container_id);
    }
    if input.sync_mode == LocalSeedSyncMode::DeviceFirstSync {
        let rt_seed = effective_runtime_seed(
            input.runtime_peer_seed,
            input.signing_private_key,
            input.writer_user_id,
        );
        let mut rng = SeedDeterministicRng::new(
            input.signing_private_key,
            "contacts-create",
            &container_id,
            timestamp_iso,
        );
        let _ = create_child_container(
            storage,
            &mut rng,
            &CreateChildContainerInput {
                parent_id: input.root_id,
                organization_id: Some(input.organization_id),
                name: CONTACTS_CONTAINER_NAME,
                icon: Some(CONTACTS_CONTAINER_ICON),
                system_slot: Some(&active_slot),
                container_id: Some(&container_id),
                defer_remote_sync: false,
                await_parent_listing: false,
                runtime_seed: &rt_seed,
                user_id: Some(input.writer_user_id),
                now_iso: timestamp_iso,
            },
        )
        .map_err(|err| {
            SeedError::InvalidSpec(format!(
                "failed to create seeded Contacts container {container_id}: {err}"
            ))
        })?;
        return Ok(container_id);
    }
    upsert_offline_system_container(
        storage,
        OfflineSystemContainerSpec {
            container_id: &container_id,
            organization_id: input.organization_id,
            root_id: input.root_id,
            system_slot: active_slot,
            display_name: CONTACTS_CONTAINER_NAME,
            icon: CONTACTS_CONTAINER_ICON,
            timestamp_iso,
        },
    )?;
    Ok(container_id)
}

/// Ensures the local Trash child system container exists under `root_id`,
/// reusing an existing container carrying the organization's Trash slot.
#[allow(clippy::too_many_arguments)]
pub(super) fn ensure_trash_container_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    root_id: &str,
    signing_private_key: &[u8],
    writer_user_id: &str,
    runtime_peer_seed: Option<&str>,
    sync_mode: LocalSeedSyncMode,
    timestamp_iso: &str,
) -> Result<String, SeedError> {
    let trash_slot = derive_organization_trash_system_slot(organization_id);
    let children = list_child_containers(storage, root_id)?;
    if let Some(existing) = children
        .iter()
        .find(|c| c.system_slot.as_deref() == Some(trash_slot.as_str()))
    {
        if sync_mode == LocalSeedSyncMode::DeviceFirstSync {
            ensure_local_container_create_intent(
                storage,
                existing,
                root_id,
                signing_private_key,
                timestamp_iso,
            )?;
        }
        return Ok(existing.id.clone());
    }
    let container_id = derive_system_container_id(root_id, &trash_slot);
    if let Some(existing) = get_container(storage, &container_id)? {
        if sync_mode == LocalSeedSyncMode::DeviceFirstSync {
            ensure_local_container_create_intent(
                storage,
                &existing,
                root_id,
                signing_private_key,
                timestamp_iso,
            )?;
        }
        return Ok(existing.id);
    }
    if sync_mode == LocalSeedSyncMode::DeviceFirstSync {
        let rt_seed =
            effective_runtime_seed(runtime_peer_seed, signing_private_key, writer_user_id);
        let mut rng = SeedDeterministicRng::new(
            signing_private_key,
            "trash-create",
            &container_id,
            timestamp_iso,
        );
        let _ = create_child_container(
            storage,
            &mut rng,
            &CreateChildContainerInput {
                parent_id: root_id,
                organization_id: Some(organization_id),
                name: TRASH_CONTAINER_NAME,
                icon: Some(TRASH_CONTAINER_ICON),
                system_slot: Some(&trash_slot),
                container_id: Some(&container_id),
                defer_remote_sync: false,
                await_parent_listing: false,
                runtime_seed: &rt_seed,
                user_id: Some(writer_user_id),
                now_iso: timestamp_iso,
            },
        )
        .map_err(|err| {
            SeedError::InvalidSpec(format!(
                "failed to create seeded Trash container {container_id}: {err}"
            ))
        })?;
        return Ok(container_id);
    }
    upsert_offline_system_container(
        storage,
        OfflineSystemContainerSpec {
            container_id: &container_id,
            organization_id,
            root_id,
            system_slot: trash_slot,
            display_name: TRASH_CONTAINER_NAME,
            icon: TRASH_CONTAINER_ICON,
            timestamp_iso,
        },
    )?;
    Ok(container_id)
}
