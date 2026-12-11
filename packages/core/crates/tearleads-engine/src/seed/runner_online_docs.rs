//! Online seeded document creation and vacant attachment upload/binding helpers.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, list_attachment_blob_projections, upsert_pending_attachment,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, replace_document_container_links,
    upsert_document,
};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_client::repos::run_in_savepoint;

use crate::blobs::BlobStorePort;
use crate::crdt::{decode_base64, encode_base64};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::SyncError;
use crate::sync::attachments::{
    AttachmentAccessMaterial, AttachmentEventSigner, AttachmentUploadInput,
    BlobContentKeyTargetRef, VerifiedDocumentBindVersion, upload_and_bind_document_attachment,
};
use crate::sync::document_write::{DocumentCreatePlanExpectation, create_document_on_server};
use crate::sync::http::SyncHttpClient;

use super::SeedError;
use super::deterministic::{derive_stable_document_id, seed_local_id};
use super::document_builder::{
    BuiltSeedDocument, SeedDocumentBuildInput, build_seeded_document_create_plan,
    build_seeded_loro_document,
};
use super::documents::{
    PreparedAttachment, SeedDocument, continuity_seed_tag, prepare_continuity_attachments,
    with_continuity_avatar,
};
use super::runner_online::{SeedContinuityOnlineInput, SeedContinuityOnlineReport};
use super::spec::{LoadedContinuityAssets, SeedAssetSource};

#[allow(clippy::too_many_arguments)]
pub(super) fn seed_one_document_online<S, B, H, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    doc_spec: &SeedDocument,
    container_id: &str,
    input: &SeedContinuityOnlineInput<'_>,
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
    let local_id = seed_local_id(
        input.signing_private_key,
        input.root_id,
        &assets.dataset_sha256,
        &doc_spec.key,
    )?;
    if let Some(existing) = get_document(storage, "documents", &local_id)? {
        if matches!(
            existing.sync_failure,
            DocumentSyncFailure::RemotelyPurged { .. }
        ) {
            report.documents_skipped_purged += 1;
            return Ok(());
        }
        if existing.document_id.is_some() {
            report.documents_skipped_existing += 1;
            return Ok(());
        }
    }

    let document_id = derive_stable_document_id(&local_id);
    let prepared = prepare_continuity_attachments(
        &local_id,
        doc_spec,
        &assets.manifest_entries,
        asset_source,
    )?;
    let doc_with_avatar = with_continuity_avatar(doc_spec, &prepared);
    let seed_tag = continuity_seed_tag(&doc_with_avatar, &prepared);
    let built = build_seeded_loro_document(&SeedDocumentBuildInput {
        local_id: &local_id,
        document: &doc_with_avatar,
        attachments: &prepared,
        seed_tag: Some(&seed_tag),
        signing_private_key: input.signing_private_key,
        writer_user_id: &input.mutation_ctx.author.signer_user_id,
        timestamp_iso,
        strict_validation: true,
    })?;
    let container_proj = input
        .container_projections
        .get(container_id)
        .ok_or_else(|| {
            SeedError::InvalidSpec(format!("missing container projection for {container_id}"))
        })?;
    let plan = build_seeded_document_create_plan(
        crypto,
        rng,
        container_proj,
        &document_id,
        &built,
        input.mutation_ctx.author,
        timestamp_iso,
    )?;
    submit_and_persist_online_document(
        storage,
        blob_store,
        sync_client,
        crypto,
        rng,
        &local_id,
        container_id,
        container_proj,
        &built,
        &prepared,
        &plan,
        input,
        timestamp_iso,
        report,
    )
}

#[allow(clippy::too_many_arguments)]
fn submit_and_persist_online_document<S, B, H, C, R, K>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    local_id: &str,
    container_id: &str,
    container_proj: &Value,
    built: &BuiltSeedDocument,
    prepared: &[PreparedAttachment],
    plan: &super::document_builder::SeededDocumentCreatePlan,
    input: &SeedContinuityOnlineInput<'_>,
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
{
    let create_res = create_document_on_server(
        storage,
        sync_client,
        &plan.request,
        &DocumentCreatePlanExpectation {
            expected_document_id: &plan.document_id,
            expected_content_key_epoch: 1,
            expected_bundle_digest: &plan.bundle_digest,
            expected_event_hash: &plan.event_hash,
            expected_manifest_hash: &plan.manifest_hash,
            expected_target_hash: &plan.target_hash,
            expected_seed_update_id: plan.seed_update_id.as_deref(),
        },
        Some(("documents", local_id, &built.version_vector)),
    );
    match create_res {
        Ok(ack) => {
            persist_online_seeded_document(
                storage,
                local_id,
                &ack.id,
                &ack.manifest_hash,
                container_id,
                input.organization_id,
                built,
                timestamp_iso,
            )?;
            report.documents_created += 1;
            if !prepared.is_empty() {
                report.attachments_uploaded += upload_vacant_seed_attachments(
                    storage,
                    blob_store,
                    sync_client,
                    crypto,
                    rng,
                    local_id,
                    &ack.id,
                    &ack.manifest_hash,
                    &built.version_vector,
                    container_id,
                    container_proj,
                    prepared,
                    input,
                    timestamp_iso,
                )?;
            }
            Ok(())
        }
        Err(SyncError::HttpStatus { status: 410, .. }) => {
            report.documents_skipped_purged += 1;
            Ok(())
        }
        Err(SyncError::HttpStatus { status: 409, .. }) => {
            report.documents_skipped_existing += 1;
            Ok(())
        }
        Err(err) => Err(SeedError::Sync(err)),
    }
}

#[allow(clippy::too_many_arguments)]
fn persist_online_seeded_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: &str,
    manifest_hash: &str,
    container_id: &str,
    organization_id: &str,
    built: &BuiltSeedDocument,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let snapshot_b64 = encode_base64(&built.snapshot);
    run_in_savepoint(storage, "seed_persist_online_doc", |tx| {
        upsert_document(
            tx,
            &DocumentRecord {
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                document_id: Some(document_id.to_owned()),
                access_epoch: 1,
                access_state_hash: Some(manifest_hash.to_owned()),
                effective_access_level: "admin".to_owned(),
                last_commit_lsn: None,
                pending_base_version: Some(built.version_vector.clone()),
                pull_continuation: None,
                peer_salt: None,
                committed_version: Some(built.version_vector.clone()),
                recovery_generation: 0,
                recovery_document_id: None,
                snapshot_end_version: built.version_vector.clone(),
                restored_from_backup: false,
                sync_failure: DocumentSyncFailure::None,
                updated_at: timestamp_iso.to_owned(),
            },
        )?;
        let _ = save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                snapshot: snapshot_b64,
                end_version_vector: built.version_vector.clone(),
                revision: format!("online-seed-{document_id}"),
                updated_at: timestamp_iso.to_owned(),
            },
            None,
        )?;
        replace_document_container_links(tx, document_id, &[container_id], timestamp_iso)?;
        let _ = materialize_document_projections(
            tx,
            &built.doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: Some(document_id),
                container_id: Some(container_id),
                organization_id: Some(organization_id),
                icon: None,
                updated_at: timestamp_iso,
            },
        )?;
        Ok(())
    })?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn upload_vacant_seed_attachments<S, B, H, C, R, K>(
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
) -> Result<usize, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let held_projections = list_attachment_blob_projections(storage, local_id)?;
    let held_slots: BTreeSet<&str> = held_projections
        .iter()
        .filter(|p| p.detached_at.is_none())
        .map(|p| p.slot_id.as_str())
        .collect();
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
        let pending = PendingAttachmentRecord {
            local_id: local_id.to_owned(),
            slot_id: att.intent.slot_id.clone(),
            name: att.intent.name.clone(),
            mime_type: att.intent.mime_type.clone(),
            storage_key,
            byte_length: i64::try_from(att.intent.byte_length).unwrap_or(i64::MAX),
            content_sha256: att.intent.content_sha256.clone(),
            created_at: timestamp_iso.to_owned(),
            requeued: false,
            upload: None,
        };
        upsert_pending_attachment(storage, &pending)?;
        let access_clone = access_material.clone();
        let vv = version_vector.to_owned();
        let _ = upload_and_bind_document_attachment(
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
            |_client| Ok(access_clone.clone()),
            |_client, _refresh| {
                Ok(Some(VerifiedDocumentBindVersion {
                    document_version_vector: vv.clone(),
                    processed_through_update_id: None,
                }))
            },
        )?;
        uploaded += 1;
    }
    Ok(uploaded)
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
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v >= 1)
        .unwrap_or(1);

    let mut path_refs = Vec::with_capacity(path.len());
    let mut path_hashes = Vec::with_capacity(path.len());
    for entry in path {
        let mh = entry
            .get("manifestHash")
            .and_then(Value::as_str)
            .ok_or_else(|| SeedError::InvalidSpec("path bundle missing manifestHash".to_owned()))?;
        let cid = entry
            .get("state")
            .and_then(|s| s.get("containerId"))
            .and_then(Value::as_str)
            .unwrap_or(container_id);
        path_refs.push(json!({ "containerId": cid, "manifestHash": mh }));
        path_hashes.push(mh.to_owned());
    }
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
