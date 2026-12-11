//! Removed attachment slot detach reconciliation and durable sighting
//! persistence (`document_recorded_attachment_slots`) for
//! [`super::executor::DefaultSyncLaneExecutor`].

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::document_runtime::{
    forget_attachment_slots, record_attachment_slots, restore_attachment_slots,
};
use tearleads_client::subsystems::documents::{RemovedSlotDetachState, RemovedSlotSightingWrite};

use crate::crdt::document_shape::list_document_attachments;
use crate::crdt::encode_version_vector;

use super::SyncError;
use super::attachments::{
    AttachmentAccessMaterial, AttachmentEventSigner, reconcile_removed_attachment_slots,
};
use super::document_pull::read_sendable_processed_cursor;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_doc_pull::resolve_document_peer_id;
use super::executor_keys::build_attachment_access_material;
use super::executor_trust::fetch_and_verify_document_projection_cached;
use super::http::SyncHttpClient;
use super::projections_citations::HeldProjectionCitations;
use super::tail_settlement::reconstruct_document_from_storage;

/// Restores persisted removed-slot sightings, runs detach reconciliation
/// against the server, and durably persists returned `sighting_writes`.
#[allow(clippy::too_many_arguments)]
pub(super) fn reconcile_removed_slots_if_any<S, H, K, R>(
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
    let app_kind = exec.default_app_kind().to_owned();
    let persisted_slots = restore_attachment_slots(storage, &app_kind, local_id, document_id)?;
    if !exec.has_removed_slot_states(document_id) && persisted_slots.is_empty() {
        return Ok(());
    }
    let doc_peer_id = resolve_document_peer_id(
        storage,
        &app_kind,
        local_id,
        exec.peer_id(),
        &exec.author().signer_user_id,
    )?;
    let recon = reconstruct_document_from_storage(storage, &app_kind, local_id, doc_peer_id)?;
    let live_slot_ids: Vec<String> = list_document_attachments(&recon.doc)
        .into_iter()
        .map(|s| s.slot_id)
        .collect();
    let vv = encode_version_vector(&recon.doc);
    let cursor = read_sendable_processed_cursor(storage, &app_kind, local_id, document_id, &vv)?;
    // Take in-memory states ONLY after all fallible local reads succeed so a
    // storage or reconstruction error can never drop caller detach progress.
    let mut slot_states = exec
        .take_removed_slot_states(document_id)
        .unwrap_or_default();
    for slot_id in persisted_slots {
        if !live_slot_ids.iter().any(|s| s == &slot_id) {
            let _ = slot_states
                .entry(slot_id)
                .or_insert(RemovedSlotDetachState::Seen);
        }
    }
    if slot_states.is_empty() {
        return Ok(());
    }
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
    let report = result?;
    persist_detach_sighting_writes(
        storage,
        &app_kind,
        local_id,
        document_id,
        &report.sighting_writes,
        now_iso,
    )
}

/// Persists durable sighting writes returned by [`reconcile_removed_attachment_slots`]
/// into `document_recorded_attachment_slots` so detach progress survives restarts.
pub(super) fn persist_detach_sighting_writes<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    writes: &[(String, RemovedSlotSightingWrite)],
    now_iso: &str,
) -> Result<(), SyncError> {
    let mut to_record = Vec::new();
    let mut to_forget = Vec::new();
    for (slot_id, write) in writes {
        match write {
            RemovedSlotSightingWrite::Record => to_record.push(slot_id.clone()),
            RemovedSlotSightingWrite::Forget => to_forget.push(slot_id.clone()),
            RemovedSlotSightingWrite::Keep => {}
        }
    }
    if !to_record.is_empty() {
        let _ = record_attachment_slots(
            storage,
            app_kind,
            local_id,
            document_id,
            &to_record,
            now_iso,
        )?;
    }
    if !to_forget.is_empty() {
        let _ = forget_attachment_slots(storage, app_kind, local_id, &to_forget)?;
    }
    Ok(())
}
