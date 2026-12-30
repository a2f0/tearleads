//! Device-first container create, system-container ensure, rename, and icon
//! mutations (`createChildContainer`, `ensureSystemContainer`, `renameContainer`,
//! `setContainerIcon`) over local SQLite projections, `container-metadata` CRDT
//! documents, and `local_intents`.

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::container_roles::is_container_role_claimed;
use tearleads_client::repos::containers::{
    ContainerRecord, get_container, list_all_containers, upsert_container,
};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    append_history_updates, save_history_checkpoint_cas,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, upsert_local_intent};
use tearleads_client::repos::typed_places::keep_typed_places;
use tearleads_client::repos::{RepoError, run_in_savepoint};
use zeroize::Zeroize as _;

use crate::auth::derive_system_container_id;
use crate::crdt::{
    create_document_with_peer_id, empty_version_vector, encode_base64, encode_version_vector,
    export_all_updates,
};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::mutations::wire_types::MAX_CONTAINER_PATH_LENGTH;
use crate::sync::{
    RecordWriter, RecordWriterScope, new_record_writer, resolve_record_writer_for_signer,
};

use super::container_metadata_ops::{
    MetadataEditSpec, build_next_meta_record, persist_container_metadata_edit,
    sync_container_search_index,
};
use super::container_move::{ancestor_chain_len, build_create_intent};
use super::error::EditingError;
use super::local_copies::LocalCopy;
use super::local_projection_queries::{
    CONTAINER_METADATA_MAP_KEY, ProjectionContainerNode, container_node_from_record,
};
use super::session_types::{
    CONTAINER_METADATA_APP_KIND, can_write_effective_access_level, normalize_icon_id,
};
use super::system_container_lookup::find_existing_system_container;

/// Input for [`create_child_container`].
#[derive(Debug, Clone)]
pub struct CreateChildContainerInput<'a> {
    /// Parent container id.
    pub parent_id: &'a str,
    /// Optional expected organization id (defaults to parent's organization).
    pub organization_id: Option<&'a str>,
    /// Display name (trimmed, must be non-empty).
    pub name: &'a str,
    /// Optional icon slug (normalized via `normalize_icon_id`).
    pub icon: Option<&'a str>,
    /// Optional deterministic system slot (`sys_v1_...`).
    pub system_slot: Option<&'a str>,
    /// Optional explicit container id override.
    pub container_id: Option<&'a str>,
    /// When `true`, creates the container locally without queuing a `container.create` intent.
    pub defer_remote_sync: bool,
    /// When `true`, tags the queued `container.create` intent with `awaiting_parent_listing`.
    pub await_parent_listing: bool,
    /// Device seed behind the writer number of the `container-metadata` document.
    pub runtime_seed: &'a str,
    /// Signed-in user, if any.
    pub user_id: Option<&'a str>,
    /// ISO-8601 creation timestamp.
    pub now_iso: &'a str,
}

/// Output of [`create_child_container`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateChildContainerResult {
    /// Newly created local container projection node.
    pub container: ProjectionContainerNode,
    /// Whether a `container.create` local intent was queued.
    pub intent_enqueued: bool,
}

/// Input for [`ensure_system_container`].
#[derive(Debug, Clone)]
pub struct EnsureSystemContainerInput<'a> {
    /// Parent container id (typically the org root container).
    pub parent_id: &'a str,
    /// Owning organization id.
    pub organization_id: &'a str,
    /// System slot identifier (`sys_v1_...`).
    pub system_slot: &'a str,
    /// Folder that this device made for the role before it knew the account's.
    pub local_copy_id: Option<&'a str>,
    /// Default display name.
    pub name: &'a str,
    /// Optional icon slug.
    pub icon: Option<&'a str>,
    /// When `true`, leaves newly created system containers local-only without an intent.
    pub defer_remote_sync: bool,
    /// When `true`, promotes an existing local-only system container by enqueuing its create intent.
    pub promote_local_only: bool,
    /// When `true`, holds a newly queued create intent with `awaiting_parent_listing`.
    pub await_parent_listing: bool,
    /// Device seed behind the writer number of metadata writes.
    pub runtime_seed: &'a str,
    /// Signed-in user, if any.
    pub user_id: Option<&'a str>,
    /// ISO-8601 timestamp.
    pub now_iso: &'a str,
}

/// Outcome action performed by [`ensure_system_container`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnsureSystemContainerAction {
    /// Matched an existing container without promoting it.
    Existing,
    /// Created a new system container row locally.
    Created,
    /// Promoted an existing local-only system container by queuing its create intent.
    Promoted,
}

/// Output of [`ensure_system_container`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnsureSystemContainerResult {
    /// Existing or newly created system container projection node.
    pub container: ProjectionContainerNode,
    /// Explicit outcome state (`Existing`, `Created`, or `Promoted`).
    pub action: EnsureSystemContainerAction,
    /// `true` if a `container.create` intent was queued during this call.
    pub intent_enqueued: bool,
    /// `true` if an existing container's metadata CRDT document was modified.
    pub metadata_updated: bool,
    /// `true` if documents that waited for this role, or of the local copy, moved here.
    pub documents_moved: bool,
}

struct InitialContainerMetaRows {
    meta_doc_row: tearleads_client::repos::documents::DocumentRecord,
    checkpoint: DocumentHistoryCheckpoint,
    outbox_row: DocumentHistoryUpdate,
}

fn build_initial_container_meta_rows(
    rng: &mut dyn RngPort,
    record: &ContainerRecord,
    trimmed_name: &str,
    normalized_icon: Option<&str>,
    writer: RecordWriter,
    now_iso: &str,
) -> Result<InitialContainerMetaRows, EditingError> {
    let doc = create_document_with_peer_id(writer.peer_id)?;
    let map = doc.get_map(CONTAINER_METADATA_MAP_KEY);
    map.insert("name", trimmed_name)
        .map_err(crate::crdt::EngineCrdtError::from)?;
    if let Some(icon_slug) = normalized_icon {
        map.insert("icon", icon_slug)
            .map_err(crate::crdt::EngineCrdtError::from)?;
    }
    doc.commit();
    let mut all_updates = export_all_updates(&doc)?;
    let snapshot_b64 = encode_base64(&all_updates);
    all_updates.zeroize();
    let end_vv = encode_version_vector(&doc);
    let outbox_id = random_uuid_v4(rng)?;
    let meta_doc_row = build_next_meta_record(None, record, writer.new_row_salt, &end_vv, now_iso);
    let checkpoint = DocumentHistoryCheckpoint {
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: record.id.clone(),
        snapshot: snapshot_b64.clone(),
        end_version_vector: end_vv.clone(),
        revision: now_iso.to_owned(),
        updated_at: now_iso.to_owned(),
    };
    let outbox_row = DocumentHistoryUpdate {
        id: format!("outbox:{outbox_id}"),
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: record.id.clone(),
        update_data: snapshot_b64,
        created_at: now_iso.to_owned(),
        state: HistoryUpdateState::Outbox {
            update_id: outbox_id,
            partial: Some(PartialVersionRange {
                start_version_vector: empty_version_vector(),
                end_version_vector: end_vv,
            }),
            rekey_count: 0,
        },
    };
    Ok(InitialContainerMetaRows {
        meta_doc_row,
        checkpoint,
        outbox_row,
    })
}

fn validate_child_parent<'a>(
    by_id: &'a tearleads_core::canonical::StringMap<ContainerRecord>,
    parent_id: &str,
    expected_org: Option<&str>,
) -> Result<&'a ContainerRecord, EditingError> {
    let parent = by_id
        .get(parent_id)
        .ok_or_else(|| EditingError::ContainerNotFound(parent_id.to_owned()))?;
    if !can_write_effective_access_level(&parent.effective_access_level) {
        return Err(EditingError::ReadOnlyAccess(parent_id.to_owned()));
    }
    if let Some(org) = expected_org
        && org != parent.organization_id
    {
        return Err(EditingError::InvalidInput(format!(
            "parent container '{}' belongs to organization '{}', not '{org}'",
            parent.id, parent.organization_id
        )));
    }
    if ancestor_chain_len(by_id, &parent.id)? >= MAX_CONTAINER_PATH_LENGTH {
        return Err(EditingError::InvalidInput(format!(
            "creating a folder under '{}' exceeds maximum depth of {MAX_CONTAINER_PATH_LENGTH}",
            parent.id
        )));
    }
    Ok(parent)
}

/// Creates a child container locally with initialized `container-metadata` CRDT
/// state, FTS5 search index entry, and (unless `defer_remote_sync` is set) a
/// queued `container.create` local intent.
///
/// # Errors
/// Returns [`EditingError`] if the parent is missing/unwritable, organization
/// mismatches, path depth exceeds `MAX_CONTAINER_PATH_LENGTH`, or SQLite fails.
pub fn create_child_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    input: &CreateChildContainerInput<'_>,
) -> Result<CreateChildContainerResult, EditingError> {
    let trimmed_name = input.name.trim();
    if trimmed_name.is_empty() {
        return Err(EditingError::InvalidInput(
            "container name must be non-empty".to_owned(),
        ));
    }
    let normalized_icon = normalize_icon_id(input.icon);
    let by_id = tearleads_core::canonical::StringMap::from_pairs(
        list_all_containers(storage)?
            .into_iter()
            .map(|c| (c.id.clone(), c)),
    );
    let parent = validate_child_parent(&by_id, input.parent_id, input.organization_id)?;
    let container_id = match (input.container_id, input.system_slot) {
        (Some(explicit), _) if !explicit.trim().is_empty() => explicit.trim().to_owned(),
        (_, Some(slot)) if !slot.trim().is_empty() => {
            derive_system_container_id(&parent.id, slot.trim())
        }
        _ => random_uuid_v4(rng)?,
    };
    if by_id.contains_key(&container_id) {
        return Err(EditingError::InvalidInput(format!(
            "container '{container_id}' already exists"
        )));
    }

    let record = ContainerRecord {
        id: container_id.clone(),
        organization_id: parent.organization_id.clone(),
        parent_id: Some(parent.id.clone()),
        system_slot: input
            .system_slot
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        metadata_document_id: None,
        display_name: Some(trimmed_name.to_owned()),
        icon: normalized_icon.clone(),
        effective_access_level: "admin".to_owned(),
        root_lane_member: false,
        server_created_at: None,
        server_updated_at: None,
        local_created_at: input.now_iso.to_owned(),
        local_updated_at: input.now_iso.to_owned(),
    };
    // A row can be left of an earlier folder with this id, but not its history.
    let writer = new_record_writer(rng, &container_id, input.runtime_seed, input.user_id)?;
    let mut meta_rows = build_initial_container_meta_rows(
        rng,
        &record,
        trimmed_name,
        normalized_icon.as_deref(),
        writer,
        input.now_iso,
    )?;
    let intent = (!input.defer_remote_sync)
        .then(|| {
            Ok::<_, EditingError>(build_create_intent(
                random_uuid_v4(rng)?,
                &container_id,
                &parent.id,
                input.await_parent_listing,
                input.now_iso,
            ))
        })
        .transpose()?;

    run_in_savepoint(storage, "create_child_container", |tx| {
        upsert_container(tx, &record)?;
        if let Some(left) = get_document(tx, CONTAINER_METADATA_APP_KIND, &container_id)? {
            meta_rows.meta_doc_row.recovery_generation = left.recovery_generation;
        }
        let _ = upsert_document(tx, &meta_rows.meta_doc_row)?;
        if !save_history_checkpoint_cas(tx, &meta_rows.checkpoint, None)? {
            return Err(RepoError::Conflict(format!(
                "container metadata checkpoint already exists for '{container_id}'"
            )));
        }
        append_history_updates(tx, std::slice::from_ref(&meta_rows.outbox_row))?;
        sync_container_search_index(tx, &container_id, Some(trimmed_name))?;
        if let Some(ref create_intent) = intent {
            upsert_local_intent(tx, create_intent)?;
        }
        Ok(())
    })?;

    Ok(CreateChildContainerResult {
        container: container_node_from_record(storage, &record)?,
        intent_enqueued: intent.is_some(),
    })
}

fn backfill_system_container_metadata<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    found: &mut ContainerRecord,
    input: &EnsureSystemContainerInput<'_>,
    claim_signer: Option<&crate::sync::peer_claim::PeerClaimSigner>,
) -> Result<bool, EditingError> {
    // A remote folder whose metadata document has not been downloaded yet holds
    // placeholder null name/icon locally. Do not edit its CRDT before remote
    // metadata arrives, or we race the download and upload a placeholder edit
    // (mirroring legacy `applySystemContainerIcon` / `isContainerMetadataReady`).
    if found.server_created_at.is_some() && found.metadata_document_id.is_some() {
        let empty_vv = empty_version_vector();
        let meta_ready = get_document(storage, CONTAINER_METADATA_APP_KIND, &found.id)?
            .is_some_and(|doc| {
                !doc.snapshot_end_version.is_empty() && doc.snapshot_end_version != empty_vv
            });
        if !meta_ready {
            return Ok(false);
        }
    }
    let want_icon = normalize_icon_id(input.icon);
    let need_name = found
        .display_name
        .as_deref()
        .map(str::trim)
        .is_none_or(str::is_empty)
        && !input.name.trim().is_empty();
    let need_icon = found.icon.is_none() && want_icon.is_some();
    if !(need_name || need_icon) || !can_write_effective_access_level(&found.effective_access_level)
    {
        return Ok(false);
    }
    let trimmed_name = input.name.trim();
    let mut mutate = |map: &loro::LoroMap| -> Result<bool, EditingError> {
        if need_name {
            map.insert("name", trimmed_name)
                .map_err(crate::crdt::EngineCrdtError::from)?;
        }
        if need_icon && let Some(ref icon_slug) = want_icon {
            map.insert("icon", icon_slug.as_str())
                .map_err(crate::crdt::EngineCrdtError::from)?;
        }
        Ok(true)
    };
    let writer = resolve_record_writer_for_signer(
        storage,
        rng,
        &RecordWriterScope {
            app_kind: CONTAINER_METADATA_APP_KIND,
            local_id: &found.id,
            document_id_hint: found.metadata_document_id.as_deref(),
            runtime_seed: input.runtime_seed,
            user_id: input.user_id,
            device_signing_public_key: claim_signer.map(|s| s.public_key.as_slice()),
        },
    )?;
    let updated = persist_container_metadata_edit(
        storage,
        rng,
        &MetadataEditSpec {
            container: found,
            writer: &writer,
            claim_signer,
            now_iso: input.now_iso,
            savepoint_name: "ensure_system_container_meta",
            sync_projection_fields: true,
        },
        &mut mutate,
    )?;
    if let Some(refreshed) = get_container(storage, &found.id)? {
        *found = refreshed;
    }
    Ok(updated)
}

/// The folder itself, for [`super::ensure_system_container`].
pub(super) fn find_or_create_system_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    input: &EnsureSystemContainerInput<'_>,
    local_copy: Option<&LocalCopy>,
    claim_signer: Option<&crate::sync::peer_claim::PeerClaimSigner>,
) -> Result<EnsureSystemContainerResult, EditingError> {
    let slot = input.system_slot.trim();
    if slot.is_empty() {
        return Err(EditingError::InvalidInput(
            "systemSlot must be non-empty".to_owned(),
        ));
    }
    let all = list_all_containers(storage)?;
    let derived_id = derive_system_container_id(input.parent_id, slot);
    let mut found = find_existing_system_container(
        &all,
        input.organization_id,
        input.parent_id,
        slot,
        &derived_id,
    );
    if found.is_none() {
        if is_container_role_claimed(storage, input.organization_id, input.parent_id, slot)? {
            return Err(EditingError::InvalidInput(
                "the listed folder for this role is not verified yet".to_owned(),
            ));
        }
        if let Some(copy) = local_copy {
            found = copy.take_role(storage, input.parent_id, slot, input.now_iso)?;
        }
    }
    let Some(mut found) = found else {
        let created = create_child_container(
            storage,
            rng,
            &CreateChildContainerInput {
                parent_id: input.parent_id,
                organization_id: Some(input.organization_id),
                name: input.name,
                icon: input.icon,
                system_slot: Some(slot),
                container_id: Some(&derived_id),
                defer_remote_sync: input.defer_remote_sync,
                await_parent_listing: input.await_parent_listing,
                runtime_seed: input.runtime_seed,
                user_id: input.user_id,
                now_iso: input.now_iso,
            },
        )?;
        return Ok(EnsureSystemContainerResult {
            container: created.container,
            action: EnsureSystemContainerAction::Created,
            intent_enqueued: created.intent_enqueued,
            metadata_updated: false,
            documents_moved: false,
        });
    };

    if found.organization_id.is_empty() && !input.organization_id.is_empty() {
        input.organization_id.clone_into(&mut found.organization_id);
        input.now_iso.clone_into(&mut found.local_updated_at);
        upsert_container(storage, &found)?;
    }
    let metadata_updated =
        backfill_system_container_metadata(storage, rng, &mut found, input, claim_signer)?;
    let mut action = EnsureSystemContainerAction::Existing;
    let mut intent_enqueued = false;
    if found.server_created_at.is_none()
        && (input.promote_local_only || !input.defer_remote_sync)
        && get_local_intent(storage, LocalIntentLane::ContainerCreate, &found.id)?.is_none()
    {
        let intent = build_create_intent(
            random_uuid_v4(rng)?,
            &found.id,
            input.parent_id,
            input.await_parent_listing,
            input.now_iso,
        );
        upsert_local_intent(storage, &intent)?;
        keep_typed_places(storage, CONTAINER_METADATA_APP_KIND, &found.id)?;
        action = EnsureSystemContainerAction::Promoted;
        intent_enqueued = true;
    }

    Ok(EnsureSystemContainerResult {
        container: container_node_from_record(storage, &found)?,
        action,
        intent_enqueued,
        metadata_updated,
        documents_moved: false,
    })
}
