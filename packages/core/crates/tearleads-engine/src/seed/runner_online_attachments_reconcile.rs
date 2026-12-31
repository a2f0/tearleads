//! Seed attachment slot matching, `document_version_changed` reconciliation,
//! and attachment access-material construction helpers.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, delete_pending_attachment, list_pending_attachments,
};

use super::resilience::{fetch_document_projection_warming_into, with_warmed_signers};
use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::{
    DocumentAttachment, list_document_attachments as list_loro_attachments,
};
use crate::crdt::{derive_peer_id, encode_version_vector};
use crate::sync::SyncError;
use crate::sync::attachments::{
    AttachmentAccessMaterial, BlobContentKeyTargetRef, delete_unnamed_local_file,
    list_document_attachments,
};
use crate::sync::document_pull::read_sendable_processed_cursor;
use crate::sync::folder_key_currency::FolderPublicKey;
use crate::sync::http::SyncHttpClient;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::SeedError;
use super::container_metadata::extract_container_path_refs;
use super::container_metadata_pull::{DocPullTarget, pull_and_apply_verified_doc_pages};
use super::documents::PreparedAttachment;
use super::runner_online::SeedContinuityOnlineInput;

pub(super) struct BindAttemptState {
    pub(super) vv: String,
    pub(super) cursor: Option<String>,
    pub(super) access: AttachmentAccessMaterial,
    pub(super) doc_mh: String,
}

pub(super) fn build_initial_bind_state<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: &str,
    document_manifest_hash: &str,
    initial_vv: &str,
    access: AttachmentAccessMaterial,
) -> Result<BindAttemptState, SeedError> {
    Ok(BindAttemptState {
        vv: initial_vv.to_owned(),
        cursor: read_sendable_processed_cursor(
            storage,
            "documents",
            local_id,
            document_id,
            initial_vv,
        )?,
        access,
        doc_mh: document_manifest_hash.to_owned(),
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn advance_bind_state_after_refusal<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    local_id: &str,
    document_id: &str,
    container_id: &str,
    container_projection: &Value,
    intent: &DocumentAttachment,
    state: &mut BindAttemptState,
    input: &mut SeedContinuityOnlineInput<'_>,
) -> Result<bool, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let Some((next_vv, next_cursor, next_mh)) = reconcile_seed_doc_after_bind_refusal(
        storage,
        sync_client,
        crypto,
        rng,
        local_id,
        document_id,
        container_projection,
        intent,
        input,
    )?
    else {
        return Ok(false);
    };
    state.vv = next_vv;
    state.cursor = next_cursor;
    state.doc_mh = next_mh;
    state.access = build_attachment_access_material(
        input.organization_id,
        document_id,
        &state.doc_mh,
        container_id,
        container_projection,
    )?;
    Ok(true)
}

/// Pulls verified peer updates after `409 attachment_document_changed` and
/// checks whether the seed attachment slot is still unmodified and unbound.
/// Returns `Ok(None)` when the slot was removed, renamed, replaced, edited, or
/// bound remotely so the caller abandons the seed upload cleanly.
#[allow(clippy::too_many_arguments)]
pub(super) fn reconcile_seed_doc_after_bind_refusal<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    local_id: &str,
    document_id: &str,
    container_projection: &Value,
    intent: &DocumentAttachment,
    input: &mut SeedContinuityOnlineInput<'_>,
) -> Result<Option<(String, Option<String>, String)>, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut warmed = None;
    let doc_proj = fetch_document_projection_warming_into(
        storage,
        sync_client,
        &mut HeldProjectionCitations::default(),
        document_id,
        &input.mutation_ctx,
        &mut warmed,
    )?;
    let effective_ctx = with_warmed_signers(&input.mutation_ctx, warmed.as_ref());
    let _ = pull_and_apply_verified_doc_pages(
        storage,
        sync_client,
        crypto,
        rng,
        &DocPullTarget {
            app_kind: "documents",
            local_id,
            document_id,
            extra_container_projection: Some(container_projection),
            doc_projection: &doc_proj,
        },
        &effective_ctx,
        &mut input.known_keks,
    )?;
    let recon = reconstruct_document_from_storage(
        storage,
        "documents",
        local_id,
        derive_peer_id(local_id.as_bytes()),
    )?;
    if !slot_matches_seed_intent(&recon.doc, intent) {
        return Ok(None);
    }
    if list_document_attachments(storage, sync_client, document_id)?
        .iter()
        .any(|remote| remote.slot_id == intent.slot_id)
    {
        return Ok(None);
    }
    let next_vv = encode_version_vector(&recon.doc);
    let next_cursor =
        read_sendable_processed_cursor(storage, "documents", local_id, document_id, &next_vv)?;
    let next_mh = doc_proj
        .pointer("/documentManifest/manifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::protocol(
                "refreshed doc projection missing manifestHash",
            ))
        })?
        .to_owned();
    Ok(Some((next_vv, next_cursor, next_mh)))
}

/// Returns `true` when the local reconstructed Loro document still holds an
/// unmodified attachment slot matching `intent` (or has no history yet).
pub(super) fn seed_slot_matches_local_doc<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    intent: &DocumentAttachment,
) -> Result<bool, SeedError> {
    let recon = reconstruct_document_from_storage(
        storage,
        "documents",
        local_id,
        derive_peer_id(local_id.as_bytes()),
    )?;
    if recon.checkpoint.is_none() && recon.tail_rows.is_empty() {
        return Ok(true);
    }
    Ok(slot_matches_seed_intent(&recon.doc, intent))
}

fn slot_matches_seed_intent(doc: &loro::LoroDoc, intent: &DocumentAttachment) -> bool {
    list_loro_attachments(doc).iter().any(|slot| slot == intent)
}

pub(super) fn build_attachment_access_material(
    organization_id: &str,
    document_id: &str,
    document_manifest_hash: &str,
    container_id: &str,
    container_projection: &Value,
) -> Result<AttachmentAccessMaterial, SeedError> {
    let path = container_projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .ok_or_else(|| {
            SeedError::InvalidSpec("container projection missing path for attachment".to_owned())
        })?;
    let leaf = path
        .last()
        .ok_or_else(|| SeedError::InvalidSpec("empty container path".to_owned()))?;
    let ctr_mh = leaf
        .get("manifestHash")
        .and_then(Value::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("leaf missing manifestHash".to_owned()))?;
    let state = leaf
        .get("state")
        .ok_or_else(|| SeedError::InvalidSpec("leaf missing state".to_owned()))?;
    let key_epoch_id = state
        .get("containerKeyEpochId")
        .and_then(Value::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("leaf missing containerKeyEpochId".to_owned()))?;
    let keks = container_projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let public_key = FolderPublicKey::of_path(path, keks).map_err(SeedError::Sync)?;
    let key_epoch = container_projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .and_then(|kek| kek.get("containerKeyEpoch"))
        .or_else(|| container_projection.get("containerKeyEpoch"))
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v >= 1)
        .ok_or_else(|| {
            SeedError::InvalidSpec(
                "container writer projection missing positive containerKeyEpoch".to_owned(),
            )
        })?;

    let (path_refs, path_hashes) = extract_container_path_refs(container_projection)?;
    let mut pks = tearleads_core::canonical::StringMap::new();
    let _ = pks.insert(key_epoch_id.to_owned(), public_key);
    Ok(AttachmentAccessMaterial {
        organization_id: organization_id.to_owned(),
        document_manifest_hash: document_manifest_hash.to_owned(),
        authorizing_container_path_refs: Value::Array(vec![Value::Array(path_refs)]),
        authorizing_container_manifest_hashes: path_hashes,
        wrap_targets: vec![BlobContentKeyTargetRef {
            binding_id: String::new(),
            document_id: document_id.to_owned(),
            container_id: container_id.to_owned(),
            container_manifest_hash: ctr_mh.to_owned(),
            container_key_epoch_id: key_epoch_id.to_owned(),
            container_key_epoch: key_epoch,
        }],
        container_public_keys_by_epoch_id: pks,
    })
}

pub(super) fn bind_exhausted_err(document_id: &str) -> SeedError {
    SeedError::Sync(SyncError::Protocol(format!(
        "attachment bind document version retries exhausted for {document_id}"
    )))
}

pub(super) fn load_pending_or_default<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    fallback: &PendingAttachmentRecord,
) -> Result<PendingAttachmentRecord, SeedError> {
    let rows = list_pending_attachments(storage, local_id)?;
    Ok(rows
        .into_iter()
        .find(|r| r.slot_id == fallback.slot_id)
        .unwrap_or_else(|| fallback.clone()))
}

pub(super) fn cleanup_pending<S: StoragePort + ?Sized, B: BlobStorePort + ?Sized>(
    storage: &mut S,
    blob_store: &mut B,
    local_id: &str,
    slot_id: &str,
    storage_key: &str,
) {
    let _ = delete_pending_attachment(storage, local_id, slot_id);
    delete_unnamed_local_file(storage, blob_store, storage_key);
}

pub(super) fn make_pending_record(
    local_id: &str,
    att: &PreparedAttachment,
    storage_key: &str,
    timestamp_iso: &str,
) -> PendingAttachmentRecord {
    PendingAttachmentRecord {
        local_id: local_id.to_owned(),
        slot_id: att.intent.slot_id.clone(),
        name: att.intent.name.clone(),
        mime_type: att.intent.mime_type.clone(),
        storage_key: storage_key.to_owned(),
        byte_length: i64::try_from(att.intent.byte_length).unwrap_or(i64::MAX),
        content_sha256: att.intent.content_sha256.clone(),
        created_at: timestamp_iso.to_owned(),
        requeued: false,
        upload: None,
    }
}
