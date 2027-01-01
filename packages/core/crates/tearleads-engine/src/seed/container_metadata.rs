//! Online container metadata document display-name and icon commitment
//! (`POST /documents/{metadataDocumentId}/sync`), paired with idempotent
//! retry and `409` remote-metadata recovery in `container_metadata_retry`.

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::list_child_containers;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::pqc::ML_KEM1024_SECRET_KEY_BYTES;
use zeroize::Zeroizing;

use crate::crdt::{
    EngineCrdtError, create_document, encode_base64, export_all_updates, get_import_blob_metadata,
};
use crate::sync::SyncError;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::document_push::{
    DocumentPushOutcome, DocumentPushRequest, push_queued_document_updates, random_uuid_v4,
};
use crate::sync::document_sync_wire::DocumentPullFrontier;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    ContainerMutationAuthor, ContainerMutationContext, CreatedContainerResult, create_container,
};
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
pub(super) use super::container_metadata_retry::ensure_container_metadata_committed;
use super::container_metadata_retry::upsert_committed_container_display;
pub(super) use super::container_metadata_trash::ensure_trash_container_online;
use super::container_metadata_trash::{SystemContainerEnsureSpec, ensure_system_container_online};
use super::deterministic::{
    CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, derive_contacts_system_slot_v1,
    derive_contacts_system_slot_v2, seed_system_container_id, unique_folder_name,
};
use super::refusals_remote_helpers::projection_leaf_container_id;
use super::resilience::{
    MAX_SEED_CREATE_STALE_RETRIES, Seed409Class, classify_seed_create_409,
    recover_named_container_conflict, refresh_container_projection_after_stale,
    warm_projection_signers, with_warmed_signers,
};
use super::runner_online::SeedContinuityOnlineInput;

/// Outcome of [`create_or_fetch_named_container`].
pub(super) enum NamedContainerOutcome {
    /// Newly created and display metadata committed.
    Created(Value),
    /// Recovered via `409` in the expected parent (and `system_slot`).
    ExistingInPlace(Value),
    /// Recovered via `409`, but moved to a different parent (or mismatched `system_slot`).
    MovedElsewhere(Value),
}

/// Target display name and optional icon for a seeded container's metadata document.
#[derive(Debug, Clone, Copy)]
pub struct ContainerDisplayTarget<'a> {
    /// The name to show.
    pub display_name: &'a str,
    /// The icon's slug.
    pub icon: Option<&'a str>,
}

/// Target identity and display metadata for creating or recovering a named container.
pub(super) struct NamedContainerTarget<'a> {
    pub(super) container_id: &'a str,
    pub(super) system_slot: Option<&'a str>,
    pub(super) display: ContainerDisplayTarget<'a>,
}

/// Local `app_kind` used for container metadata Loro documents.
pub(super) const CONTAINER_METADATA_APP_KIND: &str = "container-metadata";

/// Computes a sibling-disambiguated display name under `parent_id` using
/// existing local child container names (`unique_folder_name`).
pub(super) fn unique_child_folder_name<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent_id: &str,
    desired_name: &str,
) -> Result<String, SeedError> {
    let siblings = list_child_containers(storage, parent_id)?;
    let sibling_names = tearleads_core::canonical::StringSet::from_iter(
        siblings.iter().filter_map(|c| c.display_name.clone()),
    );
    Ok(unique_folder_name(desired_name, &sibling_names))
}

pub(super) fn queue_container_metadata_fields<S, R>(
    storage: &mut S,
    rng: &mut R,
    container_id: &str,
    display_name: Option<&str>,
    icon: Option<&str>,
    now_iso: &str,
) -> Result<String, SeedError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|err| SeedError::Sync(err.into()))?;
    let doc = create_document(&peer_seed)?;
    let map = doc.get_map("container");
    if let Some(name) = display_name {
        map.insert("name", name).map_err(EngineCrdtError::from)?;
    }
    if let Some(icon_slug) = icon {
        map.insert("icon", icon_slug)
            .map_err(EngineCrdtError::from)?;
    }
    doc.commit();

    let update_bytes = export_all_updates(&doc)?;
    let meta = get_import_blob_metadata(&update_bytes)?;
    let update_id = random_uuid_v4(rng)?;
    let end_vv = meta.partial_end_version_vector.clone();
    let history_row = DocumentHistoryUpdate {
        id: format!("local:{update_id}"),
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: container_id.to_owned(),
        update_data: encode_base64(&update_bytes),
        created_at: now_iso.to_owned(),
        state: HistoryUpdateState::QueuedLocal {
            update_id,
            partial: Some(PartialVersionRange {
                start_version_vector: meta.partial_start_version_vector,
                end_version_vector: meta.partial_end_version_vector,
            }),
            rekey_count: 0,
        },
    };
    append_history_updates(storage, &[history_row])?;
    Ok(end_vv)
}

/// Encrypts, signs, and pushes the initial container metadata Loro update
/// (`container["name"]` and optional `container["icon"]`) of a folder that `author`
/// just created to `POST /documents/{metadataDocumentId}/sync`.
///
/// # Errors
/// Returns [`SeedError`] if the update cannot be stored, sealed or sent.
pub fn push_created_container_display<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    created: &CreatedContainerResult,
    display: ContainerDisplayTarget<'_>,
    author: &ContainerMutationAuthor,
    now_iso: &str,
) -> Result<DocumentPushOutcome, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let container_id = &created.ack.container.container_id;
    let end_vv = queue_container_metadata_fields(
        lane.storage,
        lane.rng,
        container_id,
        Some(display.display_name),
        display.icon,
        now_iso,
    )?;
    let (path_refs, dep_hashes) = extract_container_path_refs(&created.writer_projection)?;
    let frontier = DocumentPullFrontier {
        document_id: created.ack.metadata_document.id.clone(),
        content_key_epoch: created.ack.metadata_document.content_key_epoch,
        expected_link_set_manifest_hash: created.ack.metadata_document.manifest_hash.clone(),
        expected_target_hash: created.ack.metadata_document.target_hash.clone(),
        local_version_vector: Some(end_vv),
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let auth_path_refs = Value::Array(vec![Value::Array(path_refs)]);
    Ok(push_queued_document_updates(
        lane.storage,
        lane.client,
        lane.crypto,
        lane.rng,
        &DocumentPushRequest {
            app_kind: CONTAINER_METADATA_APP_KIND,
            local_id: container_id,
            organization_id: &author.organization_id,
            frontier: &frontier,
            current_dek: created.metadata_document_dek.clone(),
            authorizing_container_path_refs: &auth_path_refs,
            dependency_manifest_hashes: &dep_hashes,
            writer_user_id: &author.signer_user_id,
            writer_device_id: &author.signer_device_id,
            writer_public_key: &author.signer_public_key,
            writer_secret_key: author.signer_secret_key.clone(),
            content_key_bundle: None,
            peer_signer_keys: None,
            rekey_only_pass_count: 0,
            now_iso,
        },
    )?)
}

/// Sends a new folder's display name and icon with [`push_created_container_display`],
/// then updates the local SQLite `containers` row with them.
pub(super) fn push_container_metadata_display_name<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    created: &CreatedContainerResult,
    display: ContainerDisplayTarget<'_>,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let container_id = &created.ack.container.container_id;
    match push_created_container_display(
        lane,
        created,
        display,
        mutation_ctx.author,
        mutation_ctx.now_iso,
    ) {
        Ok(DocumentPushOutcome::Synced { settled_count, .. }) if settled_count >= 1 => {
            return upsert_committed_container_display(
                lane.storage,
                container_id,
                &created.writer_projection,
                display,
                mutation_ctx,
            );
        }
        Ok(
            DocumentPushOutcome::StateStale { .. }
            | DocumentPushOutcome::Conflict(_)
            | DocumentPushOutcome::RekeyedForRetry { .. }
            | DocumentPushOutcome::ContentKeyEpochAhead,
        ) => {}
        Err(SeedError::Sync(SyncError::HttpStatus(http))) if http.status == 409 => {}
        Ok(other) => {
            return Err(SeedError::Sync(SyncError::Protocol(format!(
                "failed to commit container metadata display name for {container_id}: {}",
                other.kind_name()
            ))));
        }
        Err(err) => return Err(err),
    }
    ensure_container_metadata_committed(
        lane,
        container_id,
        &created.writer_projection,
        display,
        mutation_ctx,
        known_keks,
    )
}

/// Creates an online container via `sync::mutations::create_container` and
/// immediately commits its display name (and optional icon) to its metadata
/// document via [`push_container_metadata_display_name`]. Retries bounded `409`
/// stale-parent conflicts, adopts concurrently claimed `systemSlotTaken`
/// containers via parent-lane crawl, and falls back to verified recovery on
/// already-exists `409`.
pub(super) fn create_or_fetch_named_container<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    parent_projection: &mut Value,
    target: &NamedContainerTarget<'_>,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<NamedContainerOutcome, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let expected_parent_id = projection_leaf_container_id(parent_projection).map(str::to_owned);
    let spec = crate::sync::mutations::CreateContainerSpec {
        container_id: Some(target.container_id),
        metadata_document_id: None,
        system_slot: target.system_slot,
        initial_group_grants: &[],
    };
    let mut warmed = None;
    for attempt in 0..=MAX_SEED_CREATE_STALE_RETRIES {
        warm_projection_signers(
            lane.storage,
            lane.client,
            parent_projection,
            mutation_ctx,
            &mut warmed,
        )?;
        let eff_ctx = with_warmed_signers(mutation_ctx, warmed.as_ref());
        match create_container(lane, parent_projection.clone(), &spec, &eff_ctx, known_keks) {
            Ok(created) => {
                push_container_metadata_display_name(
                    lane,
                    &created,
                    target.display,
                    &eff_ctx,
                    known_keks,
                )?;
                return Ok(NamedContainerOutcome::Created(created.writer_projection));
            }
            Err(SyncError::HttpStatus(http)) if http.status == 409 => {
                match classify_seed_create_409(&http, target.system_slot.is_some()) {
                    Seed409Class::StaleState {
                        ancestor_rekeys_required,
                    } if attempt < MAX_SEED_CREATE_STALE_RETRIES => {
                        let Some(ref pid) = expected_parent_id else {
                            return Err(SeedError::Sync(SyncError::HttpStatus(http)));
                        };
                        *parent_projection = refresh_container_projection_after_stale(
                            lane,
                            pid,
                            ancestor_rekeys_required,
                            mutation_ctx,
                            known_keks,
                            &mut warmed,
                        )?;
                    }
                    Seed409Class::StaleState { .. } | Seed409Class::Propagate => {
                        return Err(SeedError::Sync(SyncError::HttpStatus(http)));
                    }
                    Seed409Class::SystemSlotTaken => {
                        return recover_named_container_conflict(
                            lane,
                            expected_parent_id.as_deref(),
                            target,
                            true,
                            &eff_ctx,
                            known_keks,
                        );
                    }
                    Seed409Class::AlreadyExists => {
                        return recover_named_container_conflict(
                            lane,
                            expected_parent_id.as_deref(),
                            target,
                            false,
                            &eff_ctx,
                            known_keks,
                        );
                    }
                }
            }
            Err(err) => return Err(SeedError::Sync(err)),
        }
    }
    unreachable!("loop always returns on the final attempt")
}

/// Validates that online Continuity seeding supplies the enrolled epoch-1
/// ML-KEM-1024 user encryption secret key for deriving the v2 Contacts slot.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] when the key byte length is wrong.
pub fn validate_online_epoch1_contacts_key(
    epoch1_user_encryption_secret_key: &[u8],
) -> Result<(), SeedError> {
    if epoch1_user_encryption_secret_key.len() != ML_KEM1024_SECRET_KEY_BYTES {
        return Err(SeedError::InvalidSpec(format!(
            "online seeding requires the {ML_KEM1024_SECRET_KEY_BYTES}-byte enrolled epoch-1 ML-KEM-1024 user encryption secret key for Contacts (got {} bytes)",
            epoch1_user_encryption_secret_key.len()
        )));
    }
    Ok(())
}

pub(super) fn ensure_contacts_container_online<S, H, K, C, R>(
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
    validate_online_epoch1_contacts_key(input.epoch1_user_encryption_secret_key)?;
    let v1_slot = derive_contacts_system_slot_v1(input.signing_private_key)?;
    let active_slot = derive_contacts_system_slot_v2(input.epoch1_user_encryption_secret_key)?;
    let children = list_child_containers(storage, input.root_id)?;
    if let Some(local_only) = children.iter().find(|c| {
        c.metadata_document_id.is_none()
            && matches!(
                c.system_slot.as_deref(),
                Some(slot) if slot == active_slot.as_str() || slot == v1_slot.as_str()
            )
    }) {
        return Err(SeedError::InvalidSpec(format!(
            "local seeded Contacts container {} has no metadata_document_id; offline demo seeding and online API seeding must use separate databases",
            local_only.id
        )));
    }
    let existing_id = children
        .into_iter()
        .find(|c| c.system_slot.as_deref() == Some(active_slot.as_str()))
        .map(|c| c.id);
    let contacts_id =
        seed_system_container_id(input.signing_private_key, input.root_id, "contacts")?;
    let mut lane = SyncLanePorts::new(storage, sync_client, crypto, rng, held_citations);
    ensure_system_container_online(
        &mut lane,
        &SystemContainerEnsureSpec {
            label: CONTACTS_CONTAINER_NAME,
            existing_id,
            deterministic_id: &contacts_id,
            system_slot: &active_slot,
            display: ContainerDisplayTarget {
                display_name: CONTACTS_CONTAINER_NAME,
                icon: Some(CONTACTS_CONTAINER_ICON),
            },
            moved_error_detail: "disagrees with expected root parent or v2 system slot",
        },
        input,
    )
}

/// Reads `[{ containerId, manifestHash }]` and the sorted unique `manifestHash`es
/// from the path of a verified container writer projection.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if the path is empty or lacks an id or a hash.
pub(super) fn extract_container_path_refs(
    writer_projection: &Value,
) -> Result<(Vec<Value>, Vec<String>), SeedError> {
    let path = writer_projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .ok_or_else(|| {
            SeedError::InvalidSpec("container writer projection missing non-empty path".to_owned())
        })?;
    let mut path_refs = Vec::with_capacity(path.len());
    let mut dep_hashes = Vec::with_capacity(path.len());
    for entry in path {
        let mh = entry
            .get("manifestHash")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SeedError::InvalidSpec("container path bundle missing manifestHash".to_owned())
            })?
            .to_owned();
        let cid = entry
            .get("state")
            .and_then(|s| s.get("containerId"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SeedError::InvalidSpec("container path bundle missing state.containerId".to_owned())
            })?
            .to_owned();
        path_refs.push(json!({ "containerId": cid, "manifestHash": mh }));
        dep_hashes.push(mh);
    }
    tearleads_core::canonical::sort_stable(&mut dep_hashes);
    dep_hashes.dedup();
    Ok((path_refs, dep_hashes))
}
