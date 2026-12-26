//! Online owner self-contact seeding (`spec.owner`) supporting both fresh
//! accounts and accounts where app system bootstrap already created a `"You"`
//! self-contact at `self_contact_v1_<fingerprint>`.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, find_document_by_server_id, get_document, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    append_history_updates, list_queued_history_updates, save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::read_seed_tag;
use crate::crdt::{
    derive_peer_id, encode_base64, encode_version_vector, export_full_history_snapshot,
    export_updates_since, get_import_blob_metadata,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::SyncError;
use crate::sync::document_push::{DocumentPushOutcome, random_uuid_v4};
use crate::sync::document_stale_heal::{
    fetch_single_document_projection, push_queued_document_updates_with_heal,
};
use crate::sync::http::SyncHttpClient;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::SeedError;
use super::container_metadata_pull::pull_and_apply_verified_doc_pages;
use super::container_metadata_retry::build_frontier_from_doc_projection;
use super::deterministic::{derive_stable_document_id, seed_local_id};
use super::documents::{
    PreparedAttachment, SeedDocument, continuity_seed_tag, owner_seed_document,
    prepare_continuity_attachments, with_continuity_avatar,
};
use super::runner_local_owner::apply_owner_merge_to_loro_doc;
use super::runner_online::{SeedContinuityOnlineInput, SeedContinuityOnlineReport};
use super::runner_online_attachments::resume_existing_doc_vacant_attachments;
use super::runner_online_docs::seed_one_document_online;
use super::spec::{LoadedContinuityAssets, SeedAssetSource};

#[allow(clippy::too_many_arguments)]
pub(super) fn seed_owner_contact_online<S, B, H, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    assets: &LoadedContinuityAssets,
    owner_user_id: &str,
    contacts_container_id: &str,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityOnlineReport,
    on_progress: &mut dyn FnMut(&str),
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let Some(owner_doc) = owner_seed_document(
        &assets.spec,
        Some(owner_user_id),
        input.owner_encapsulation_public_key_b64,
    ) else {
        return Ok(());
    };
    on_progress("seed owner self-contact");
    let preferred_local_id = match input.owner_self_contact_local_id {
        Some(explicit) => explicit.to_owned(),
        None => seed_local_id(
            input.signing_private_key,
            input.root_id,
            &assets.dataset_sha256,
            &owner_doc.key,
        )?,
    };
    let document_id = derive_stable_document_id(&preferred_local_id);
    let local_id = find_document_by_server_id(storage, "documents", &document_id)?
        .map_or(preferred_local_id, |doc| doc.local_id);

    let created_before = report.documents_created;
    let purged_before = report.documents_skipped_purged;
    seed_one_document_online(
        storage,
        blob_store,
        sync_client,
        crypto,
        rng,
        asset_source,
        held_citations,
        assets,
        &local_id,
        &owner_doc,
        contacts_container_id,
        input,
        timestamp_iso,
        report,
    )?;
    if report.documents_skipped_purged > purged_before {
        return Ok(());
    }
    if report.documents_created == created_before
        && let Some(existing) = get_document(storage, "documents", &local_id)?
        && !matches!(
            existing.sync_failure,
            DocumentSyncFailure::RemotelyPurged { .. }
        )
    {
        let prepared = prepare_continuity_attachments(
            &local_id,
            &owner_doc,
            &assets.manifest_entries,
            asset_source,
        )?;
        let doc_with_avatar = with_continuity_avatar(&owner_doc, &prepared);
        let seed_tag = continuity_seed_tag(&doc_with_avatar, &prepared);
        merge_existing_owner_self_contact_online(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            asset_source,
            held_citations,
            assets,
            &existing,
            &local_id,
            &document_id,
            contacts_container_id,
            &doc_with_avatar,
            &prepared,
            &seed_tag,
            input,
            timestamp_iso,
            report,
        )?;
    }
    if let Some(ref sym_id) = owner_doc.id {
        report
            .seeded_document_ids_by_symbolic_id
            .insert(sym_id.clone(), document_id);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn merge_existing_owner_self_contact_online<S, B, H, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    assets: &LoadedContinuityAssets,
    existing: &DocumentRecord,
    local_id: &str,
    document_id: &str,
    contacts_container_id: &str,
    doc_with_avatar: &SeedDocument,
    prepared: &[PreparedAttachment],
    seed_tag: &str,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityOnlineReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|e| SeedError::Sync(SyncError::Protocol(e.to_string())))?;
    let peer_id = derive_peer_id(&peer_seed);
    // Pull any unpulled remote edits from other devices before deciding which
    // owner fields are blank or `"You"`, so seed values never clobber newer edits.
    let doc_projection = pull_owner_remote_updates(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        local_id,
        document_id,
        input,
    )?;
    let recon = reconstruct_document_from_storage(storage, "documents", local_id, peer_id)?;
    let mut has_queued = !list_queued_history_updates(storage, "documents", local_id)?.is_empty();
    if read_seed_tag(&recon.doc).as_deref() != Some(seed_tag) {
        let before_vv = encode_version_vector(&recon.doc);
        apply_owner_merge_to_loro_doc(
            &recon.doc,
            doc_with_avatar,
            prepared,
            seed_tag,
            local_id,
            input.signing_private_key,
            &input.mutation_ctx.author.signer_user_id,
            timestamp_iso,
        )?;
        recon.doc.commit();
        let delta_bytes = export_updates_since(&recon.doc, Some(&before_vv))?;
        if !delta_bytes.is_empty() {
            let delta_meta = get_import_blob_metadata(&delta_bytes)?;
            let update_id = random_uuid_v4(rng)?;
            append_history_updates(
                storage,
                &[DocumentHistoryUpdate {
                    id: format!("local:{update_id}"),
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
                }],
            )?;
            has_queued = true;
        }
    }
    if has_queued {
        push_and_persist_owner_merge_online(
            storage,
            sync_client,
            crypto,
            rng,
            held_citations,
            existing,
            local_id,
            document_id,
            contacts_container_id,
            doc_projection,
            &recon.doc,
            recon.checkpoint.as_ref().map(|c| c.revision.as_str()),
            peer_id,
            input,
            timestamp_iso,
        )?;
    }
    if !prepared.is_empty()
        && let Some(refreshed) = get_document(storage, "documents", local_id)?
    {
        report.attachments_uploaded += resume_existing_doc_vacant_attachments(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            asset_source,
            assets,
            doc_with_avatar,
            &refreshed,
            document_id,
            local_id,
            contacts_container_id,
            input,
            timestamp_iso,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn push_and_persist_owner_merge_online<S, H, C, R, K>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    existing: &DocumentRecord,
    local_id: &str,
    document_id: &str,
    contacts_container_id: &str,
    doc_projection: serde_json::Value,
    doc: &loro::LoroDoc,
    expected_rev: Option<&str>,
    peer_id: u64,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let end_vv = encode_version_vector(doc);
    let manifest_hash = doc_projection
        .pointer("/documentManifest/manifestHash")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    let base_frontier =
        build_frontier_from_doc_projection(document_id, &doc_projection, Some(end_vv.clone()))?;
    let pushed = push_queued_document_updates_with_heal(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        "documents",
        local_id,
        document_id,
        doc_projection,
        &base_frontier,
        0,
        &input.mutation_ctx,
        &mut input.known_keks,
    )?;
    let had_remote_updates = match pushed.outcome {
        DocumentPushOutcome::Synced {
            settled_count,
            response,
            ..
        } if settled_count >= 1 => !response.updates.is_empty(),
        other => {
            return Err(SeedError::Sync(SyncError::Protocol(format!(
                "failed to push merged owner self-contact update for {document_id}: {}",
                other.kind_name()
            ))));
        }
    };
    if !list_queued_history_updates(storage, "documents", local_id)?.is_empty() {
        return Err(SeedError::Sync(SyncError::Protocol(format!(
            "merged owner self-contact update still queued after push for {document_id}"
        ))));
    }
    // If another device concurrently pushed updates that came back in the sync
    // response, pull and verify them so the persisted checkpoint and projections
    // include the remote edits rather than leaving the UI stale.
    let pulled_recon = if had_remote_updates {
        let _ = pull_owner_remote_updates(
            storage,
            sync_client,
            crypto,
            rng,
            held_citations,
            local_id,
            document_id,
            input,
        )?;
        Some(reconstruct_document_from_storage(
            storage,
            "documents",
            local_id,
            peer_id,
        )?)
    } else {
        None
    };
    let (final_doc, final_expected_rev) = match pulled_recon.as_ref() {
        Some(recon) => (
            &recon.doc,
            recon.checkpoint.as_ref().map(|c| c.revision.as_str()),
        ),
        None => (doc, expected_rev),
    };
    persist_owner_merge_online(
        storage,
        existing,
        local_id,
        document_id,
        contacts_container_id,
        input.organization_id,
        final_doc,
        final_expected_rev,
        manifest_hash.as_deref(),
        timestamp_iso,
    )
}

#[allow(clippy::too_many_arguments)]
fn pull_owner_remote_updates<S, H, C, R, K>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    local_id: &str,
    document_id: &str,
    input: &mut SeedContinuityOnlineInput<'_>,
) -> Result<serde_json::Value, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let doc_projection = fetch_single_document_projection(
        storage,
        sync_client,
        held_citations,
        document_id,
        &input.mutation_ctx,
    )?;
    let _ = pull_and_apply_verified_doc_pages(
        storage,
        sync_client,
        crypto,
        rng,
        "documents",
        local_id,
        document_id,
        None,
        &doc_projection,
        &input.mutation_ctx,
        &mut input.known_keks,
    )?;
    Ok(doc_projection)
}

#[allow(clippy::too_many_arguments)]
fn persist_owner_merge_online<S: StoragePort + ?Sized>(
    storage: &mut S,
    existing: &DocumentRecord,
    local_id: &str,
    document_id: &str,
    contacts_container_id: &str,
    organization_id: &str,
    doc: &loro::LoroDoc,
    expected_rev: Option<&str>,
    manifest_hash: Option<&str>,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let snapshot_b64 = encode_base64(&export_full_history_snapshot(doc)?);
    let end_vv = encode_version_vector(doc);
    let next_rev = match expected_rev {
        Some(prev) => format!("{prev}+owner-seed"),
        None => "seed-owner-merge".to_owned(),
    };
    run_in_savepoint(storage, "seed_persist_owner_merge_online", |tx| {
        let saved = save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                snapshot: snapshot_b64.clone(),
                end_version_vector: end_vv.clone(),
                revision: next_rev.clone(),
                updated_at: timestamp_iso.to_owned(),
            },
            expected_rev,
        )?;
        if !saved {
            return Err(RepoError::Conflict(format!(
                "checkpoint CAS conflict persisting merged owner self-contact {local_id}"
            )));
        }
        // Re-read the row inside the savepoint so `committed_version` and
        // `last_commit_lsn` stored by `settle_push_success` are preserved.
        let mut next_row =
            get_document(tx, "documents", local_id)?.unwrap_or_else(|| existing.clone());
        next_row.snapshot_end_version.clone_from(&end_vv);
        next_row.pending_base_version = Some(end_vv.clone());
        if let Some(mh) = manifest_hash {
            next_row.access_state_hash = Some(mh.to_owned());
        }
        timestamp_iso.clone_into(&mut next_row.updated_at);
        upsert_document(tx, &next_row)?;
        let _ = materialize_document_projections(
            tx,
            doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: Some(document_id),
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
