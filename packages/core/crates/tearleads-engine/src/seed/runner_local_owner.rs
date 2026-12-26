//! Local/browser owner self-contact seeding and pre-existing `"You"`
//! self-contact merge (`self_contact_v1_<fingerprint>`).

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, list_attachment_blob_projections,
    upsert_attachment_blob_projection, upsert_pending_attachment,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    append_history_updates, save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::{list_document_attachments, read_seed_tag};
use crate::crdt::{
    encode_base64, encode_version_vector, export_full_history_snapshot, export_updates_since,
    get_import_blob_metadata,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::attachments::seed_file_key;
use crate::sync::document_write::random_uuid_v4;
use crate::sync::resolve_record_writer;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::SeedError;
use super::deterministic::{derive_stable_document_id, seed_local_id};
use super::documents::{
    PreparedAttachment, SeedDocument, continuity_seed_tag, owner_seed_document,
    prepare_continuity_attachments, with_continuity_avatar,
};
use super::owner_merge::{
    OWNER_SEEDED_SLOTS_KEY, apply_owner_merge_to_loro_doc, read_owner_seeded_set,
};
use super::runner::{SeedContinuityLocalInput, SeedContinuityLocalReport};
use super::runner_local_docs::seed_one_document_local;
use super::runner_local_v9::{SeedDeterministicRng, effective_runtime_seed};
use super::spec::{LoadedContinuityAssets, SeedAssetSource};

/// Seeds `spec.owner` locally into Contacts, merging into a pre-existing
/// app-bootstrapped `"You"` self-contact (`self_contact_v1_<fingerprint>`)
/// instead of skipping it untouched.
#[allow(clippy::too_many_arguments)]
pub(super) fn seed_owner_self_contact_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    contacts_container_id: &str,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    doc_ids_by_symbolic_id: &mut StringMap<String>,
    input: &SeedContinuityLocalInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityLocalReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let Some(owner_doc) = owner_seed_document(
        &assets.spec,
        Some(input.writer_user_id),
        input.owner_encapsulation_public_key_b64,
    ) else {
        return Ok(());
    };
    let owner_local_id = match input.owner_self_contact_local_id {
        Some(explicit) => explicit.to_owned(),
        None => seed_local_id(
            input.signing_private_key,
            input.root_id,
            &assets.dataset_sha256,
            &owner_doc.key,
        )?,
    };
    let owner_doc_id = derive_stable_document_id(&owner_local_id);
    let maybe_doc_id = match get_document(storage, "documents", &owner_local_id)? {
        Some(existing)
            if matches!(
                existing.sync_failure,
                DocumentSyncFailure::RemotelyPurged { .. }
            ) =>
        {
            report.documents_skipped_purged += 1;
            None
        }
        Some(existing) => {
            let prepared = prepare_continuity_attachments(
                &owner_local_id,
                &owner_doc,
                &assets.manifest_entries,
                asset_source,
            )?;
            let doc_with_avatar = with_continuity_avatar(&owner_doc, &prepared);
            let seed_tag = continuity_seed_tag(&doc_with_avatar, &prepared);
            let written = merge_existing_owner_self_contact_local(
                storage,
                blob_store,
                &existing,
                &owner_local_id,
                contacts_container_id,
                input.organization_id,
                &doc_with_avatar,
                &prepared,
                &seed_tag,
                input.signing_private_key,
                input.writer_user_id,
                input.runtime_peer_seed,
                timestamp_iso,
            )?;
            report.documents_skipped_existing += 1;
            report.attachments_written += written;
            Some(existing.document_id.unwrap_or(owner_doc_id))
        }
        None => seed_one_document_local(
            storage,
            blob_store,
            asset_source,
            assets,
            &owner_doc,
            Some(&owner_local_id),
            contacts_container_id,
            reference_date,
            resolve_assignee,
            input,
            timestamp_iso,
            report,
        )?
        .map(|(_, doc_id)| doc_id),
    };
    if let Some(doc_id) = maybe_doc_id
        && let Some(ref sym_id) = owner_doc.id
    {
        doc_ids_by_symbolic_id.insert(sym_id.clone(), doc_id);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn merge_existing_owner_self_contact_local<S, B>(
    storage: &mut S,
    blob_store: &mut B,
    existing: &DocumentRecord,
    local_id: &str,
    contacts_container_id: &str,
    organization_id: &str,
    doc_with_avatar: &SeedDocument,
    prepared: &[PreparedAttachment],
    seed_tag: &str,
    signing_private_key: &[u8],
    writer_user_id: &str,
    runtime_peer_seed: Option<&str>,
    timestamp_iso: &str,
) -> Result<usize, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    let rt_seed = effective_runtime_seed(runtime_peer_seed, signing_private_key, writer_user_id);
    let mut rng = SeedDeterministicRng::new(
        signing_private_key,
        "owner-self-merge",
        local_id,
        timestamp_iso,
    );
    let writer = resolve_record_writer(
        storage,
        &mut rng,
        "documents",
        local_id,
        &rt_seed,
        Some(writer_user_id),
    )?;
    let recon = reconstruct_document_from_storage(storage, "documents", local_id, writer.peer_id)?;
    let tag_matches = read_seed_tag(&recon.doc).as_deref() == Some(seed_tag);
    let doc_slots: StringSet = list_document_attachments(&recon.doc)
        .into_iter()
        .map(|a| a.slot_id)
        .collect();
    let seeded_slots = read_owner_seeded_set(&recon.doc, OWNER_SEEDED_SLOTS_KEY);
    let existing_projections = list_attachment_blob_projections(storage, local_id)?;
    let held_slots: StringSet = existing_projections
        .iter()
        .map(|r| r.slot_id.clone())
        .collect();
    let detached_slots: StringSet = existing_projections
        .iter()
        .filter(|r| r.detached_at.is_some())
        .map(|r| r.slot_id.clone())
        .collect();
    let (blob_records, newly_written_keys) = write_missing_owner_blobs(
        blob_store,
        local_id,
        prepared,
        &held_slots,
        &seeded_slots,
        &doc_slots,
        tag_matches,
        timestamp_iso,
    )?;
    if tag_matches && blob_records.is_empty() {
        return Ok(0);
    }

    let before_vv = encode_version_vector(&recon.doc);
    if !tag_matches {
        apply_owner_merge_to_loro_doc(
            &recon.doc,
            doc_with_avatar,
            prepared,
            &detached_slots,
            seed_tag,
            local_id,
            signing_private_key,
            writer_user_id,
            timestamp_iso,
        )?;
        recon.doc.commit();
    }
    let delta_bytes = export_updates_since(&recon.doc, Some(&before_vv))?;
    let snapshot = export_full_history_snapshot(&recon.doc)?;
    let end_vv = encode_version_vector(&recon.doc);
    let update_id = random_uuid_v4(&mut rng)?;
    let expected_rev = recon.checkpoint.as_ref().map(|c| c.revision.as_str());
    let next_rev = expected_rev.map_or_else(
        || "seed-owner-merge".to_owned(),
        |p| format!("{p}+owner-seed"),
    );
    let queued_row = build_queued_owner_delta(&delta_bytes, update_id, local_id, timestamp_iso)?;
    let persist_res = persist_owner_merge_local(
        storage,
        existing,
        local_id,
        contacts_container_id,
        organization_id,
        &recon.doc,
        &snapshot,
        &end_vv,
        expected_rev,
        &next_rev,
        queued_row.as_ref(),
        &blob_records,
        timestamp_iso,
    );
    if let Err(err) = persist_res {
        for key in newly_written_keys.iter().rev() {
            let _ = blob_store.delete_blob(key);
        }
        return Err(err);
    }
    Ok(blob_records.len())
}

fn build_queued_owner_delta(
    delta_bytes: &[u8],
    update_id: String,
    local_id: &str,
    timestamp_iso: &str,
) -> Result<Option<DocumentHistoryUpdate>, SeedError> {
    if delta_bytes.is_empty() {
        return Ok(None);
    }
    let delta_meta = get_import_blob_metadata(delta_bytes)?;
    Ok(Some(DocumentHistoryUpdate {
        id: format!("local:{update_id}"),
        app_kind: "documents".to_owned(),
        local_id: local_id.to_owned(),
        update_data: encode_base64(delta_bytes),
        created_at: timestamp_iso.to_owned(),
        state: HistoryUpdateState::QueuedLocal {
            update_id,
            partial: Some(PartialVersionRange {
                start_version_vector: delta_meta.partial_start_version_vector,
                end_version_vector: delta_meta.partial_end_version_vector,
            }),
            rekey_count: 0,
        },
    }))
}

#[allow(clippy::too_many_arguments)]
fn persist_owner_merge_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    existing: &DocumentRecord,
    local_id: &str,
    contacts_container_id: &str,
    organization_id: &str,
    doc: &loro::LoroDoc,
    snapshot: &[u8],
    end_vv: &str,
    expected_rev: Option<&str>,
    next_rev: &str,
    queued_row: Option<&DocumentHistoryUpdate>,
    blob_records: &[(AttachmentBlobProjectionRecord, &PreparedAttachment)],
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let doc_id_owned = existing.document_id.clone();
    run_in_savepoint(storage, "seed_merge_owner_self_contact", |tx| {
        if let Some(row) = queued_row {
            let saved = save_history_checkpoint_cas(
                tx,
                &DocumentHistoryCheckpoint {
                    app_kind: "documents".to_owned(),
                    local_id: local_id.to_owned(),
                    snapshot: encode_base64(snapshot),
                    end_version_vector: end_vv.to_owned(),
                    revision: next_rev.to_owned(),
                    updated_at: timestamp_iso.to_owned(),
                },
                expected_rev,
            )?;
            if !saved {
                return Err(RepoError::Conflict(format!(
                    "history checkpoint CAS conflict merging owner self-contact {local_id}"
                )));
            }
            append_history_updates(tx, std::slice::from_ref(row))?;
            let mut next_row = existing.clone();
            end_vv.clone_into(&mut next_row.snapshot_end_version);
            next_row.pending_base_version = Some(end_vv.to_owned());
            timestamp_iso.clone_into(&mut next_row.updated_at);
            upsert_document(tx, &next_row)?;
        }
        for (blob_rec, att) in blob_records {
            upsert_attachment_blob_projection(tx, blob_rec)?;
            // Queue pending uploads for both synced and unsynced pre-existing
            // self-contacts so photos upload as soon as the contact syncs.
            upsert_pending_attachment(
                tx,
                &PendingAttachmentRecord {
                    local_id: local_id.to_owned(),
                    slot_id: att.intent.slot_id.clone(),
                    name: att.intent.name.clone(),
                    mime_type: att.intent.mime_type.clone(),
                    storage_key: blob_rec.storage_key.clone(),
                    byte_length: blob_rec.byte_length,
                    content_sha256: blob_rec.content_sha256.clone(),
                    created_at: timestamp_iso.to_owned(),
                    requeued: false,
                    upload: None,
                },
            )?;
        }
        let _ = materialize_document_projections(
            tx,
            doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: doc_id_owned.as_deref(),
                container_id: Some(contacts_container_id),
                organization_id: Some(organization_id),
                icon: None,
                updated_at: timestamp_iso,
            },
        )?;
        Ok(())
    })?;
    Ok(())
}

type OwnerBlobWriteResult<'a> = (
    Vec<(AttachmentBlobProjectionRecord, &'a PreparedAttachment)>,
    Vec<String>,
);

#[allow(clippy::too_many_arguments)]
fn write_missing_owner_blobs<'a, B>(
    blob_store: &mut B,
    local_id: &str,
    prepared: &'a [PreparedAttachment],
    held_slots: &StringSet,
    seeded_slots: &StringSet,
    doc_slots: &StringSet,
    tag_matches: bool,
    timestamp_iso: &str,
) -> Result<OwnerBlobWriteResult<'a>, SeedError>
where
    B: BlobStorePort + ?Sized,
{
    let mut records = Vec::new();
    let mut newly_written_keys: Vec<String> = Vec::new();
    for att in prepared {
        let slot = att.intent.slot_id.as_str();
        if held_slots.contains(slot) {
            continue;
        }
        // Skip slots previously seeded and later removed from the synced doc
        // (detected via synced `seededOwnerSlots`, or via `doc_slots` when
        // `seedTag` already matches on a second device without local markers).
        if !doc_slots.contains(slot) && (tag_matches || seeded_slots.contains(slot)) {
            continue;
        }
        let storage_key = seed_file_key(&att.intent.content_sha256);
        let existed = blob_store.open_byte_source(&storage_key)?.is_some();
        if let Err(err) = blob_store.write_blob(&storage_key, &att.bytes) {
            for key in newly_written_keys.iter().rev() {
                let _ = blob_store.delete_blob(key);
            }
            return Err(SeedError::Blob(err));
        }
        if !existed {
            newly_written_keys.push(storage_key.clone());
        }
        records.push((
            AttachmentBlobProjectionRecord {
                local_id: local_id.to_owned(),
                slot_id: att.intent.slot_id.clone(),
                blob_id: None,
                storage_key,
                mime_type: att.intent.mime_type.clone(),
                byte_length: i64::try_from(att.intent.byte_length).unwrap_or(i64::MAX),
                content_sha256: att.intent.content_sha256.clone(),
                updated_at: timestamp_iso.to_owned(),
                detached_at: None,
            },
            att,
        ));
    }
    Ok((records, newly_written_keys))
}
