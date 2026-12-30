//! Local Continuity multi-folder `linkedDocuments` DAG links and
//! `primaryDocument` container-metadata helpers for both synced and
//! device-first (`document_id: None`) seeded documents.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::document_runtime::{IntentLinkOperation, list_intent_link_targets};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, find_document_by_server_id, get_document,
    get_document_projection, list_document_container_links, replace_document_container_links,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::typed_places::choose_folders;
use tearleads_core::canonical::{StringMap, compare_canonical_strings};

use crate::editing::container_metadata_ops::{MetadataEditSpec, persist_container_metadata_edit};
use crate::editing::document_relink_intent::{
    DocumentPlacementIntentWrite, ParkedPlacementState, classify_parked_placement_state,
    write_document_placement_intent,
};
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, RelinkDocumentInput, can_write_effective_access_level,
    relink_document, set_container_primary_document,
};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::resolve_record_writer;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::SeedError;
use super::document_local_helpers::is_container_metadata_ready_for_seed_backfill;
use super::documents::ContinuityFolder;
use super::runner::LocalSeedSyncMode;
use super::runner_local_v9::{SeedDeterministicRng, effective_runtime_seed};

/// Packs `(local_id, expected_document_id)` into a `String` so symbolic doc-ref
/// tables reuse `StringMap<String>` without a separate WASM monomorphization.
pub(super) fn encode_seeded_doc_ref(local_id: &str, expected_document_id: &str) -> String {
    format!("{local_id}\0{expected_document_id}")
}

fn decode_seeded_doc_ref(encoded: &str) -> (&str, &str) {
    encoded.split_once('\0').unwrap_or((encoded, encoded))
}

/// Applies `folder.linked_documents` multi-folder DAG links and
/// `folder.primary_document` container-metadata entries locally using the
/// device's real per-record peer ID.
#[allow(clippy::too_many_arguments)]
pub(super) fn apply_local_folder_links_and_primary_docs<S: StoragePort + ?Sized>(
    storage: &mut S,
    folders: &[ContinuityFolder],
    prefix: &str,
    folder_ids_by_path: &StringMap<String>,
    doc_refs_by_symbolic_id: &StringMap<String>,
    signing_private_key: &[u8],
    writer_user_id: &str,
    runtime_peer_seed: Option<&str>,
    sync_mode: LocalSeedSyncMode,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let rt_seed = effective_runtime_seed(runtime_peer_seed, signing_private_key, writer_user_id);
    for (idx, folder) in folders.iter().enumerate() {
        let path_key = format!("{prefix}folder/{idx}");
        let Some(folder_id) = folder_ids_by_path.get(&path_key) else {
            continue;
        };
        for sym_id in &folder.linked_documents {
            let Some(encoded_ref) = doc_refs_by_symbolic_id.get(sym_id) else {
                continue;
            };
            let (local_id, expected_doc_id) = decode_seeded_doc_ref(encoded_ref);
            let Some(row) = resolve_seed_doc_row(storage, local_id, expected_doc_id)? else {
                continue;
            };
            if matches!(row.sync_failure, DocumentSyncFailure::RemotelyPurged { .. }) {
                continue;
            }
            if row.document_id.is_some() {
                link_synced_seed_document(
                    storage,
                    &row,
                    folder_id,
                    signing_private_key,
                    timestamp_iso,
                )?;
            } else if sync_mode == LocalSeedSyncMode::DeviceFirstSync {
                queue_unsynced_document_folder_link(
                    storage,
                    &row,
                    expected_doc_id,
                    folder_id,
                    signing_private_key,
                    timestamp_iso,
                )?;
            }
        }
        if let Some(ref primary_sym) = folder.primary_document
            && let Some(encoded_ref) = doc_refs_by_symbolic_id.get(primary_sym)
            && let (local_id, expected_doc_id) = decode_seeded_doc_ref(encoded_ref)
            && let Some(row) = resolve_seed_doc_row(storage, local_id, expected_doc_id)?
        {
            let link_key = row.document_id.as_deref().unwrap_or(&row.local_id);
            if list_document_container_links(storage, link_key)?
                .iter()
                .any(|cid| cid == folder_id)
            {
                ensure_local_primary_document_metadata(
                    storage,
                    folder_id,
                    &row,
                    expected_doc_id,
                    signing_private_key,
                    writer_user_id,
                    &rt_seed,
                    timestamp_iso,
                )?;
            }
        }
        apply_local_folder_links_and_primary_docs(
            storage,
            &folder.folders,
            &format!("{path_key}/"),
            folder_ids_by_path,
            doc_refs_by_symbolic_id,
            signing_private_key,
            writer_user_id,
            runtime_peer_seed,
            sync_mode,
            timestamp_iso,
        )?;
    }
    Ok(())
}

fn resolve_seed_doc_row<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    expected_document_id: &str,
) -> Result<Option<DocumentRecord>, SeedError> {
    if let Some(row) = find_document_by_server_id(storage, "documents", expected_document_id)? {
        return Ok(Some(row));
    }
    Ok(get_document(storage, "documents", local_id)?)
}

fn link_synced_seed_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    row: &DocumentRecord,
    folder_id: &str,
    signing_private_key: &[u8],
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let doc_id = row.document_id.as_deref().unwrap_or(&row.local_id);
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
            add_container_ids: std::slice::from_ref(&folder_id.to_owned()),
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
    Ok(())
}

/// Records an optimistic local multi-folder link for a device-first seeded
/// document (`document_id: None`) and queues/coalesces a `document.placement`
/// (`document.link`) intent keyed by its deterministic server ID so sync links
/// it into `folder_id` once both the folder and document are created remotely.
fn queue_unsynced_document_folder_link<S: StoragePort + ?Sized>(
    storage: &mut S,
    row: &DocumentRecord,
    expected_doc_id: &str,
    folder_id: &str,
    signing_private_key: &[u8],
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    if !can_write_effective_access_level(&row.effective_access_level) {
        return Ok(());
    }
    let Some(target_ctr) = get_container(storage, folder_id)? else {
        return Ok(());
    };
    if !can_write_effective_access_level(&target_ctr.effective_access_level) {
        return Ok(());
    }
    let mut rng = SeedDeterministicRng::new(
        signing_private_key,
        "folder-link",
        &format!("{folder_id}:{expected_doc_id}"),
        timestamp_iso,
    );
    let next_intent_id = random_uuid_v4(&mut rng)?;
    run_in_savepoint(storage, "seed_link_unsynced_doc", |tx| {
        let mut links = list_document_container_links(tx, &row.local_id)?;
        if let Some(primary) =
            get_document_projection(tx, &row.local_id)?.and_then(|p| p.container_id)
            && !primary.is_empty()
            && !links.iter().any(|c| c == &primary)
        {
            links.insert(0, primary);
        }
        if !links.iter().any(|c| c == folder_id) {
            links.push(folder_id.to_owned());
            let link_refs: Vec<&str> = links.iter().map(String::as_str).collect();
            choose_folders(tx, &row.local_id, &link_refs)?;
            replace_document_container_links(tx, &row.local_id, &link_refs, timestamp_iso)?;
        }
        let existing_intent =
            get_local_intent(tx, LocalIntentLane::DocumentPlacement, expected_doc_id)?;
        let mut targets_map = if let Some(ref prev) = existing_intent
            && classify_parked_placement_state(prev) != ParkedPlacementState::Reconciled
            && !crate::editing::is_cancelled(prev)
        {
            StringMap::from_pairs(
                list_intent_link_targets(tx, std::slice::from_ref(&prev.id))?
                    .remove(&prev.id)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|t| (t.container_id, t.operation)),
            )
        } else {
            StringMap::new()
        };
        let next_op = IntentLinkOperation::after(targets_map.get(folder_id).copied(), true);
        targets_map.insert(folder_id.to_owned(), next_op);
        let mut targets: Vec<(IntentLinkOperation, String)> = targets_map
            .into_sorted_vec()
            .into_iter()
            .map(|(cid, op)| (op, cid))
            .collect();
        tearleads_core::canonical::sort_stable_by(&mut targets, |a, b| {
            compare_canonical_strings(&a.1, &b.1)
        });
        let mut blocked_by_local_target = target_ctr.server_created_at.is_none();
        if !blocked_by_local_target {
            for (op, cid) in &targets {
                if op.is_wanted()
                    && get_container(tx, cid)?.is_some_and(|c| c.server_created_at.is_none())
                {
                    blocked_by_local_target = true;
                    break;
                }
            }
        }
        let old_intent_id = existing_intent
            .as_ref()
            .map_or_else(|| next_intent_id.clone(), |p| p.id.clone());
        let created_at = existing_intent
            .as_ref()
            .map_or_else(|| timestamp_iso.to_owned(), |p| p.created_at.clone());
        write_document_placement_intent(
            tx,
            DocumentPlacementIntentWrite {
                intent_id: &next_intent_id,
                old_intent_id: &old_intent_id,
                intent_type: "document.link",
                server_doc_id: expected_doc_id,
                local_id: &row.local_id,
                target_container_id: folder_id,
                source_container_id: None,
                replace_linked_containers: false,
                blocked_by_local_target,
                created_at,
                now_iso: timestamp_iso,
                targets: &targets,
            },
        )?;
        Ok(())
    })?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn ensure_local_primary_document_metadata<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder_id: &str,
    doc_row: &DocumentRecord,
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
    if doc_row.document_id.is_some() {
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
        return Ok(());
    }
    if !can_write_effective_access_level(&container.effective_access_level)
        || doc_row.snapshot_end_version.is_empty()
    {
        return Ok(());
    }
    let mut mutate = |m: &loro::LoroMap| -> Result<bool, crate::editing::EditingError> {
        m.insert("primaryDocumentId", primary_doc_id)
            .map_err(crate::crdt::EngineCrdtError::from)?;
        Ok(true)
    };
    let _ = persist_container_metadata_edit(
        storage,
        &mut rng,
        &MetadataEditSpec {
            container: &container,
            writer: &writer,
            claim_signer: None,
            now_iso: timestamp_iso,
            savepoint_name: "seed_set_primary_doc",
            sync_projection_fields: false,
        },
        &mut mutate,
    )
    .map_err(|err| {
        SeedError::InvalidSpec(format!("set_container_primary_document failed: {err}"))
    })?;
    Ok(())
}
