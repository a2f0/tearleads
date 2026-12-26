//! Local schema-v9 Continuity seeding helpers: Trash system container,
//! local `organization_profile` name, multi-folder `linkedDocuments` DAG links,
//! and local `container-metadata` `primaryDocumentId`.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{
    ContainerRecord, get_container, list_all_containers, list_child_containers, upsert_container,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, list_document_container_links,
    replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, get_history_checkpoint, save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::StringMap;

use crate::auth::derive_system_container_id;
use crate::crdt::document_shape::{
    initialize_document_kind, read_raw_structured_fields, write_structured_fields,
};
use crate::crdt::{
    create_document, decode_base64, encode_base64, encode_version_vector,
    export_full_history_snapshot, import_snapshot,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::SeedError;
use super::container_metadata::CONTAINER_METADATA_APP_KIND;
use super::deterministic::{
    ORGANIZATION_METADATA_CONTAINER_NAME, TRASH_CONTAINER_ICON, TRASH_CONTAINER_NAME,
    derive_organization_metadata_system_slot, derive_organization_trash_system_slot,
    derive_stable_document_id, seed_system_container_id,
};
use super::documents::ContinuityFolder;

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

/// Ensures the local `organization_profile` document (`org-profile:{org_id}`)
/// carries `organization_name` when missing or still on the default `"Personal Org"`.
pub(super) fn ensure_local_org_profile_name<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    root_id: &str,
    signing_private_key: &[u8],
    organization_name: &str,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let trimmed = organization_name.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let local_id = format!("org-profile:{organization_id}");
    if let Some(existing) = get_document(storage, "documents", &local_id)? {
        return update_existing_local_org_profile(
            storage,
            &existing,
            organization_id,
            &local_id,
            trimmed,
            timestamp_iso,
        );
    }
    create_local_org_profile(
        storage,
        organization_id,
        root_id,
        signing_private_key,
        &local_id,
        trimmed,
        timestamp_iso,
    )
}

fn update_existing_local_org_profile<S: StoragePort + ?Sized>(
    storage: &mut S,
    existing: &DocumentRecord,
    organization_id: &str,
    local_id: &str,
    trimmed_name: &str,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    if matches!(
        existing.sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ) {
        return Ok(());
    }
    let Some(cp) = get_history_checkpoint(storage, "documents", local_id)? else {
        return Ok(());
    };
    let doc = create_document(format!("local-org-profile:{organization_id}").as_bytes())?;
    import_snapshot(&doc, &decode_base64(&cp.snapshot)?)?;
    let current_name = read_raw_structured_fields(&doc)
        .into_iter()
        .find_map(|(k, v)| match (k.as_str(), v) {
            ("name", tearleads_client::projectors::RawFieldValue::String(s)) => Some(s),
            _ => None,
        })
        .unwrap_or_default();
    if !current_name.trim().is_empty() && current_name.trim() != "Personal Org" {
        return Ok(());
    }
    let mut patch = StringMap::new();
    patch.insert("name".to_owned(), Some(trimmed_name.to_owned()));
    write_structured_fields(&doc, &patch)?;
    let snapshot = export_full_history_snapshot(&doc)?;
    let vv = encode_version_vector(&doc);
    let container_id =
        tearleads_client::repos::documents::get_document_projection(storage, local_id)?
            .and_then(|p| p.container_id);
    let doc_id_owned = existing.document_id.clone();
    run_in_savepoint(storage, "seed_update_local_org_profile", |tx| {
        let saved = save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                snapshot: encode_base64(&snapshot),
                end_version_vector: vv.clone(),
                revision: format!("{}+org-name", cp.revision),
                updated_at: timestamp_iso.to_owned(),
            },
            Some(&cp.revision),
        )?;
        if !saved {
            return Err(RepoError::Conflict(format!(
                "history checkpoint CAS conflict updating local org profile {local_id}"
            )));
        }
        let mut next_row = existing.clone();
        next_row.snapshot_end_version.clone_from(&vv);
        next_row.pending_base_version = Some(vv.clone());
        timestamp_iso.clone_into(&mut next_row.updated_at);
        upsert_document(tx, &next_row)?;
        let _ = materialize_document_projections(
            tx,
            &doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: doc_id_owned.as_deref(),
                container_id: container_id.as_deref(),
                organization_id: Some(organization_id),
                icon: None,
                updated_at: timestamp_iso,
            },
        )?;
        Ok(())
    })?;
    Ok(())
}

fn create_local_org_profile<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    root_id: &str,
    signing_private_key: &[u8],
    local_id: &str,
    trimmed_name: &str,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let document_id = derive_stable_document_id(local_id);
    let meta_slot = derive_organization_metadata_system_slot(organization_id);
    let all_containers = list_all_containers(storage)?;
    let meta_container_id = if let Some(existing_meta) = all_containers.iter().find(|c| {
        c.organization_id == organization_id
            && c.parent_id.is_none()
            && c.system_slot.as_deref() == Some(meta_slot.as_str())
    }) {
        existing_meta.id.clone()
    } else {
        let cid = seed_system_container_id(signing_private_key, root_id, "organization-metadata")?;
        upsert_container(
            storage,
            &ContainerRecord {
                id: cid.clone(),
                organization_id: organization_id.to_owned(),
                parent_id: None,
                system_slot: Some(meta_slot),
                metadata_document_id: None,
                effective_access_level: "admin".to_owned(),
                display_name: Some(ORGANIZATION_METADATA_CONTAINER_NAME.to_owned()),
                icon: None,
                root_lane_member: true,
                local_created_at: timestamp_iso.to_owned(),
                local_updated_at: timestamp_iso.to_owned(),
                server_created_at: None,
                server_updated_at: None,
            },
        )?;
        cid
    };

    let doc = create_document(format!("local-org-profile:{organization_id}").as_bytes())?;
    initialize_document_kind(&doc, "organization_profile")?;
    let mut patch = StringMap::new();
    patch.insert("name".to_owned(), Some(trimmed_name.to_owned()));
    write_structured_fields(&doc, &patch)?;
    let snapshot = export_full_history_snapshot(&doc)?;
    let vv = encode_version_vector(&doc);
    run_in_savepoint(storage, "seed_create_local_org_profile", |tx| {
        upsert_document(
            tx,
            &DocumentRecord {
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                document_id: Some(document_id.clone()),
                access_epoch: 1,
                access_state_hash: None,
                effective_access_level: "admin".to_owned(),
                last_commit_lsn: None,
                pending_base_version: Some(vv.clone()),
                pull_continuation: None,
                peer_salt: None,
                committed_version: None,
                recovery_generation: 0,
                recovery_document_id: None,
                snapshot_end_version: vv.clone(),
                restored_from_backup: false,
                sync_failure: DocumentSyncFailure::None,
                updated_at: timestamp_iso.to_owned(),
            },
        )?;
        let saved = save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                snapshot: encode_base64(&snapshot),
                end_version_vector: vv.clone(),
                revision: "seed-org-profile".to_owned(),
                updated_at: timestamp_iso.to_owned(),
            },
            None,
        )?;
        if !saved {
            return Err(RepoError::Conflict(format!(
                "history checkpoint CAS conflict creating local org profile {local_id}"
            )));
        }
        replace_document_container_links(
            tx,
            &document_id,
            &[meta_container_id.as_str()],
            timestamp_iso,
        )?;
        let _ = materialize_document_projections(
            tx,
            &doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: Some(&document_id),
                container_id: Some(&meta_container_id),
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
/// `folder.primary_document` container-metadata entries locally.
#[allow(clippy::too_many_arguments)]
pub(super) fn apply_local_folder_links_and_primary_docs<S: StoragePort + ?Sized>(
    storage: &mut S,
    folders: &[ContinuityFolder],
    prefix: &str,
    folder_ids_by_path: &StringMap<String>,
    doc_ids_by_symbolic_id: &StringMap<String>,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    for (idx, folder) in folders.iter().enumerate() {
        let path_key = format!("{prefix}folder/{idx}");
        let Some(folder_id) = folder_ids_by_path.get(&path_key) else {
            continue;
        };
        for sym_id in &folder.linked_documents {
            let Some(doc_id) = doc_ids_by_symbolic_id.get(sym_id) else {
                continue;
            };
            let mut links = list_document_container_links(storage, doc_id)?;
            if !links.iter().any(|existing| existing == folder_id) {
                links.push(folder_id.clone());
                let refs: Vec<&str> = links.iter().map(String::as_str).collect();
                replace_document_container_links(storage, doc_id, &refs, timestamp_iso)?;
            }
        }
        if let Some(ref primary_sym) = folder.primary_document
            && let Some(doc_id) = doc_ids_by_symbolic_id.get(primary_sym)
        {
            ensure_local_primary_document_metadata(
                storage,
                folder_id,
                folder,
                doc_id,
                timestamp_iso,
            )?;
        }
        apply_local_folder_links_and_primary_docs(
            storage,
            &folder.folders,
            &format!("{path_key}/"),
            folder_ids_by_path,
            doc_ids_by_symbolic_id,
            timestamp_iso,
        )?;
    }
    Ok(())
}

fn ensure_local_primary_document_metadata<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder_id: &str,
    folder: &ContinuityFolder,
    primary_doc_id: &str,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let existing_ctr = get_container(storage, folder_id)?;
    let recon =
        reconstruct_document_from_storage(storage, CONTAINER_METADATA_APP_KIND, folder_id, 1)?;
    let map = recon.doc.get_map("container");
    if let Some(loro::ValueOrContainer::Value(loro::LoroValue::String(current))) =
        map.get("primaryDocumentId")
        && !current.trim().is_empty()
    {
        return Ok(());
    }
    if map.get("name").is_none() {
        let display_name = existing_ctr
            .as_ref()
            .and_then(|c| c.display_name.as_deref())
            .unwrap_or(&folder.name);
        map.insert("name", display_name)
            .map_err(crate::crdt::EngineCrdtError::from)?;
    }
    if map.get("icon").is_none()
        && let Some(ref icon) = folder.icon
    {
        map.insert("icon", icon.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
    }
    map.insert("primaryDocumentId", primary_doc_id)
        .map_err(crate::crdt::EngineCrdtError::from)?;
    recon.doc.commit();

    let snapshot = export_full_history_snapshot(&recon.doc)?;
    let vv = encode_version_vector(&recon.doc);
    let existing_doc = get_document(storage, CONTAINER_METADATA_APP_KIND, folder_id)?;
    let expected_rev = recon.checkpoint.as_ref().map(|c| c.revision.as_str());
    run_in_savepoint(storage, "seed_set_local_primary_doc", |tx| {
        let next_record = match existing_doc {
            Some(mut prev) => {
                prev.snapshot_end_version.clone_from(&vv);
                prev.pending_base_version = Some(vv.clone());
                prev.updated_at = timestamp_iso.to_owned();
                prev
            }
            None => DocumentRecord {
                app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
                local_id: folder_id.to_owned(),
                document_id: existing_ctr
                    .as_ref()
                    .and_then(|c| c.metadata_document_id.clone()),
                access_epoch: 1,
                access_state_hash: None,
                effective_access_level: "admin".to_owned(),
                last_commit_lsn: None,
                pending_base_version: Some(vv.clone()),
                pull_continuation: None,
                peer_salt: None,
                committed_version: None,
                recovery_generation: 0,
                recovery_document_id: None,
                snapshot_end_version: vv.clone(),
                restored_from_backup: false,
                sync_failure: DocumentSyncFailure::None,
                updated_at: timestamp_iso.to_owned(),
            },
        };
        upsert_document(tx, &next_record)?;
        let saved = save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
                local_id: folder_id.to_owned(),
                snapshot: encode_base64(&snapshot),
                end_version_vector: vv.clone(),
                revision: format!("seed-primary-{primary_doc_id}"),
                updated_at: timestamp_iso.to_owned(),
            },
            expected_rev,
        )?;
        if !saved {
            return Err(RepoError::Conflict(format!(
                "container-metadata checkpoint CAS conflict setting primaryDocumentId for {folder_id}"
            )));
        }
        Ok(())
    })?;
    Ok(())
}
