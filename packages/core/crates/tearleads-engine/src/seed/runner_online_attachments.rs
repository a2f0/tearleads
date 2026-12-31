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
    AttachmentUploadOutcome, AttachmentUploadPorts, MAX_ACCESS_STATE_REFRESHES,
    VerifiedDocumentBindVersion, delete_unnamed_local_file, list_document_attachments,
    stale_access_exhausted, upload_and_bind_document_attachment,
};
use crate::sync::http::SyncHttpClient;
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::documents::PreparedAttachment;
use super::held_containers::current_container_projection;
use super::runner_online::{OnlineDocExec, SeedContinuityOnlineInput};
use super::runner_online_attachments_reconcile::{
    BindAttemptState, advance_bind_state_after_refusal, bind_exhausted_err,
    build_attachment_access_material, build_initial_bind_state, cleanup_pending,
    load_pending_or_default, make_pending_record, seed_slot_matches_local_doc,
};

const MAX_SEED_BIND_DOC_REFRESHES: usize = 4;

/// Document identity and initial version metadata targeted by online seed
/// attachment uploads.
pub(super) struct SeedAttachmentDocTarget<'a> {
    pub(super) local_id: &'a str,
    pub(super) document_id: &'a str,
    pub(super) document_manifest_hash: &'a str,
    pub(super) version_vector: &'a str,
    pub(super) container_id: &'a str,
}

pub(super) fn resume_existing_doc_vacant_attachments<S, B, H, C, R, K>(
    exec: &mut OnlineDocExec<'_, '_, '_, S, B, H, C, R, K>,
    existing: &DocumentRecord,
    existing_doc_id: &str,
    local_id: &str,
    container_id: &str,
    prepared: &[PreparedAttachment],
) -> Result<usize, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if prepared.is_empty() {
        return Ok(0);
    }
    let linked = list_document_container_links(exec.lane.storage, existing_doc_id)?;
    let target_container_id = linked
        .iter()
        .find(|cid| exec.input.container_projections.contains_key(cid.as_str()))
        .or_else(|| linked.first())
        .map_or(container_id, String::as_str);
    let doc_manifest_hash = existing.access_state_hash.as_deref().ok_or_else(|| {
        SeedError::InvalidSpec(format!(
            "existing seeded document {local_id} missing access_state_hash"
        ))
    })?;
    upload_vacant_seed_attachments(
        exec,
        &SeedAttachmentDocTarget {
            local_id,
            document_id: existing_doc_id,
            document_manifest_hash: doc_manifest_hash,
            version_vector: &existing.snapshot_end_version,
            container_id: target_container_id,
        },
        prepared,
        true,
    )
}

pub(super) fn upload_vacant_seed_attachments<S, B, H, C, R, K>(
    exec: &mut OnlineDocExec<'_, '_, '_, S, B, H, C, R, K>,
    target: &SeedAttachmentDocTarget<'_>,
    prepared: &[PreparedAttachment],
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
        exec.lane.storage,
        exec.lane.client,
        target.local_id,
        target.document_id,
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
            || !seed_slot_matches_local_doc(exec.lane.storage, target.local_id, &att.intent)?
        {
            continue;
        }
        if upload_one_seed_attachment(exec, target, att)? {
            uploaded += 1;
        }
    }
    Ok(uploaded)
}

fn upload_one_seed_attachment<S, B, H, C, R, K>(
    exec: &mut OnlineDocExec<'_, '_, '_, S, B, H, C, R, K>,
    target: &SeedAttachmentDocTarget<'_>,
    att: &PreparedAttachment,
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
        exec.lane.storage,
        exec.lane.client,
        exec.lane.held_citations,
        target.document_id,
        target.document_manifest_hash,
        target.container_id,
        exec.input,
    )?;
    let storage_key = format!("pending-{}-{}", target.local_id, att.intent.slot_id);
    exec.blob_store.write_blob(&storage_key, &att.bytes)?;
    let initial_pending =
        make_pending_record(target.local_id, att, &storage_key, exec.timestamp_iso);
    if let Err(err) = upsert_pending_attachment(exec.lane.storage, &initial_pending) {
        delete_unnamed_local_file(exec.lane.storage, exec.blob_store, &storage_key);
        return Err(err.into());
    }

    let mut state = build_initial_bind_state(
        exec.lane.storage,
        target.local_id,
        target.document_id,
        target.document_manifest_hash,
        target.version_vector,
        access,
    )?;
    let res = run_seed_bind_retry_loop(
        exec,
        target,
        &initial_pending,
        container_projection,
        &att.intent,
        &mut state,
    );
    match res {
        Ok(BindRetryOutcome::Finished { uploaded }) => Ok(uploaded),
        Ok(BindRetryOutcome::Abandon) => {
            cleanup_pending(
                exec.lane.storage,
                exec.blob_store,
                target.local_id,
                &att.intent.slot_id,
                &storage_key,
            );
            Ok(false)
        }
        Err(err) => {
            cleanup_pending(
                exec.lane.storage,
                exec.blob_store,
                target.local_id,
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
    held_citations: &mut HeldProjectionCitations,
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
        held_citations,
        &mut input.container_projections,
        container_id,
        &input.mutation_ctx,
    )?;
    let access = build_attachment_access_material(
        input.organization_id,
        document_id,
        document_manifest_hash,
        container_id,
        projection.as_value(),
    )?;
    Ok((projection.into_value(), access))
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

fn run_seed_bind_retry_loop<S, B, H, C, R, K>(
    exec: &mut OnlineDocExec<'_, '_, '_, S, B, H, C, R, K>,
    target: &SeedAttachmentDocTarget<'_>,
    initial_pending: &PendingAttachmentRecord,
    mut container_projection: Value,
    intent: &crate::crdt::document_shape::DocumentAttachment,
    state: &mut BindAttemptState,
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
        let pending = load_pending_or_default(exec.lane.storage, target.local_id, initial_pending)?;
        let attempt = run_single_bind_attempt(exec, pending, target.document_id, state)?;
        match attempt {
            BindAttempt::AccessStale if access_refreshes == MAX_ACCESS_STATE_REFRESHES => {
                return Err(stale_access_exhausted().into());
            }
            BindAttempt::AccessStale => {
                access_refreshes += 1;
                let _ = exec.input.container_projections.remove(target.container_id);
                (container_projection, state.access) = current_container_access(
                    exec.lane.storage,
                    exec.lane.client,
                    exec.lane.held_citations,
                    target.document_id,
                    &state.doc_mh,
                    target.container_id,
                    exec.input,
                )?;
                continue;
            }
            BindAttempt::DocumentChanged => {
                access_refreshes = 0;
                if !advance_bind_state_after_refusal(
                    &mut exec.lane,
                    target,
                    &container_projection,
                    intent,
                    state,
                    exec.input,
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
                    return Err(bind_exhausted_err(target.document_id));
                }
            },
        }
        attempts += 1;
    }
    Err(bind_exhausted_err(target.document_id))
}

/// Uploads the attachment if that is still to be done, and asks once to bind it.
/// The uploader keeps the database to itself, so what a refusal calls for is
/// left to the caller. The next attempt resumes the upload.
fn run_single_bind_attempt<S, B, H, C, R, K>(
    exec: &mut OnlineDocExec<'_, '_, '_, S, B, H, C, R, K>,
    pending: PendingAttachmentRecord,
    document_id: &str,
    state: &BindAttemptState,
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
        AttachmentUploadPorts::new(
            exec.lane.storage,
            exec.lane.client,
            exec.blob_store,
            exec.lane.crypto,
            exec.lane.rng,
        ),
        AttachmentUploadInput {
            pending,
            document_id,
            expected_binding_id: None,
            initial_access: state.access.clone(),
            signer: AttachmentEventSigner {
                signer_user_id: &exec.input.mutation_ctx.author.signer_user_id,
                signer_device_id: &exec.input.mutation_ctx.author.signer_device_id,
                signer_public_key: &exec.input.mutation_ctx.author.signer_public_key,
                signer_secret_key: &exec.input.mutation_ctx.author.signer_secret_key,
            },
            carried_document_sync: None,
            now_iso: exec.timestamp_iso,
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
        for remote in list_document_attachments(storage, sync_client, document_id)? {
            let _ = held_slots.insert(remote.slot_id);
        }
    }
    Ok(held_slots)
}
