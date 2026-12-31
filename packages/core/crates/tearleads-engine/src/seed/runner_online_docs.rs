//! Online seeded document creation and local SQLite persistence helpers.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, replace_document_container_links,
    upsert_document,
};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::blobs::BlobStorePort;
use crate::crdt::encode_base64;
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::SyncError;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::document_write::{DocumentCreatePlanExpectation, create_document_on_server};
use crate::sync::http::SyncHttpClient;
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::deterministic::derive_stable_document_id;
use super::document_builder::{
    BuiltSeedDocument, SeedDocumentBuildInput, build_seeded_document_create_plan,
    build_seeded_loro_document,
};
use super::document_online_recovery::{
    FoundingContentCheck, OnlineDocRecoveryTarget, recover_409_online_document,
};
use super::documents::{
    OWNER_SEED_DOCUMENT_KEY, PreparedAttachment, SeedDocument, continuity_seed_tag,
    prepare_continuity_attachments, with_continuity_avatar,
};
use super::held_containers::current_container_projection;
use super::runner_online::{SeedContinuityOnlineInput, SeedContinuityOnlineReport};
use super::runner_online_attachments::{
    resume_existing_doc_vacant_attachments, upload_vacant_seed_attachments,
};
use super::runner_online_purge::verify_and_pin_purged_online_document;
use super::spec::{LoadedContinuityAssets, SeedAssetSource};

/// Creates the document `local_id` names unless this device, or the API, already
/// has it, uploading its attachments. A permanently deleted one stays deleted.
#[allow(clippy::too_many_arguments)]
pub(super) fn seed_one_document_online<S, B, H, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    assets: &LoadedContinuityAssets,
    local_id: &str,
    doc_spec: &SeedDocument,
    container_id: &str,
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
    if let Some(existing) = get_document(storage, "documents", local_id)? {
        if matches!(
            existing.sync_failure,
            DocumentSyncFailure::RemotelyPurged { .. }
        ) {
            report.documents_skipped_purged += 1;
            return Ok(());
        }
        if let Some(existing_doc_id) = existing.document_id.as_deref() {
            if existing.access_state_hash.is_none() {
                return Err(SeedError::InvalidSpec(format!(
                    "local seeded document {local_id} ({existing_doc_id}) has no synced access_state_hash; offline demo seeding and online API seeding must use separate databases"
                )));
            }
            report.documents_skipped_existing += 1;
            if doc_spec.key != OWNER_SEED_DOCUMENT_KEY && !doc_spec.attachments.is_empty() {
                let prepared = prepare_continuity_attachments(
                    local_id,
                    doc_spec,
                    &assets.manifest_entries,
                    asset_source,
                )?;
                report.attachments_uploaded += resume_existing_doc_vacant_attachments(
                    storage,
                    blob_store,
                    sync_client,
                    crypto,
                    rng,
                    &existing,
                    existing_doc_id,
                    local_id,
                    container_id,
                    &prepared,
                    input,
                    timestamp_iso,
                )?;
            }
            return Ok(());
        }
    }

    let document_id = derive_stable_document_id(local_id);
    if get_document_purge_checkpoint(storage, &document_id)?.is_some() {
        report.documents_skipped_purged += 1;
        return Ok(());
    }
    let prepared =
        prepare_continuity_attachments(local_id, doc_spec, &assets.manifest_entries, asset_source)?;
    let doc_with_avatar = with_continuity_avatar(doc_spec, &prepared);
    let seed_tag = continuity_seed_tag(&doc_with_avatar, &prepared);
    let built = build_seeded_loro_document(&SeedDocumentBuildInput {
        local_id,
        document: &doc_with_avatar,
        attachments: &prepared,
        seed_tag: Some(&seed_tag),
        signing_private_key: input.signing_private_key,
        writer_user_id: &input.mutation_ctx.author.signer_user_id,
        timestamp_iso,
        runtime_peer_seed: None,
        strict_validation: true,
    })?;
    let container_proj = current_container_projection(
        storage,
        sync_client,
        held_citations,
        &mut input.container_projections,
        container_id,
        &input.mutation_ctx,
    )?;
    let plan = build_seeded_document_create_plan(
        crypto,
        rng,
        container_proj.as_value(),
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
        held_citations,
        local_id,
        container_id,
        container_proj.as_value(),
        &doc_with_avatar,
        &seed_tag,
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
    held_citations: &mut HeldProjectionCitations,
    local_id: &str,
    container_id: &str,
    container_proj: &Value,
    doc_with_avatar: &SeedDocument,
    seed_tag: &str,
    built: &BuiltSeedDocument,
    prepared: &[PreparedAttachment],
    plan: &super::document_builder::SeededDocumentCreatePlan,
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
                ack.seed_commit_lsn.as_deref(),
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
                    prepared,
                    input,
                    timestamp_iso,
                    false,
                )?;
            }
            Ok(())
        }
        Err(SyncError::HttpStatus(http)) if http.status == 409 => handle_409_recovered_doc(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            held_citations,
            local_id,
            &plan.document_id,
            container_id,
            container_proj,
            doc_with_avatar,
            seed_tag,
            prepared,
            input,
            timestamp_iso,
            report,
        ),
        Err(SyncError::HttpStatus(http)) if http.status == 410 => {
            verify_and_pin_purged_online_document(
                storage,
                sync_client,
                &plan.document_id,
                input.organization_id,
                container_proj,
                &input.mutation_ctx,
                timestamp_iso,
            )?;
            report.documents_skipped_purged += 1;
            Ok(())
        }
        Err(err) => Err(SeedError::Sync(err)),
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_409_recovered_doc<S, B, H, C, R, K>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    local_id: &str,
    document_id: &str,
    container_id: &str,
    container_proj: &Value,
    doc_with_avatar: &SeedDocument,
    seed_tag: &str,
    prepared: &[PreparedAttachment],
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
{
    let founding_check = if doc_with_avatar.key == OWNER_SEED_DOCUMENT_KEY {
        FoundingContentCheck::OwnerSelfContact
    } else {
        FoundingContentCheck::Continuity {
            doc_spec: doc_with_avatar,
            seed_tag,
            prepared,
        }
    };
    let mut lane = SyncLanePorts::new(storage, sync_client, crypto, rng, held_citations);
    let recovered = match recover_409_online_document(
        &mut lane,
        &OnlineDocRecoveryTarget {
            local_id,
            document_id,
            fallback_container_id: container_id,
            container_projection: Some(container_proj),
            organization_id: input.organization_id,
        },
        &founding_check,
        &input.mutation_ctx,
        &mut input.known_keks,
        timestamp_iso,
    ) {
        Ok(rec) => rec,
        Err(SeedError::Sync(SyncError::HttpStatus(http))) if matches!(http.status, 404 | 410) => {
            verify_and_pin_purged_online_document(
                storage,
                sync_client,
                document_id,
                input.organization_id,
                container_proj,
                &input.mutation_ctx,
                timestamp_iso,
            )?;
            report.documents_skipped_purged += 1;
            return Ok(());
        }
        Err(err) => return Err(err),
    };
    report.documents_skipped_existing += 1;
    if !prepared.is_empty() && doc_with_avatar.key != OWNER_SEED_DOCUMENT_KEY {
        report.attachments_uploaded += upload_vacant_seed_attachments(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            local_id,
            &recovered.document_id,
            &recovered.manifest_hash,
            &recovered.version_vector,
            &recovered.linked_container_id,
            prepared,
            input,
            timestamp_iso,
            true,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn persist_online_seeded_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: &str,
    manifest_hash: &str,
    seed_commit_lsn: Option<&str>,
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
                last_commit_lsn: seed_commit_lsn.map(str::to_owned),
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
        let saved = save_history_checkpoint_cas(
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
        if !saved {
            return Err(RepoError::Conflict(format!(
                "history checkpoint CAS conflict persisting online seeded document {local_id}"
            )));
        }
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
