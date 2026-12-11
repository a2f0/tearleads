//! Online vacant seed attachment upload, binding, and access-material helpers.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, delete_pending_attachment, list_attachment_blob_projections,
    upsert_pending_attachment,
};
use tearleads_client::repos::documents::{DocumentRecord, list_document_container_links};

use crate::blobs::BlobStorePort;
use crate::crdt::decode_base64;
use crate::sync::attachments::{
    AttachmentAccessMaterial, AttachmentEventSigner, AttachmentUploadInput,
    BlobContentKeyTargetRef, VerifiedDocumentBindVersion, list_document_attachments,
    upload_and_bind_document_attachment,
};
use crate::sync::http::SyncHttpClient;
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::container_metadata::extract_container_path_refs;
use super::documents::{PreparedAttachment, SeedDocument, prepare_continuity_attachments};
use super::refusals_remote_helpers::fetch_verified_container_projection;
use super::runner_online::SeedContinuityOnlineInput;
use super::spec::{LoadedContinuityAssets, SeedAssetSource};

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
    input: &SeedContinuityOnlineInput<'_>,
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
    let fetched_proj;
    let container_proj = if let Some(cached) = input.container_projections.get(target_container_id)
    {
        cached
    } else {
        let mut held = HeldProjectionCitations::default();
        fetched_proj = fetch_verified_container_projection(
            sync_client,
            target_container_id,
            &mut held,
            &input.mutation_ctx,
        )?;
        &fetched_proj
    };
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
        container_proj,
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
    container_projection: &Value,
    prepared: &[PreparedAttachment],
    input: &SeedContinuityOnlineInput<'_>,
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
    let access_material = build_attachment_access_material(
        input.organization_id,
        document_id,
        document_manifest_hash,
        container_id,
        container_projection,
    )?;

    let mut uploaded = 0_usize;
    for att in prepared {
        if held_slots.contains(att.intent.slot_id.as_str()) {
            continue;
        }
        let storage_key = format!("pending-{local_id}-{}", att.intent.slot_id);
        blob_store.write_blob(&storage_key, &att.bytes)?;
        let pending = make_pending_record(local_id, att, &storage_key, timestamp_iso);
        if let Err(err) = upsert_pending_attachment(storage, &pending) {
            let _ = blob_store.delete_blob(&storage_key);
            return Err(err.into());
        }
        let vv = version_vector.to_owned();
        let mut refresh_held = HeldProjectionCitations::default();
        let upload_res = upload_and_bind_document_attachment(
            storage,
            sync_client,
            blob_store,
            crypto,
            rng,
            AttachmentUploadInput {
                pending,
                document_id,
                expected_binding_id: None,
                initial_access: access_material.clone(),
                signer: AttachmentEventSigner {
                    signer_user_id: &input.mutation_ctx.author.signer_user_id,
                    signer_device_id: &input.mutation_ctx.author.signer_device_id,
                    signer_public_key: &input.mutation_ctx.author.signer_public_key,
                    signer_secret_key: &input.mutation_ctx.author.signer_secret_key,
                },
                carried_document_sync: None,
                now_iso: timestamp_iso,
            },
            |client| {
                let fresh_proj = fetch_verified_container_projection(
                    client,
                    container_id,
                    &mut refresh_held,
                    &input.mutation_ctx,
                )
                .map_err(|err| match err {
                    SeedError::Sync(s) => s,
                    other => crate::sync::SyncError::Protocol(other.to_string()),
                })?;
                build_attachment_access_material(
                    input.organization_id,
                    document_id,
                    document_manifest_hash,
                    container_id,
                    &fresh_proj,
                )
                .map_err(|err| crate::sync::SyncError::Protocol(err.to_string()))
            },
            |_client, _refresh| {
                Ok(Some(VerifiedDocumentBindVersion {
                    document_version_vector: vv.clone(),
                    processed_through_update_id: None,
                }))
            },
        );
        if let Err(err) = upload_res {
            let _ = delete_pending_attachment(storage, local_id, &att.intent.slot_id);
            let _ = blob_store.delete_blob(&storage_key);
            return Err(SeedError::Sync(err));
        }
        uploaded += 1;
    }
    Ok(uploaded)
}

fn collect_held_attachment_slots<S, H, K>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    local_id: &str,
    document_id: &str,
    prepared: &[PreparedAttachment],
    check_remote_bindings: bool,
) -> Result<BTreeSet<String>, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let held_projections = list_attachment_blob_projections(storage, local_id)?;
    let mut held_slots: BTreeSet<String> = held_projections
        .iter()
        .filter(|p| p.detached_at.is_none())
        .map(|p| p.slot_id.clone())
        .collect();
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

fn make_pending_record(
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

fn build_attachment_access_material(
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
    let key_pk_b64 = state
        .get("containerKeyPublicKey")
        .and_then(Value::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("leaf missing containerKeyPublicKey".to_owned()))?;
    let key_pk = decode_base64(key_pk_b64)?;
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
    let mut pks = BTreeMap::new();
    pks.insert(key_epoch_id.to_owned(), key_pk);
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
