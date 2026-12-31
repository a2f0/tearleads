//! Online container metadata document display-name and icon commitment
//! (`POST /documents/{metadataDocumentId}/sync`), paired with idempotent
//! retry and `409` remote-metadata recovery in `container_metadata_retry`.

use loro::{LoroDoc, LoroValue, ValueOrContainer};
use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{get_container, list_child_containers};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_core::pqc::ML_KEM1024_SECRET_KEY_BYTES;
use zeroize::Zeroizing;

use crate::crdt::{
    EngineCrdtError, create_document, encode_base64, export_all_updates, get_import_blob_metadata,
};
use crate::sync::SyncError;
use crate::sync::document_push::{
    DocumentPushOutcome, DocumentPushRequest, push_queued_document_updates, random_uuid_v4,
};
use crate::sync::document_sync_wire::DocumentPullFrontier;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    ContainerMutationAuthor, ContainerMutationContext, CreatedContainerResult,
    GroupPrincipalPolicyRef, create_container, fetch_single_container_projection,
};
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
pub(super) use super::container_metadata_retry::ensure_container_metadata_committed;
use super::container_metadata_retry::upsert_committed_container_display;
pub(super) use super::container_metadata_trash::ensure_trash_container_online;
use super::deterministic::{
    CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, derive_contacts_system_slot_v1,
    derive_contacts_system_slot_v2, seed_system_container_id, unique_folder_name,
};
use super::held_containers::current_container_projection;
use super::refusals_remote_helpers::projection_leaf_parent_id;
use super::runner::find_existing_contacts_container;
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
/// (`container["name"]` and optional `container["icon"]`) to
/// `POST /documents/{metadataDocumentId}/sync`, then updates the local SQLite
/// `containers` row with the committed `display_name` and `icon`.
#[allow(clippy::too_many_arguments)]
pub(super) fn push_container_metadata_display_name<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    author: &ContainerMutationAuthor,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    created: &CreatedContainerResult,
    display_name: &str,
    icon: Option<&str>,
    now_iso: &str,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let container_id = &created.ack.container.container_id;
    let end_vv = queue_container_metadata_fields(
        storage,
        rng,
        container_id,
        Some(display_name),
        icon,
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
    let outcome = push_queued_document_updates(
        storage,
        sync_client,
        crypto,
        rng,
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
    )?;
    match outcome {
        DocumentPushOutcome::Synced { settled_count, .. } if settled_count >= 1 => {
            upsert_committed_container_display(
                storage,
                container_id,
                &created.writer_projection,
                display_name,
                icon,
                &author.signer_user_id,
                group_policies,
                now_iso,
            )
        }
        other => Err(SeedError::Sync(SyncError::Protocol(format!(
            "failed to commit container metadata display name for {container_id}: {}",
            other.kind_name()
        )))),
    }
}

/// Creates an online container via `sync::mutations::create_container` and
/// immediately commits its display name (and optional icon) to its metadata
/// document via [`push_container_metadata_display_name`]. Falls back to a
/// cryptographically verified projection fetch and metadata recovery on HTTP `409`.
///
/// Returns `(writer_projection, newly_created)`.
#[allow(clippy::too_many_arguments)]
pub(super) fn create_or_fetch_named_container<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    parent_projection: Value,
    container_id: &str,
    system_slot: Option<&str>,
    display_name: &str,
    icon: Option<&str>,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<NamedContainerOutcome, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let expected_parent_id = parent_projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .and_then(|leaf| leaf.get("state"))
        .and_then(|s| s.get("containerId"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let spec = crate::sync::mutations::CreateContainerSpec {
        container_id: Some(container_id),
        metadata_document_id: None,
        system_slot,
        initial_group_grants: &[],
    };
    let mut lane = crate::sync::mutations::SyncLanePorts::new(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
    );
    match create_container(
        &mut lane,
        parent_projection,
        &spec,
        mutation_ctx,
        known_keks,
    ) {
        Ok(created) => {
            push_container_metadata_display_name(
                storage,
                sync_client,
                crypto,
                rng,
                mutation_ctx.author,
                mutation_ctx.group_policies,
                &created,
                display_name,
                icon,
                mutation_ctx.now_iso,
            )?;
            Ok(NamedContainerOutcome::Created(created.writer_projection))
        }
        Err(SyncError::HttpStatus(http)) if http.status == 409 => {
            let proj = fetch_single_container_projection(
                storage,
                sync_client,
                held_citations,
                container_id,
                mutation_ctx,
            )?;
            let parent_matches = projection_leaf_parent_id(&proj) == expected_parent_id.as_deref();
            let actual_slot = proj
                .get("path")
                .and_then(Value::as_array)
                .and_then(|arr| arr.last())
                .and_then(|leaf| leaf.get("state"))
                .and_then(|s| s.get("systemSlot"))
                .and_then(Value::as_str);
            let slot_matches = actual_slot == system_slot;
            if !parent_matches || !slot_matches {
                return Ok(NamedContainerOutcome::MovedElsewhere(proj));
            }
            ensure_container_metadata_committed(
                storage,
                sync_client,
                crypto,
                rng,
                held_citations,
                container_id,
                &proj,
                display_name,
                icon,
                mutation_ctx,
                known_keks,
            )?;
            Ok(NamedContainerOutcome::ExistingInPlace(proj))
        }
        Err(err) => Err(SeedError::Sync(err)),
    }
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
    let existing =
        find_existing_contacts_container(storage, input.root_id, &v1_slot, Some(&active_slot))?;
    if let Some(existing_id) = existing {
        if get_container(storage, &existing_id)?.is_some_and(|c| c.metadata_document_id.is_none()) {
            return Err(SeedError::InvalidSpec(format!(
                "local seeded Contacts container {existing_id} has no metadata_document_id; offline demo seeding and online API seeding must use separate databases"
            )));
        }
        let proj = current_container_projection(
            storage,
            sync_client,
            held_citations,
            &mut input.container_projections,
            &existing_id,
            &input.mutation_ctx,
        )?;
        ensure_container_metadata_committed(
            storage,
            sync_client,
            crypto,
            rng,
            held_citations,
            &existing_id,
            proj.as_value(),
            CONTACTS_CONTAINER_NAME,
            Some(CONTACTS_CONTAINER_ICON),
            &input.mutation_ctx,
            &mut input.known_keks,
        )?;
        return Ok(existing_id);
    }
    let contacts_id =
        seed_system_container_id(input.signing_private_key, input.root_id, "contacts")?;
    let proj = match create_or_fetch_named_container(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        input.root_projection.clone(),
        &contacts_id,
        Some(&active_slot),
        CONTACTS_CONTAINER_NAME,
        Some(CONTACTS_CONTAINER_ICON),
        &input.mutation_ctx,
        &mut input.known_keks,
    )? {
        NamedContainerOutcome::Created(p) | NamedContainerOutcome::ExistingInPlace(p) => p,
        NamedContainerOutcome::MovedElsewhere(_) => {
            return Err(SeedError::InvalidSpec(format!(
                "existing Contacts container {contacts_id} disagrees with expected root parent or v2 system slot (accounts seeded before the epoch-1 v2 Contacts slot fix need a reset)"
            )));
        }
    };
    input
        .container_projections
        .insert(contacts_id.clone(), proj);
    Ok(contacts_id)
}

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

pub(super) fn read_display_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<(Option<String>, Option<String>), SeedError> {
    let recon = crate::sync::tail_settlement::reconstruct_document_from_storage(
        storage,
        CONTAINER_METADATA_APP_KIND,
        container_id,
        1,
    )?;
    Ok(read_container_map_display(&recon.doc))
}

pub(super) fn read_container_map_display(doc: &LoroDoc) -> (Option<String>, Option<String>) {
    let map = doc.get_map("container");
    let read_str = |key: &str| match map.get(key) {
        Some(ValueOrContainer::Value(LoroValue::String(s))) if !s.trim().is_empty() => {
            Some((*s).clone())
        }
        _ => None,
    };
    (read_str("name"), read_str("icon"))
}
