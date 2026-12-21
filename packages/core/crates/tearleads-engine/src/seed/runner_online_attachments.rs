//! Online vacant seed attachment upload and bind retry loop.

use std::cell::Cell;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, list_attachment_blob_projections, upsert_pending_attachment,
};
use tearleads_client::repos::documents::{DocumentRecord, list_document_container_links};

use crate::blobs::BlobStorePort;
use crate::sync::SyncError;
use crate::sync::attachments::{
    AttachmentAccessMaterial, AttachmentEventSigner, AttachmentUploadInput,
    AttachmentUploadOutcome, MAX_ACCESS_STATE_REFRESHES, VerifiedDocumentBindVersion,
    delete_unnamed_local_file, list_document_attachments, stale_access_exhausted,
    upload_and_bind_document_attachment,
};
use crate::sync::http::SyncHttpClient;
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::documents::{PreparedAttachment, SeedDocument, prepare_continuity_attachments};
use super::held_containers::current_container_projection;
use super::runner_online::SeedContinuityOnlineInput;
use super::runner_online_attachments_reconcile::{
    BindAttemptState, advance_bind_state_after_refusal, bind_exhausted_err,
    build_attachment_access_material, build_initial_bind_state, cleanup_pending,
    load_pending_or_default, make_pending_record, seed_slot_matches_local_doc,
};
use super::spec::{LoadedContinuityAssets, SeedAssetSource};

const MAX_SEED_BIND_DOC_REFRESHES: usize = 4;

#[allow(clippy::too_many_arguments)]
pub(super) fn resume_existing_doc_vacant_attachments<S, B, H, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    doc_spec: &SeedDocument,
    existing: &DocumentRecord,
    existing_doc_id: &str,
    local_id: &str,
    container_id: &str,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
) -> Result<usize, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    if doc_spec.attachments.is_empty() {
        return Ok(0);
    }
    let prepared =
        prepare_continuity_attachments(local_id, doc_spec, &assets.manifest_entries, asset_source)?;
    if prepared.is_empty() {
        return Ok(0);
    }
    let linked = list_document_container_links(storage, existing_doc_id)?;
    let target_container_id = linked
        .iter()
        .find(|cid| input.container_projections.contains_key(cid.as_str()))
        .or_else(|| linked.first())
        .map_or(container_id, String::as_str);
    let doc_manifest_hash = existing.access_state_hash.as_deref().ok_or_else(|| {
        SeedError::InvalidSpec(format!(
            "existing seeded document {local_id} missing access_state_hash"
        ))
    })?;
    upload_vacant_seed_attachments(
        storage,
        blob_store,
        sync_client,
        crypto,
        rng,
        local_id,
        existing_doc_id,
        doc_manifest_hash,
        &existing.snapshot_end_version,
        target_container_id,
        &prepared,
        input,
        timestamp_iso,
        true,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn upload_vacant_seed_attachments<S, B, H, C, R, K>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    local_id: &str,
    document_id: &str,
    document_manifest_hash: &str,
    version_vector: &str,
    container_id: &str,
    prepared: &[PreparedAttachment],
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
    check_remote_bindings: bool,
) -> Result<usize, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let held_slots = collect_held_attachment_slots(
        storage,
        sync_client,
        local_id,
        document_id,
        prepared,
        check_remote_bindings,
    )?;
    if prepared
        .iter()
        .all(|att| held_slots.contains(att.intent.slot_id.as_str()))
    {
        return Ok(0);
    }
    let mut uploaded = 0_usize;
    for att in prepared {
        if held_slots.contains(att.intent.slot_id.as_str())
            || !seed_slot_matches_local_doc(storage, local_id, &att.intent)?
        {
            continue;
        }
        if upload_one_seed_attachment(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            local_id,
            document_id,
            document_manifest_hash,
            version_vector,
            container_id,
            att,
            input,
            timestamp_iso,
        )? {
            uploaded += 1;
        }
    }
    Ok(uploaded)
}

#[allow(clippy::too_many_arguments)]
fn upload_one_seed_attachment<S, B, H, C, R, K>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    local_id: &str,
    document_id: &str,
    document_manifest_hash: &str,
    initial_vv: &str,
    container_id: &str,
    att: &PreparedAttachment,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
) -> Result<bool, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let (container_projection, access) = current_container_access(
        storage,
        sync_client,
        document_id,
        document_manifest_hash,
        container_id,
        input,
    )?;
    let storage_key = format!("pending-{local_id}-{}", att.intent.slot_id);
    blob_store.write_blob(&storage_key, &att.bytes)?;
    let initial_pending = make_pending_record(local_id, att, &storage_key, timestamp_iso);
    if let Err(err) = upsert_pending_attachment(storage, &initial_pending) {
        delete_unnamed_local_file(storage, blob_store, &storage_key);
        return Err(err.into());
    }

    let mut state = build_initial_bind_state(
        storage,
        local_id,
        document_id,
        document_manifest_hash,
        initial_vv,
        access,
    )?;
    let res = run_seed_bind_retry_loop(
        storage,
        blob_store,
        sync_client,
        crypto,
        rng,
        &initial_pending,
        local_id,
        document_id,
        container_id,
        container_projection,
        &att.intent,
        &mut state,
        input,
        timestamp_iso,
    );
    match res {
        Ok(BindRetryOutcome::Finished { uploaded }) => Ok(uploaded),
        Ok(BindRetryOutcome::Abandon) => {
            cleanup_pending(
                storage,
                blob_store,
                local_id,
                &att.intent.slot_id,
                &storage_key,
            );
            Ok(false)
        }
        Err(err) => {
            cleanup_pending(
                storage,
                blob_store,
                local_id,
                &att.intent.slot_id,
                &storage_key,
            );
            Err(err)
        }
    }
}

fn current_container_access<S, H, K>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    document_id: &str,
    document_manifest_hash: &str,
    container_id: &str,
    input: &mut SeedContinuityOnlineInput<'_>,
) -> Result<(Value, AttachmentAccessMaterial), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let projection = current_container_projection(
        storage,
        sync_client,
        &mut HeldProjectionCitations::default(),
        &mut input.container_projections,
        container_id,
        &input.mutation_ctx,
    )?;
    let access = build_attachment_access_material(
        input.organization_id,
        document_id,
        document_manifest_hash,
        container_id,
        &projection,
    )?;
    Ok((projection, access))
}

enum BindRetryOutcome {
    Finished { uploaded: bool },
    Abandon,
}

/// What one attempt to bind an uploaded attachment came to.
enum BindAttempt {
    /// The uploader has nothing left to ask.
    Finished(AttachmentUploadOutcome),
    /// Refused: the document has changed since.
    DocumentChanged,
    /// Refused: the container has changed since.
    AccessStale,
}

#[allow(clippy::too_many_arguments)]
fn run_seed_bind_retry_loop<S, B, H, C, R, K>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    initial_pending: &PendingAttachmentRecord,
    local_id: &str,
    document_id: &str,
    container_id: &str,
    mut container_projection: Value,
    intent: &crate::crdt::document_shape::DocumentAttachment,
    state: &mut BindAttemptState,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
) -> Result<BindRetryOutcome, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let (mut attempts, mut access_refreshes) = (0, 0);
    while attempts <= MAX_SEED_BIND_DOC_REFRESHES {
        let pending = load_pending_or_default(storage, local_id, initial_pending)?;
        let attempt = run_single_bind_attempt(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            pending,
            document_id,
            state,
            input,
            timestamp_iso,
        )?;
        match attempt {
            BindAttempt::AccessStale if access_refreshes == MAX_ACCESS_STATE_REFRESHES => {
                return Err(stale_access_exhausted().into());
            }
            BindAttempt::AccessStale => {
                access_refreshes += 1;
                let _ = input.container_projections.remove(container_id);
                (container_projection, state.access) = current_container_access(
                    storage,
                    sync_client,
                    document_id,
                    &state.doc_mh,
                    container_id,
                    input,
                )?;
                continue;
            }
            BindAttempt::DocumentChanged => {
                access_refreshes = 0;
                if !advance_bind_state_after_refusal(
                    storage,
                    sync_client,
                    crypto,
                    rng,
                    local_id,
                    document_id,
                    container_id,
                    &container_projection,
                    intent,
                    state,
                    input,
                )? {
                    return Ok(BindRetryOutcome::Abandon);
                }
            }
            BindAttempt::Finished(outcome) => match outcome {
                AttachmentUploadOutcome::Bound { .. } => {
                    return Ok(BindRetryOutcome::Finished { uploaded: true });
                }
                AttachmentUploadOutcome::AlreadyBound { .. } => {
                    return Ok(BindRetryOutcome::Finished { uploaded: false });
                }
                AttachmentUploadOutcome::StageUnavailableRecovered => {}
                AttachmentUploadOutcome::SupersededLocalSlot { .. }
                | AttachmentUploadOutcome::Abandoned => return Ok(BindRetryOutcome::Abandon),
                AttachmentUploadOutcome::DocumentChangedExhausted => {
                    return Err(bind_exhausted_err(document_id));
                }
            },
        }
        attempts += 1;
    }
    Err(bind_exhausted_err(document_id))
}

/// Uploads the attachment if that is still to be done, and asks once to bind it.
/// The uploader keeps the database to itself, so what a refusal calls for is
/// left to the caller. The next attempt resumes the upload.
#[allow(clippy::too_many_arguments)]
fn run_single_bind_attempt<S, B, H, C, R, K>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    pending: PendingAttachmentRecord,
    document_id: &str,
    state: &BindAttemptState,
    input: &SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
) -> Result<BindAttempt, SyncError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let refused = Cell::new(None);
    let outcome = upload_and_bind_document_attachment(
        storage,
        sync_client,
        blob_store,
        crypto,
        rng,
        AttachmentUploadInput {
            pending,
            document_id,
            expected_binding_id: None,
            initial_access: state.access.clone(),
            signer: AttachmentEventSigner {
                signer_user_id: &input.mutation_ctx.author.signer_user_id,
                signer_device_id: &input.mutation_ctx.author.signer_device_id,
                signer_public_key: &input.mutation_ctx.author.signer_public_key,
                signer_secret_key: &input.mutation_ctx.author.signer_secret_key,
            },
            carried_document_sync: None,
            now_iso: timestamp_iso,
        },
        |_client| {
            refused.set(Some(BindAttempt::AccessStale));
            Err(SyncError::protocol("the container has changed"))
        },
        |_client, force_sync| {
            if force_sync {
                refused.set(Some(BindAttempt::DocumentChanged));
                return Ok(None);
            }
            Ok(Some(VerifiedDocumentBindVersion {
                document_version_vector: state.vv.clone(),
                processed_through_update_id: state.cursor.clone(),
            }))
        },
    );
    match refused.into_inner() {
        Some(refusal) => Ok(refusal),
        None => outcome.map(BindAttempt::Finished),
    }
}

fn collect_held_attachment_slots<S, H, K>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    local_id: &str,
    document_id: &str,
    prepared: &[PreparedAttachment],
    check_remote_bindings: bool,
) -> Result<StringSet, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let held_projections = list_attachment_blob_projections(storage, local_id)?;
    let mut held_slots = tearleads_core::canonical::StringSet::from_iter(
        held_projections
            .iter()
            .filter(|p| p.detached_at.is_none())
            .map(|p| p.slot_id.clone()),
    );
    if check_remote_bindings
        && prepared
            .iter()
            .any(|att| !held_slots.contains(att.intent.slot_id.as_str()))
    {
        for remote in list_document_attachments(sync_client, document_id)? {
            let _ = held_slots.insert(remote.slot_id);
        }
    }
    Ok(held_slots)
}
