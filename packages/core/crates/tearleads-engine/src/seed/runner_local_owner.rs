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
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, append_history_updates,
    save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::{list_document_attachments, read_seed_tag};
use crate::crdt::{
    encode_base64, encode_version_vector, export_full_history_snapshot, export_updates_since,
};
use crate::editing::resolve_export_base_version;
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::resolve_record_writer;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::SeedError;
use super::deterministic::{derive_stable_document_id, seed_local_id};
use super::documents::{
    PreparedAttachment, SeedDocument, continuity_seed_tag, owner_seed_document,
    prepare_continuity_attachments, with_continuity_avatar,
};
use super::owner_merge::{
    OwnerMergeAuthor, apply_owner_merge_to_loro_doc, eligible_owner_blob_slots,
    write_missing_owner_blobs,
};
use super::runner::{
    LocalSeedPorts, LocalSeedRun, SeedContinuityLocalInput, SeedContinuityLocalReport,
};
use super::runner_local_docs::seed_one_document_local;
use super::runner_local_links::encode_seeded_doc_ref;
use super::runner_local_v9::{SeedDeterministicRng, effective_runtime_seed};
use super::spec::SeedAssetSource;

struct PreparedOwnerSeed<'a> {
    canonical_seed_id: &'a str,
    doc_with_avatar: &'a SeedDocument,
    prepared: &'a [PreparedAttachment],
    seed_tag: &'a str,
}

/// Seeds `spec.owner` locally into Contacts, merging into a pre-existing
/// app-bootstrapped `"You"` self-contact (`self_contact_v1_<fingerprint>`)
/// instead of skipping it untouched.
pub(super) fn seed_owner_self_contact_local<S, B, A>(
    ports: &mut LocalSeedPorts<'_, S, B, A>,
    run: &LocalSeedRun<'_>,
    contacts_container_id: &str,
    doc_refs_by_symbolic_id: &mut StringMap<String>,
    report: &mut SeedContinuityLocalReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let input = run.input;
    let Some(owner_doc) = owner_seed_document(
        &run.assets.spec,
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
            &run.assets.dataset_sha256,
            &owner_doc.key,
        )?,
    };
    let owner_doc_id = derive_stable_document_id(&preferred_local_id);
    // Recovered / second devices store listed remote documents keyed by UUID (`document_id`);
    // prefer server-ID lookup so we never create a duplicate row alongside the user's contact.
    let existing_opt = match find_document_by_server_id(ports.storage, "documents", &owner_doc_id)?
    {
        Some(doc) => Some(doc),
        None => get_document(ports.storage, "documents", &preferred_local_id)?,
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
                &run.assets.manifest_entries,
                ports.asset_source,
            )?;
            let doc_with_avatar = with_continuity_avatar(&owner_doc, &prepared);
            let seed_tag = continuity_seed_tag(&doc_with_avatar, &prepared);
            let written = merge_existing_owner_self_contact_local(
                ports.storage,
                ports.blob_store,
                &existing,
                contacts_container_id,
                &PreparedOwnerSeed {
                    canonical_seed_id: &preferred_local_id,
                    doc_with_avatar: &doc_with_avatar,
                    prepared: &prepared,
                    seed_tag: &seed_tag,
                },
                input,
                run.timestamp_iso,
            )?;
            report.documents_skipped_existing += 1;
            report.attachments_written += written;
            Some(encode_seeded_doc_ref(
                &existing.local_id,
                existing.document_id.as_deref().unwrap_or(&owner_doc_id),
            ))
        }
        None => seed_one_document_local(
            ports,
            run,
            &owner_doc,
            Some(&preferred_local_id),
            contacts_container_id,
            report,
        )?
        .map(|(local_id, expected_document_id)| {
            encode_seeded_doc_ref(&local_id, &expected_document_id)
        }),
    };
    if let Some(doc_ref) = maybe_doc_id
        && let Some(ref sym_id) = owner_doc.id
    {
        doc_refs_by_symbolic_id.insert(sym_id.clone(), doc_ref);
    }
    Ok(())
}

struct OwnerMergeTarget<'a> {
    existing: &'a DocumentRecord,
    contacts_container_id: &'a str,
    organization_id: &'a str,
    timestamp_iso: &'a str,
}

fn merge_existing_owner_self_contact_local<S, B>(
    storage: &mut S,
    blob_store: &mut B,
    existing: &DocumentRecord,
    contacts_container_id: &str,
    owner: &PreparedOwnerSeed<'_>,
    input: &SeedContinuityLocalInput<'_>,
    timestamp_iso: &str,
) -> Result<usize, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    let local_id = existing.local_id.as_str();
    let rt_seed = effective_runtime_seed(
        input.runtime_peer_seed,
        input.signing_private_key,
        input.writer_user_id,
    );
    let rng_salt = format!("{timestamp_iso}:{}:{rt_seed}", owner.seed_tag);
    let mut rng = SeedDeterministicRng::new(
        input.signing_private_key,
        "owner-self-merge",
        local_id,
        &rng_salt,
    );
    let writer = resolve_record_writer(
        storage,
        &mut rng,
        "documents",
        local_id,
        &rt_seed,
        Some(input.writer_user_id),
    )?;
    let recon = reconstruct_document_from_storage(storage, "documents", local_id, writer.peer_id)?;
    // Skip listed remote contacts whose content has not downloaded yet so we
    // never queue fixture values against an empty CRDT and overwrite remote edits.
    if recon.checkpoint.is_none() && recon.tail_rows.is_empty() {
        return Ok(0);
    }
    let never_synced = existing.is_never_synced();
    let tag_matches = read_seed_tag(&recon.doc).as_deref() == Some(owner.seed_tag);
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
            None,
            &recon.doc,
            &export_base_vv,
            local_id,
            timestamp_iso,
        )?;
    }
    if !tag_matches {
        apply_owner_merge_to_loro_doc(
            &recon.doc,
            owner.doc_with_avatar,
            owner.prepared,
            &detached_slots,
            owner.seed_tag,
            &OwnerMergeAuthor {
                local_id: owner.canonical_seed_id,
                signing_private_key: input.signing_private_key,
                writer_user_id: input.writer_user_id,
                timestamp_iso,
            },
        )?;
        recon.doc.commit();
    }
    finish_owner_merge_local(
        storage,
        blob_store,
        &OwnerMergeTarget {
            existing,
            contacts_container_id,
            organization_id: input.organization_id,
            timestamp_iso,
        },
        &OwnerMergeFinishState {
            recon: &recon,
            slots_before: &slots_before,
            held_slots: &held_slots,
            prepared: owner.prepared,
            pre_merge_vv: &pre_merge_vv,
        },
        &mut queued_rows,
        &mut rng,
    )
}

struct OwnerMergeFinishState<'a> {
    recon: &'a crate::sync::tail_settlement::ReconstructedDocumentHistory,
    slots_before: &'a StringSet,
    held_slots: &'a StringSet,
    prepared: &'a [PreparedAttachment],
    pre_merge_vv: &'a str,
}

fn finish_owner_merge_local<S, B>(
    storage: &mut S,
    blob_store: &mut B,
    target: &OwnerMergeTarget<'_>,
    state: &OwnerMergeFinishState<'_>,
    queued_rows: &mut Vec<DocumentHistoryUpdate>,
    rng: &mut SeedDeterministicRng,
) -> Result<usize, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    let local_id = target.existing.local_id.as_str();
    let never_synced = target.existing.is_never_synced();
    let end_vv = encode_version_vector(&state.recon.doc);
    let eligible_slots = eligible_owner_blob_slots(
        never_synced,
        state.slots_before,
        collect_attachment_slot_ids(&state.recon.doc),
    );
    let (blob_records, newly_written_keys) = write_missing_owner_blobs(
        blob_store,
        local_id,
        state.prepared,
        state.held_slots,
        &eligible_slots,
        target.timestamp_iso,
    )?;
    if state.pre_merge_vv != end_vv {
        let provenance = never_synced.then_some(super::deterministic::SeedProvenance::OwnerMerge);
        push_owner_delta(
            queued_rows,
            rng,
            provenance,
            &state.recon.doc,
            state.pre_merge_vv,
            local_id,
            target.timestamp_iso,
        )?;
    }
    if queued_rows.is_empty() && blob_records.is_empty() {
        return Ok(0);
    }
    let snapshot = if never_synced {
        Vec::new()
    } else {
        export_full_history_snapshot(&state.recon.doc)?
    };
    let expected_rev = state.recon.checkpoint.as_ref().map(|c| c.revision.as_str());
    let next_rev = expected_rev.map_or_else(
        || "seed-owner-merge".to_owned(),
        |p| format!("{p}+owner-seed"),
    );
    let persist_res = persist_owner_merge_local(
        storage,
        target,
        &state.recon.doc,
        &OwnerPersistSnapshot {
            snapshot: &snapshot,
            end_vv: &end_vv,
            expected_rev,
            next_rev: &next_rev,
        },
        queued_rows,
        &blob_records,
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

fn push_owner_delta(
    out: &mut Vec<DocumentHistoryUpdate>,
    rng: &mut SeedDeterministicRng,
    provenance: Option<super::deterministic::SeedProvenance>,
    doc: &loro::LoroDoc,
    from_vv: &str,
    local_id: &str,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let delta_bytes = export_updates_since(doc, Some(from_vv))?;
    if !delta_bytes.is_empty() {
        out.push(super::document_local_persist::build_queued_history_row(
            rng,
            provenance,
            local_id,
            &delta_bytes,
            timestamp_iso,
        )?);
    }
    Ok(())
}

struct OwnerPersistSnapshot<'a> {
    snapshot: &'a [u8],
    end_vv: &'a str,
    expected_rev: Option<&'a str>,
    next_rev: &'a str,
}

fn persist_owner_merge_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &OwnerMergeTarget<'_>,
    doc: &loro::LoroDoc,
    snap: &OwnerPersistSnapshot<'_>,
    queued_rows: &[DocumentHistoryUpdate],
    blob_records: &[(AttachmentBlobProjectionRecord, &PreparedAttachment)],
) -> Result<(), SeedError> {
    let local_id = target.existing.local_id.as_str();
    let doc_id_owned = target.existing.document_id.clone();
    let never_synced = target.existing.is_never_synced();
    run_in_savepoint(storage, "seed_merge_owner_self_contact", |tx| {
        if !queued_rows.is_empty() {
            if !never_synced {
                let saved = save_history_checkpoint_cas(
                    tx,
                    &DocumentHistoryCheckpoint {
                        app_kind: "documents".to_owned(),
                        local_id: local_id.to_owned(),
                        snapshot: encode_base64(snap.snapshot),
                        end_version_vector: snap.end_vv.to_owned(),
                        revision: snap.next_rev.to_owned(),
                        updated_at: target.timestamp_iso.to_owned(),
                    },
                    snap.expected_rev,
                )?;
                if !saved {
                    return Err(RepoError::Conflict(format!(
                        "history checkpoint CAS conflict merging owner self-contact {local_id}"
                    )));
                }
            }
            let mut next_row = target.existing.clone();
            snap.end_vv.clone_into(&mut next_row.snapshot_end_version);
            next_row.pending_base_version = Some(snap.end_vv.to_owned());
            target.timestamp_iso.clone_into(&mut next_row.updated_at);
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
                container_id: Some(target.contacts_container_id),
                organization_id: Some(target.organization_id),
                icon: None,
                updated_at: target.timestamp_iso,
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
                    created_at: target.timestamp_iso.to_owned(),
                    requeued: false,
                    upload: None,
                },
            )?;
        }
        Ok(())
    })?;
    Ok(())
}
