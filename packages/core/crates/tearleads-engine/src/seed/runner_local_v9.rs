//! Local schema-v9 Continuity seeding helpers: Trash system container,
//! local `organization_profile` rename (with tail reconstruction & queued
//! delta), multi-folder `linkedDocuments` DAG links, and
//! `set_container_primary_document` (`primaryDocumentId`).

use tearleads_client::ports::{PortError, RngPort, StoragePort};
use tearleads_client::repos::containers::{
    ContainerRecord, get_container, list_child_containers, upsert_container,
};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, find_document_by_server_id, get_document, get_document_projection,
    list_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    append_history_updates, save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;

use crate::auth::derive_system_container_id;
use crate::crdt::document_shape::{read_raw_structured_fields, write_structured_fields};
use crate::crdt::{
    encode_base64, encode_version_vector, export_full_history_snapshot, export_updates_since,
    get_import_blob_metadata,
};
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, RelinkDocumentInput, relink_document,
    set_container_primary_document,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::sync::{hex_lower, resolve_record_writer};

use super::SeedError;
use super::deterministic::{
    TRASH_CONTAINER_ICON, TRASH_CONTAINER_NAME, derive_organization_trash_system_slot,
    derive_stable_document_id,
};
use super::document_local_helpers::is_container_metadata_ready_for_seed_backfill;
use super::documents::ContinuityFolder;

/// Deterministic counter-mode SHA-256 [`RngPort`] scoped to a local seed edit
/// so offline unit tests stay reproducible while producing valid RFC-4122 UUIDs.
pub(super) struct SeedDeterministicRng {
    seed: [u8; 32],
    counter: u64,
}

impl SeedDeterministicRng {
    pub(super) fn new(signing_private_key: &[u8], domain: &str, scope: &str, salt: &str) -> Self {
        let mut buf = Vec::with_capacity(
            signing_private_key.len() + domain.len() + scope.len() + salt.len() + 3,
        );
        buf.extend_from_slice(signing_private_key);
        buf.push(0);
        buf.extend_from_slice(domain.as_bytes());
        buf.push(0);
        buf.extend_from_slice(scope.as_bytes());
        buf.push(0);
        buf.extend_from_slice(salt.as_bytes());
        Self {
            seed: sha256_bytes(&buf),
            counter: 0,
        }
    }
}

impl RngPort for SeedDeterministicRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        let mut offset = 0;
        while offset < dest.len() {
            let mut input = [0_u8; 40];
            input[..32].copy_from_slice(&self.seed);
            input[32..].copy_from_slice(&self.counter.to_le_bytes());
            self.counter = self.counter.wrapping_add(1);
            let block = sha256_bytes(&input);
            let remaining = dest.len() - offset;
            let take = remaining.min(block.len());
            if let (Some(dst), Some(src)) = (dest.get_mut(offset..offset + take), block.get(..take))
            {
                dst.copy_from_slice(src);
            }
            offset += take;
        }
        Ok(())
    }
}

pub(super) fn effective_runtime_seed(
    runtime_peer_seed: Option<&str>,
    signing_private_key: &[u8],
    writer_user_id: &str,
) -> String {
    if let Some(seed) = runtime_peer_seed.filter(|s| !s.trim().is_empty()) {
        return seed.to_owned();
    }
    let mut buf = Vec::with_capacity(signing_private_key.len() + writer_user_id.len() + 24);
    buf.extend_from_slice(b"tearleads:seed-peer:v1:");
    buf.extend_from_slice(signing_private_key);
    buf.push(0);
    buf.extend_from_slice(writer_user_id.as_bytes());
    hex_lower(&sha256_bytes(&buf))
}

/// Ensures the local Trash child system container exists under `root_id`,
/// reusing an existing container carrying the organization's Trash slot.
pub(super) fn ensure_trash_container_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    root_id: &str,
    timestamp_iso: &str,
) -> Result<String, SeedError> {
    let trash_slot = derive_organization_trash_system_slot(organization_id);
    let children = list_child_containers(storage, root_id)?;
    if let Some(existing) = children
        .iter()
        .find(|c| c.system_slot.as_deref() == Some(trash_slot.as_str()))
    {
        return Ok(existing.id.clone());
    }
    let container_id = derive_system_container_id(root_id, &trash_slot);
    upsert_container(
        storage,
        &ContainerRecord {
            id: container_id.clone(),
            organization_id: organization_id.to_owned(),
            parent_id: Some(root_id.to_owned()),
            system_slot: Some(trash_slot),
            metadata_document_id: None,
            effective_access_level: "admin".to_owned(),
            display_name: Some(TRASH_CONTAINER_NAME.to_owned()),
            icon: Some(TRASH_CONTAINER_ICON.to_owned()),
            root_lane_member: false,
            local_created_at: timestamp_iso.to_owned(),
            local_updated_at: timestamp_iso.to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    Ok(container_id)
}

/// Applies `desired_name` to an `organization_profile` Loro document when its
/// current `name` field is blank or still `"Personal Org"`, returning the
/// exported CRDT delta bytes or `None` when the profile is already renamed.
///
/// # Errors
/// Returns [`SeedError`] if writing fields or exporting Loro updates fails.
pub fn prepare_org_profile_rename_delta(
    doc: &loro::LoroDoc,
    desired_name: &str,
) -> Result<Option<Vec<u8>>, SeedError> {
    let trimmed = desired_name.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let current_name = read_raw_structured_fields(doc)
        .into_iter()
        .find_map(|(k, v)| match (k.as_str(), v) {
            ("name", tearleads_client::projectors::RawFieldValue::String(s)) => Some(s),
            _ => None,
        })
        .unwrap_or_default();
    if !current_name.trim().is_empty() && current_name.trim() != "Personal Org" {
        return Ok(None);
    }
    let before_vv = encode_version_vector(doc);
    let mut patch = StringMap::new();
    patch.insert("name".to_owned(), Some(trimmed.to_owned()));
    write_structured_fields(doc, &patch)?;
    doc.commit();
    let delta_bytes = export_updates_since(doc, Some(&before_vv))?;
    if delta_bytes.is_empty() {
        return Ok(None);
    }
    Ok(Some(delta_bytes))
}

/// Renames an already-present local `organization_profile` document
/// (`org-profile:{org_id}`) to `organization_name` if its reconstructed state
/// (checkpoint + tail updates) is blank or still `"Personal Org"`, queueing a
/// `QueuedLocal` delta so signed-in accounts upload the rename cleanly.
///
/// If `org-profile:{org_id}` is not stored locally yet, this skips silently:
/// `Organization Metadata` is server-provisioned at organization creation and
/// must never be created device-first (`systemBootstrapRun.ts`).
#[allow(clippy::too_many_arguments)]
pub(super) fn ensure_local_org_profile_name<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    writer_user_id: &str,
    signing_private_key: &[u8],
    runtime_peer_seed: Option<&str>,
    organization_name: &str,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let trimmed = organization_name.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let preferred_local_id = format!("org-profile:{organization_id}");
    let profile_doc_id = derive_stable_document_id(&preferred_local_id);
    let existing =
        if let Some(doc) = find_document_by_server_id(storage, "documents", &profile_doc_id)? {
            doc
        } else {
            let Some(doc) = get_document(storage, "documents", &preferred_local_id)? else {
                return Ok(());
            };
            doc
        };
    let local_id = existing.local_id.clone();
    if matches!(
        existing.sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ) {
        return Ok(());
    }
    let rt_seed = effective_runtime_seed(runtime_peer_seed, signing_private_key, writer_user_id);
    let mut rng =
        SeedDeterministicRng::new(signing_private_key, "org-profile", &local_id, timestamp_iso);
    let writer = resolve_record_writer(
        storage,
        &mut rng,
        "documents",
        &local_id,
        &rt_seed,
        Some(writer_user_id),
    )?;
    let recon = reconstruct_document_from_storage(storage, "documents", &local_id, writer.peer_id)?;
    if recon.checkpoint.is_none() && recon.tail_rows.is_empty() {
        return Ok(());
    }
    let Some(delta_bytes) = prepare_org_profile_rename_delta(&recon.doc, trimmed)? else {
        return Ok(());
    };
    let delta_meta = get_import_blob_metadata(&delta_bytes)?;
    let snapshot = export_full_history_snapshot(&recon.doc)?;
    let end_vv = encode_version_vector(&recon.doc);
    let update_id = random_uuid_v4(&mut rng)?;
    let container_id = get_document_projection(storage, &local_id)?.and_then(|p| p.container_id);
    let partial = PartialVersionRange {
        start_version_vector: delta_meta.partial_start_version_vector,
        end_version_vector: delta_meta.partial_end_version_vector,
    };
    persist_local_org_profile_rename(
        storage,
        &existing,
        &local_id,
        organization_id,
        container_id.as_deref(),
        &recon.doc,
        &snapshot,
        &end_vv,
        recon.checkpoint.as_ref().map(|c| c.revision.as_str()),
        &delta_bytes,
        &partial,
        &update_id,
        timestamp_iso,
    )
}

#[allow(clippy::too_many_arguments)]
fn persist_local_org_profile_rename<S: StoragePort + ?Sized>(
    storage: &mut S,
    existing: &tearleads_client::repos::documents::DocumentRecord,
    local_id: &str,
    organization_id: &str,
    container_id: Option<&str>,
    doc: &loro::LoroDoc,
    snapshot: &[u8],
    end_vv: &str,
    expected_rev: Option<&str>,
    delta_bytes: &[u8],
    partial: &PartialVersionRange,
    update_id: &str,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let doc_id_owned = existing.document_id.clone();
    let next_rev = match expected_rev {
        Some(prev) => format!("{prev}+org-name"),
        None => "seed-org-profile".to_owned(),
    };
    run_in_savepoint(storage, "seed_update_local_org_profile", |tx| {
        let saved = save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                snapshot: encode_base64(snapshot),
                end_version_vector: end_vv.to_owned(),
                revision: next_rev.clone(),
                updated_at: timestamp_iso.to_owned(),
            },
            expected_rev,
        )?;
        if !saved {
            return Err(RepoError::Conflict(format!(
                "history checkpoint CAS conflict updating local org profile {local_id}"
            )));
        }
        append_history_updates(
            tx,
            &[DocumentHistoryUpdate {
                id: format!("local:{update_id}"),
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                update_data: encode_base64(delta_bytes),
                created_at: timestamp_iso.to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id: update_id.to_owned(),
                    partial: Some(partial.clone()),
                    rekey_count: 0,
                },
            }],
        )?;
        let mut next_row = existing.clone();
        end_vv.clone_into(&mut next_row.snapshot_end_version);
        next_row.pending_base_version = Some(end_vv.to_owned());
        timestamp_iso.clone_into(&mut next_row.updated_at);
        upsert_document(tx, &next_row)?;
        let _ = materialize_document_projections(
            tx,
            doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: doc_id_owned.as_deref(),
                container_id,
                organization_id: Some(organization_id),
                icon: None,
                updated_at: timestamp_iso,
            },
        )?;
        Ok(())
    })?;
    Ok(())
}

/// Applies `folder.linked_documents` multi-folder DAG links and
/// `folder.primary_document` container-metadata entries locally using the
/// device's real per-record peer ID and [`set_container_primary_document`].
#[allow(clippy::too_many_arguments)]
pub(super) fn apply_local_folder_links_and_primary_docs<S: StoragePort + ?Sized>(
    storage: &mut S,
    folders: &[ContinuityFolder],
    prefix: &str,
    folder_ids_by_path: &StringMap<String>,
    doc_ids_by_symbolic_id: &StringMap<String>,
    signing_private_key: &[u8],
    writer_user_id: &str,
    runtime_peer_seed: Option<&str>,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let rt_seed = effective_runtime_seed(runtime_peer_seed, signing_private_key, writer_user_id);
    for (idx, folder) in folders.iter().enumerate() {
        let path_key = format!("{prefix}folder/{idx}");
        let Some(folder_id) = folder_ids_by_path.get(&path_key) else {
            continue;
        };
        for sym_id in &folder.linked_documents {
            let Some(doc_id) = doc_ids_by_symbolic_id.get(sym_id) else {
                continue;
            };
            let row = match find_document_by_server_id(storage, "documents", doc_id)? {
                Some(r) => Some(r),
                None => get_document(storage, "documents", doc_id)?,
            };
            // Unsynced device-first documents (`document_id: None`, e.g. an
            // unsynced "You" contact) cannot join multiple containers yet.
            let Some(row) = row.filter(|r| r.document_id.is_some()) else {
                continue;
            };
            let mut rng = SeedDeterministicRng::new(
                signing_private_key,
                "folder-link",
                &format!("{folder_id}:{doc_id}"),
                timestamp_iso,
            );
            let _ = relink_document(
                storage,
                &mut rng,
                &RelinkDocumentInput {
                    local_id: Some(&row.local_id),
                    document_id: row.document_id.as_deref(),
                    target_container_id: None,
                    source_container_id: None,
                    add_container_ids: std::slice::from_ref(folder_id),
                    remove_container_ids: &[],
                    replace_linked_containers: false,
                    now_iso: timestamp_iso,
                },
            )
            .map_err(|err| {
                SeedError::InvalidSpec(format!(
                    "failed to link document {doc_id} into folder {folder_id}: {err}"
                ))
            })?;
        }
        if let Some(ref primary_sym) = folder.primary_document
            && let Some(doc_id) = doc_ids_by_symbolic_id.get(primary_sym)
            && list_document_container_links(storage, doc_id)?
                .iter()
                .any(|cid| cid == folder_id)
        {
            ensure_local_primary_document_metadata(
                storage,
                folder_id,
                doc_id,
                signing_private_key,
                writer_user_id,
                &rt_seed,
                timestamp_iso,
            )?;
        }
        apply_local_folder_links_and_primary_docs(
            storage,
            &folder.folders,
            &format!("{path_key}/"),
            folder_ids_by_path,
            doc_ids_by_symbolic_id,
            signing_private_key,
            writer_user_id,
            runtime_peer_seed,
            timestamp_iso,
        )?;
    }
    Ok(())
}

fn ensure_local_primary_document_metadata<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder_id: &str,
    primary_doc_id: &str,
    signing_private_key: &[u8],
    writer_user_id: &str,
    runtime_seed: &str,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let Some(container) = get_container(storage, folder_id)? else {
        return Ok(());
    };
    if !is_container_metadata_ready_for_seed_backfill(storage, &container)? {
        return Ok(());
    }
    let mut rng =
        SeedDeterministicRng::new(signing_private_key, "primary-doc", folder_id, timestamp_iso);
    let writer = resolve_record_writer(
        storage,
        &mut rng,
        CONTAINER_METADATA_APP_KIND,
        folder_id,
        runtime_seed,
        Some(writer_user_id),
    )?;
    let recon = reconstruct_document_from_storage(
        storage,
        CONTAINER_METADATA_APP_KIND,
        folder_id,
        writer.peer_id,
    )?;
    let map = recon.doc.get_map("container");
    if let Some(loro::ValueOrContainer::Value(loro::LoroValue::String(current))) =
        map.get("primaryDocumentId")
        && !current.trim().is_empty()
    {
        return Ok(());
    }
    let _ = set_container_primary_document(
        storage,
        &mut rng,
        folder_id,
        Some(primary_doc_id),
        &writer,
        timestamp_iso,
    )
    .map_err(|err| {
        SeedError::InvalidSpec(format!("set_container_primary_document failed: {err}"))
    })?;
    Ok(())
}
