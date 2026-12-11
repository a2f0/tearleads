//! Attachment sync lane execution (`AttachmentSync`) for
//! [`super::executor::DefaultSyncLaneExecutor`]: verified `AttachmentAccessMaterial`
//! assembly, pending upload+bind with live projection/version refresh, removed-slot
//! detach reconciliation, and verified Loro-driven attachment hydration.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;

use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::list_document_attachments;
use crate::crdt::encode_version_vector;

use super::SyncError;
use super::attachments::{
    AttachmentAccessMaterial, AttachmentEventSigner, AttachmentUploadInput,
    AttachmentUploadOutcome, DocumentAttachmentSlotIntent, HydrateAttachmentsInput,
    MAX_DOCUMENT_VERSION_REFRESHES, VerifiedDocumentBindVersion, hydrate_document_attachments,
    list_document_attachments as list_server_document_attachments,
    reconcile_removed_attachment_slots, upload_and_bind_document_attachment,
};
use super::document_pull::read_sendable_processed_cursor;
use super::document_stale_heal_support::{collect_document_container_keks, req_field};
use super::executor::DefaultSyncLaneExecutor;
use super::executor_authz::build_current_document_authorization;
use super::executor_doc::execute_document_sync;
use super::executor_doc_pull::resolve_document_peer_id;
use super::executor_keys::{build_attachment_access_material, unwrap_and_cache_container_keks};
use super::executor_trust::{
    fetch_and_verify_document_projection, fetch_and_verify_document_projection_cached,
};
use super::http::SyncHttpClient;
use super::projections_citations::HeldProjectionCitations;
use super::tail_settlement::reconstruct_document_from_storage;

/// Executes one complete `AttachmentSync` lane pass:
/// 1. Refuses terminally purged documents.
/// 2. Fetches & verifies the document's `DocumentWriterProjection`.
/// 3. Uploads & binds all pending outgoing attachments in SQLite (with live
///    projection refresh on `409 attachment_access_state_stale` and live document
///    sync + stage resume on `409 attachment_document_changed`).
/// 4. Reconciles any removed attachment slots via `reconcile_removed_attachment_slots`.
/// 5. Hydrates, verifies, and decrypts all missing/updated remote attachment
///    slots declared in the document's Loro content.
#[allow(clippy::too_many_arguments)]
pub(super) fn execute_attachment_sync<S, H, B, C, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    blob_store: &mut B,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    local_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    if get_document_purge_checkpoint(storage, document_id)?.is_some() {
        return Err(SyncError::Protocol(format!(
            "refusing attachment sync for terminally purged document {document_id}"
        )));
    }

    let doc_projection = fetch_and_verify_document_projection(
        exec,
        storage,
        client,
        held_citations,
        document_id,
        now_iso,
    )?;
    hydrate_projection_keks(exec, client, crypto, &doc_projection)?;

    let initial_access = build_attachment_access_material(&doc_projection, document_id)?;
    upload_pending_attachments(
        exec,
        storage,
        client,
        blob_store,
        crypto,
        rng,
        held_citations,
        local_id,
        document_id,
        &initial_access,
        now_iso,
    )?;

    reconcile_removed_slots_if_any(
        exec,
        storage,
        client,
        rng,
        held_citations,
        local_id,
        document_id,
        &initial_access,
        now_iso,
    )?;

    hydrate_missing_attachments(
        exec,
        storage,
        client,
        blob_store,
        crypto,
        &doc_projection,
        local_id,
        document_id,
        now_iso,
    )?;

    exec.stats_mut().attachment_syncs_run = exec.stats_mut().attachment_syncs_run.saturating_add(1);
    Ok(())
}

fn hydrate_projection_keks<H, K, C>(
    exec: &mut DefaultSyncLaneExecutor,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    doc_projection: &Value,
) -> Result<(), SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let collected = collect_document_container_keks(
        crypto,
        doc_projection,
        exec.caller_keys(),
        exec.known_container_keks(),
    )?;
    for (k, v) in collected {
        let _ = exec.known_container_keks_mut().insert(k, v);
    }
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        let caller = exec.caller_keys().clone();
        let mut any_ok = false;
        let mut first_err: Option<SyncError> = None;
        for p in paths {
            match unwrap_and_cache_container_keks(
                client,
                crypto,
                p,
                &caller,
                exec.known_container_keks_mut(),
                true,
            ) {
                Ok(_) => any_ok = true,
                Err(err) if first_err.is_none() => first_err = Some(err),
                Err(_) => {}
            }
        }
        if !any_ok && let Some(err) = first_err {
            return Err(err);
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn upload_pending_attachments<S, H, B, C, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    blob_store: &mut B,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    local_id: &str,
    document_id: &str,
    initial_access: &AttachmentAccessMaterial,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let app_kind = exec.default_app_kind().to_owned();
    for _version_round in 0..=MAX_DOCUMENT_VERSION_REFRESHES {
        let pending_rows = list_pending_attachments(storage, local_id)?;
        if pending_rows.is_empty() {
            return Ok(());
        }
        let existing_bindings: BTreeMap<String, String> =
            list_server_document_attachments(client, document_id)?
                .into_iter()
                .map(|b| (b.slot_id, b.binding_id))
                .collect();
        let mut need_doc_sync_retry = false;

        for pending in pending_rows {
            let expected_binding = existing_bindings.get(&pending.slot_id).map(String::as_str);
            if upload_one_pending_attachment(
                exec,
                storage,
                client,
                blob_store,
                crypto,
                rng,
                held_citations,
                &app_kind,
                local_id,
                document_id,
                pending,
                expected_binding,
                initial_access,
                now_iso,
            )? {
                need_doc_sync_retry = true;
            }
        }
        if !need_doc_sync_retry {
            return Ok(());
        }
        execute_document_sync(
            exec,
            storage,
            client,
            crypto,
            rng,
            held_citations,
            &app_kind,
            local_id,
            document_id,
            now_iso,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn upload_one_pending_attachment<S, H, B, C, K, R>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    blob_store: &mut B,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    pending: tearleads_client::repos::attachments::PendingAttachmentRecord,
    expected_binding: Option<&str>,
    initial_access: &AttachmentAccessMaterial,
    now_iso: &str,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let recon = reconstruct_document_from_storage(storage, app_kind, local_id, exec.peer_id())?;
    let current_slots = list_document_attachments(&recon.doc);
    if !current_slots.iter().any(|s| s.slot_id == pending.slot_id) {
        return Ok(false);
    }
    let initial_vv = encode_version_vector(&recon.doc);
    let initial_cursor =
        read_sendable_processed_cursor(storage, app_kind, local_id, document_id, &initial_vv)?;
    let initial_ver = VerifiedDocumentBindVersion {
        document_version_vector: initial_vv,
        processed_through_update_id: initial_cursor,
    };

    let author = exec.author().clone();
    let signers = exec.signer_public_keys().clone();
    let groups = exec.group_policies().clone();
    let signer = AttachmentEventSigner {
        signer_user_id: &author.signer_user_id,
        signer_device_id: &author.signer_device_id,
        signer_public_key: &author.signer_public_key,
        signer_secret_key: &author.signer_secret_key,
    };
    let mut refresh_held = held_citations.clone();
    let mut hit_document_changed = false;
    let outcome = upload_and_bind_document_attachment(
        storage,
        client,
        blob_store,
        crypto,
        rng,
        AttachmentUploadInput {
            pending,
            document_id,
            expected_binding_id: expected_binding,
            initial_access: initial_access.clone(),
            signer,
            carried_document_sync: None,
            now_iso,
        },
        |cli| {
            let proj = fetch_and_verify_document_projection_cached(
                cli,
                &mut refresh_held,
                document_id,
                &signers,
                &groups,
            )?;
            build_attachment_access_material(&proj, document_id)
        },
        |_cli, force_sync| {
            if force_sync {
                hit_document_changed = true;
                return Ok(None);
            }
            Ok(Some(initial_ver.clone()))
        },
    )?;
    *held_citations = refresh_held;
    Ok(hit_document_changed
        || matches!(
            outcome,
            AttachmentUploadOutcome::DocumentChangedExhausted
                | AttachmentUploadOutcome::StageUnavailableRecovered
        ))
}

#[allow(clippy::too_many_arguments)]
fn reconcile_removed_slots_if_any<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    local_id: &str,
    document_id: &str,
    initial_access: &AttachmentAccessMaterial,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let Some(mut slot_states) = exec.take_removed_slot_states(document_id) else {
        return Ok(());
    };
    if slot_states.is_empty() {
        return Ok(());
    }
    let app_kind = exec.default_app_kind().to_owned();
    let doc_peer_id = resolve_document_peer_id(
        storage,
        &app_kind,
        local_id,
        exec.peer_id(),
        &exec.author().signer_user_id,
    )?;
    let recon = reconstruct_document_from_storage(storage, &app_kind, local_id, doc_peer_id)?;
    let vv = encode_version_vector(&recon.doc);
    let cursor = read_sendable_processed_cursor(storage, &app_kind, local_id, document_id, &vv)?;
    let author = exec.author().clone();
    let signers = exec.signer_public_keys().clone();
    let groups = exec.group_policies().clone();
    let signer = AttachmentEventSigner {
        signer_user_id: &author.signer_user_id,
        signer_device_id: &author.signer_device_id,
        signer_public_key: &author.signer_public_key,
        signer_secret_key: &author.signer_secret_key,
    };
    let result = reconcile_removed_attachment_slots(
        client,
        rng,
        document_id,
        &vv,
        cursor.as_deref(),
        &mut slot_states,
        &signer,
        initial_access.clone(),
        now_iso,
        |cli| {
            let proj = fetch_and_verify_document_projection_cached(
                cli,
                held_citations,
                document_id,
                &signers,
                &groups,
            )?;
            build_attachment_access_material(&proj, document_id)
        },
    );
    exec.restore_removed_slot_states(document_id, slot_states);
    let _ = result?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn hydrate_missing_attachments<S, H, B, C, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    blob_store: &mut B,
    crypto: &C,
    doc_projection: &Value,
    local_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let app_kind = exec.default_app_kind().to_owned();
    let doc_peer_id = resolve_document_peer_id(
        storage,
        &app_kind,
        local_id,
        exec.peer_id(),
        &exec.author().signer_user_id,
    )?;
    let recon = reconstruct_document_from_storage(storage, &app_kind, local_id, doc_peer_id)?;
    let doc_attachments = list_document_attachments(&recon.doc);
    if doc_attachments.is_empty() {
        return Ok(());
    }
    let slots: Vec<DocumentAttachmentSlotIntent> = doc_attachments
        .into_iter()
        .map(|a| DocumentAttachmentSlotIntent {
            slot_id: a.slot_id,
            mime_type: a.mime_type,
            content_sha256: a.content_sha256,
            max_encrypted_bytes: None,
        })
        .collect();
    let held_slots: BTreeMap<String, (String, Option<String>)> =
        list_attachment_blob_projections(storage, local_id)?
            .into_iter()
            .map(|p| (p.slot_id, (p.storage_key, p.blob_id)))
            .collect();
    let organization_id = req_field(
        doc_projection
            .get("documentManifest")
            .and_then(|m| m.get("state"))
            .ok_or_else(|| SyncError::Protocol("documentManifest missing state".to_owned()))?,
        "organizationId",
        "documentManifest.state",
    )?;
    let doc_auth = build_current_document_authorization(doc_projection, exec.group_policies())?;
    let signers = exec.signer_public_keys().clone();
    let keks = exec.known_container_keks().clone();
    let _hydrated = hydrate_document_attachments(
        storage,
        client,
        blob_store,
        crypto,
        HydrateAttachmentsInput {
            local_id,
            document_id,
            organization_id,
            slots: &slots,
            held_slots: &held_slots,
            document_authorization: &doc_auth,
            signer_public_keys: &signers,
            container_keks_by_epoch_id: &keks,
            rejected_served_bindings: exec.rejected_served_bindings_mut(),
            now_iso,
        },
    )?;
    Ok(())
}
