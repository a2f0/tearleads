//! Local/browser owner self-contact seeding and pre-existing `"You"`
//! self-contact merge (`self_contact_v1_<fingerprint>`).

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, list_attachment_blob_projections,
    upsert_attachment_blob_projection, upsert_pending_attachment,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, find_document_by_server_id, get_document, upsert_document,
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
use crate::editing::resolve_export_base_version;
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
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
    apply_owner_merge_to_loro_doc, eligible_owner_blob_slots, write_missing_owner_blobs,
};
use super::runner::{SeedContinuityLocalInput, SeedContinuityLocalReport};
use super::runner_local_docs::seed_one_document_local;
use super::runner_local_links::SeededDocRef;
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
    doc_refs_by_symbolic_id: &mut StringMap<SeededDocRef>,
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
    let preferred_local_id = match input.owner_self_contact_local_id {
        Some(explicit) => explicit.to_owned(),
        None => seed_local_id(
            input.signing_private_key,
            input.root_id,
            &assets.dataset_sha256,
            &owner_doc.key,
        )?,
    };
    let owner_doc_id = derive_stable_document_id(&preferred_local_id);
    // Recovered / second devices store listed remote documents keyed by UUID (`document_id`);
    // prefer server-ID lookup so we never create a duplicate row alongside the user's contact.
    let existing_opt = match find_document_by_server_id(storage, "documents", &owner_doc_id)? {
        Some(doc) => Some(doc),
        None => get_document(storage, "documents", &preferred_local_id)?,
    };
    let maybe_doc_id = match existing_opt {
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
                &preferred_local_id,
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
                &existing.local_id,
                &preferred_local_id,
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
            Some(SeededDocRef {
                local_id: existing.local_id,
                expected_document_id: existing.document_id.unwrap_or(owner_doc_id),
            })
        }
        None => seed_one_document_local(
            storage,
            blob_store,
            asset_source,
            assets,
            &owner_doc,
            Some(&preferred_local_id),
            contacts_container_id,
            reference_date,
            resolve_assignee,
            input,
            timestamp_iso,
            report,
        )?
        .map(|(local_id, expected_document_id)| SeededDocRef {
            local_id,
            expected_document_id,
        }),
    };
    if let Some(doc_ref) = maybe_doc_id
        && let Some(ref sym_id) = owner_doc.id
    {
        doc_refs_by_symbolic_id.insert(sym_id.clone(), doc_ref);
    }
    Ok(())
}

/// Matches `step_doc_seed_reconcile`'s unsynced predicate so a document
/// adopted via `409` (`document_id: Some`, `last_commit_lsn: None`,
/// `committed_version: None`) keeps `seed-owner:` tagging and its pre-merge
/// checkpoint intact until its first successful sync completes.
fn is_never_synced_document(existing: &DocumentRecord) -> bool {
    existing.last_commit_lsn.is_none() && existing.committed_version.is_none()
}

#[allow(clippy::too_many_arguments)]
fn merge_existing_owner_self_contact_local<S, B>(
    storage: &mut S,
    blob_store: &mut B,
    existing: &DocumentRecord,
    local_id: &str,
    canonical_seed_id: &str,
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
    let rng_salt = format!("{timestamp_iso}:{seed_tag}:{rt_seed}");
    let mut rng =
        SeedDeterministicRng::new(signing_private_key, "owner-self-merge", local_id, &rng_salt);
    let writer = resolve_record_writer(
        storage,
        &mut rng,
        "documents",
        local_id,
        &rt_seed,
        Some(writer_user_id),
    )?;
    let recon = reconstruct_document_from_storage(storage, "documents", local_id, writer.peer_id)?;
    // Skip listed remote contacts whose content has not downloaded yet so we
    // never queue fixture values against an empty CRDT and overwrite remote edits.
    if recon.checkpoint.is_none() && recon.tail_rows.is_empty() {
        return Ok(0);
    }
    let never_synced = is_never_synced_document(existing);
    let tag_matches = read_seed_tag(&recon.doc).as_deref() == Some(seed_tag);
    // A synced self-contact whose seedTag already matches needs no local merge
    // or re-upload; any unhydrated server blobs are fetched by normal hydration.
    if tag_matches && existing.document_id.is_some() {
        return Ok(0);
    }
    let slots_before = collect_attachment_slot_ids(&recon.doc);
    let (held_slots, detached_slots) = collect_projection_slot_sets(storage, local_id)?;

    let pre_merge_vv = encode_version_vector(&recon.doc);
    let export_base_vv = if never_synced {
        resolve_export_base_version(existing, &recon.doc)?
    } else {
        pre_merge_vv.clone()
    };
    let mut queued_rows = Vec::new();
    if never_synced && export_base_vv != pre_merge_vv {
        push_owner_delta(
            &mut queued_rows,
            &mut rng,
            "local",
            &recon.doc,
            &export_base_vv,
            local_id,
            timestamp_iso,
        )?;
    }
    if !tag_matches {
        apply_owner_merge_to_loro_doc(
            &recon.doc,
            doc_with_avatar,
            prepared,
            &detached_slots,
            seed_tag,
            canonical_seed_id,
            signing_private_key,
            writer_user_id,
            timestamp_iso,
        )?;
        recon.doc.commit();
    }
    finish_owner_merge_local(
        storage,
        blob_store,
        existing,
        local_id,
        contacts_container_id,
        organization_id,
        &recon,
        &slots_before,
        &held_slots,
        prepared,
        &pre_merge_vv,
        &mut queued_rows,
        &mut rng,
        timestamp_iso,
    )
}

#[allow(clippy::too_many_arguments)]
fn finish_owner_merge_local<S, B>(
    storage: &mut S,
    blob_store: &mut B,
    existing: &DocumentRecord,
    local_id: &str,
    contacts_container_id: &str,
    organization_id: &str,
    recon: &crate::sync::tail_settlement::ReconstructedDocumentHistory,
    slots_before: &StringSet,
    held_slots: &StringSet,
    prepared: &[PreparedAttachment],
    pre_merge_vv: &str,
    queued_rows: &mut Vec<DocumentHistoryUpdate>,
    rng: &mut SeedDeterministicRng,
    timestamp_iso: &str,
) -> Result<usize, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    let never_synced = is_never_synced_document(existing);
    let end_vv = encode_version_vector(&recon.doc);
    let eligible_slots = eligible_owner_blob_slots(
        never_synced,
        slots_before,
        collect_attachment_slot_ids(&recon.doc),
    );
    let (blob_records, newly_written_keys) = write_missing_owner_blobs(
        blob_store,
        local_id,
        prepared,
        held_slots,
        &eligible_slots,
        timestamp_iso,
    )?;
    if pre_merge_vv != end_vv {
        let prefix = if never_synced { "seed-owner" } else { "local" };
        push_owner_delta(
            queued_rows,
            rng,
            prefix,
            &recon.doc,
            pre_merge_vv,
            local_id,
            timestamp_iso,
        )?;
    }
    if queued_rows.is_empty() && blob_records.is_empty() {
        return Ok(0);
    }
    let snapshot = if never_synced {
        Vec::new()
    } else {
        export_full_history_snapshot(&recon.doc)?
    };
    let expected_rev = recon.checkpoint.as_ref().map(|c| c.revision.as_str());
    let next_rev = expected_rev.map_or_else(
        || "seed-owner-merge".to_owned(),
        |p| format!("{p}+owner-seed"),
    );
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
        queued_rows,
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

fn collect_attachment_slot_ids(doc: &loro::LoroDoc) -> StringSet {
    list_document_attachments(doc)
        .into_iter()
        .map(|a| a.slot_id)
        .collect()
}

fn collect_projection_slot_sets<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(StringSet, StringSet), SeedError> {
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
    Ok((held_slots, detached_slots))
}

#[allow(clippy::too_many_arguments)]
fn push_owner_delta(
    out: &mut Vec<DocumentHistoryUpdate>,
    rng: &mut SeedDeterministicRng,
    id_prefix: &str,
    doc: &loro::LoroDoc,
    from_vv: &str,
    local_id: &str,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let delta_bytes = export_updates_since(doc, Some(from_vv))?;
    if delta_bytes.is_empty() {
        return Ok(());
    }
    let update_id = random_uuid_v4(rng)?;
    let delta_meta = get_import_blob_metadata(&delta_bytes)?;
    out.push(DocumentHistoryUpdate {
        id: format!("{id_prefix}:{update_id}"),
        app_kind: "documents".to_owned(),
        local_id: local_id.to_owned(),
        update_data: encode_base64(&delta_bytes),
        created_at: timestamp_iso.to_owned(),
        state: HistoryUpdateState::QueuedLocal {
            update_id,
            partial: Some(PartialVersionRange {
                start_version_vector: delta_meta.partial_start_version_vector,
                end_version_vector: delta_meta.partial_end_version_vector,
            }),
            rekey_count: 0,
        },
    });
    Ok(())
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
    queued_rows: &[DocumentHistoryUpdate],
    blob_records: &[(AttachmentBlobProjectionRecord, &PreparedAttachment)],
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let doc_id_owned = existing.document_id.clone();
    let never_synced = is_never_synced_document(existing);
    run_in_savepoint(storage, "seed_merge_owner_self_contact", |tx| {
        if !queued_rows.is_empty() {
            if !never_synced {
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
            }
            let mut next_row = existing.clone();
            end_vv.clone_into(&mut next_row.snapshot_end_version);
            next_row.pending_base_version = Some(end_vv.to_owned());
            timestamp_iso.clone_into(&mut next_row.updated_at);
            upsert_document(tx, &next_row)?;
        }
        for (blob_rec, _) in blob_records {
            upsert_attachment_blob_projection(tx, blob_rec)?;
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
        if !queued_rows.is_empty() {
            append_history_updates(tx, queued_rows)?;
        }
        for (blob_rec, att) in blob_records {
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
        Ok(())
    })?;
    Ok(())
}
