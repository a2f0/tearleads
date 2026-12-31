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

use super::SeedError;
use super::deterministic::derive_stable_document_id;
use super::document_builder::{
    BuiltSeedDocument, SeedDocumentBuildInput, build_seeded_loro_document,
};
use super::document_online_recovery::{
    FoundingContentCheck, OnlineDocRecoveryTarget, recover_409_online_document,
};
use super::documents::{
    OWNER_SEED_DOCUMENT_KEY, PreparedAttachment, SeedDocument, continuity_seed_tag,
    prepare_continuity_attachments, with_continuity_avatar,
};
use super::held_containers::current_container_projection;
use super::resilience::{
    SeededDocCreateOutcome, SeededDocCreateTarget, create_seeded_document_with_recovery,
};
use super::runner_online::{OnlineDocExec, OnlineSeedCtx, SeedContinuityOnlineReport};
use super::runner_online_attachments::{
    SeedAttachmentDocTarget, resume_existing_doc_vacant_attachments, upload_vacant_seed_attachments,
};
use super::runner_online_purge::{PurgedSeedDocTarget, verify_and_pin_purged_online_document};
use super::spec::SeedAssetSource;

struct PreparedOnlineDoc<'a> {
    local_id: &'a str,
    container_id: &'a str,
    doc_with_avatar: &'a SeedDocument,
    seed_tag: &'a str,
    prepared: &'a [PreparedAttachment],
}

/// Creates the document `local_id` names unless this device, or the API, already
/// has it, uploading its attachments. A permanently deleted one stays deleted.
pub(super) fn seed_one_document_online<S, B, H, C, R, K, A>(
    ctx: &mut OnlineSeedCtx<'_, '_, '_, S, B, H, C, R, K, A>,
    local_id: &str,
    doc_spec: &SeedDocument,
    container_id: &str,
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
    if let Some(existing) = get_document(ctx.exec.lane.storage, "documents", local_id)? {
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
                    &ctx.assets.manifest_entries,
                    ctx.asset_source,
                )?;
                report.attachments_uploaded += resume_existing_doc_vacant_attachments(
                    &mut ctx.exec,
                    &existing,
                    existing_doc_id,
                    local_id,
                    container_id,
                    &prepared,
                )?;
            }
            return Ok(());
        }
    }

    let document_id = derive_stable_document_id(local_id);
    if get_document_purge_checkpoint(ctx.exec.lane.storage, &document_id)?.is_some() {
        report.documents_skipped_purged += 1;
        return Ok(());
    }
    let prepared = prepare_continuity_attachments(
        local_id,
        doc_spec,
        &ctx.assets.manifest_entries,
        ctx.asset_source,
    )?;
    let doc_with_avatar = with_continuity_avatar(doc_spec, &prepared);
    let seed_tag = continuity_seed_tag(&doc_with_avatar, &prepared);
    let built = build_seeded_loro_document(&SeedDocumentBuildInput {
        local_id,
        document: &doc_with_avatar,
        attachments: &prepared,
        seed_tag: Some(&seed_tag),
        signing_private_key: ctx.exec.input.signing_private_key,
        writer_user_id: &ctx.exec.input.mutation_ctx.author.signer_user_id,
        timestamp_iso: ctx.exec.timestamp_iso,
        runtime_peer_seed: None,
        strict_validation: true,
    })?;
    let doc = PreparedOnlineDoc {
        local_id,
        container_id,
        doc_with_avatar: &doc_with_avatar,
        seed_tag: &seed_tag,
        prepared: &prepared,
    };
    submit_and_persist_online_document(&mut ctx.exec, &document_id, &doc, &built, report)
}

fn submit_and_persist_online_document<S, B, H, C, R, K>(
    exec: &mut OnlineDocExec<'_, '_, '_, S, B, H, C, R, K>,
    document_id: &str,
    doc: &PreparedOnlineDoc<'_>,
    built: &BuiltSeedDocument,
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
    let initial_proj = current_container_projection(
        exec.lane.storage,
        exec.lane.client,
        exec.lane.held_citations,
        &mut exec.input.container_projections,
        doc.container_id,
        &exec.input.mutation_ctx,
        &mut exec.warmed_signers,
    )?
    .into_value();
    let target = SeededDocCreateTarget {
        local_id: doc.local_id,
        document_id,
        built,
        timestamp_iso: exec.timestamp_iso,
    };
    let outcome = create_seeded_document_with_recovery(
        &mut exec.lane,
        doc.container_id,
        initial_proj,
        &target,
        &exec.input.mutation_ctx,
        &mut exec.input.known_keks,
        &mut exec.warmed_signers,
    )?;
    let container_projection = outcome.container_projection().clone();
    exec.input
        .record_container_projection(doc.container_id, container_projection.clone());
    match outcome {
        SeededDocCreateOutcome::Created { ack, .. } => {
            persist_online_seeded_document(
                exec.lane.storage,
                built,
                &PersistOnlineSeedDoc {
                    local_id: doc.local_id,
                    document_id: &ack.id,
                    manifest_hash: &ack.manifest_hash,
                    seed_commit_lsn: ack.seed_commit_lsn.as_deref(),
                    container_id: Some(doc.container_id),
                    organization_id: exec.input.organization_id,
                    revision_prefix: "online-seed",
                },
                exec.timestamp_iso,
            )?;
            report.documents_created += 1;
            if !doc.prepared.is_empty() {
                report.attachments_uploaded += upload_vacant_seed_attachments(
                    exec,
                    &SeedAttachmentDocTarget {
                        local_id: doc.local_id,
                        document_id: &ack.id,
                        document_manifest_hash: &ack.manifest_hash,
                        version_vector: &built.version_vector,
                        container_id: doc.container_id,
                    },
                    doc.prepared,
                    false,
                )?;
            }
            Ok(())
        }
        SeededDocCreateOutcome::AlreadyExists { .. } => {
            handle_409_recovered_doc(exec, document_id, &container_projection, doc, report)
        }
        SeededDocCreateOutcome::Purged { .. } => {
            pin_purged_online_document(exec, document_id, &container_projection, report)
        }
    }
}

fn handle_409_recovered_doc<S, B, H, C, R, K>(
    exec: &mut OnlineDocExec<'_, '_, '_, S, B, H, C, R, K>,
    document_id: &str,
    container_projection: &Value,
    doc: &PreparedOnlineDoc<'_>,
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
    let founding_check = if doc.doc_with_avatar.key == OWNER_SEED_DOCUMENT_KEY {
        FoundingContentCheck::OwnerSelfContact
    } else {
        FoundingContentCheck::Continuity {
            doc_spec: doc.doc_with_avatar,
            seed_tag: doc.seed_tag,
            prepared: doc.prepared,
        }
    };
    let recovered = match recover_409_online_document(
        &mut exec.lane,
        &OnlineDocRecoveryTarget {
            local_id: doc.local_id,
            document_id,
            fallback_container_id: doc.container_id,
            container_projection: Some(container_projection),
            organization_id: exec.input.organization_id,
        },
        &founding_check,
        &exec.input.mutation_ctx,
        &mut exec.input.known_keks,
        &mut exec.warmed_signers,
        exec.timestamp_iso,
    ) {
        Ok(rec) => rec,
        Err(SeedError::Sync(SyncError::HttpStatus(http))) if matches!(http.status, 404 | 410) => {
            return pin_purged_online_document(exec, document_id, container_projection, report);
        }
        Err(err) => return Err(err),
    };
    report.documents_skipped_existing += 1;
    if !doc.prepared.is_empty() && doc.doc_with_avatar.key != OWNER_SEED_DOCUMENT_KEY {
        report.attachments_uploaded += upload_vacant_seed_attachments(
            exec,
            &SeedAttachmentDocTarget {
                local_id: doc.local_id,
                document_id: &recovered.document_id,
                document_manifest_hash: &recovered.manifest_hash,
                version_vector: &recovered.version_vector,
                container_id: &recovered.linked_container_id,
            },
            doc.prepared,
            true,
        )?;
    }
    Ok(())
}

fn pin_purged_online_document<S, B, H, C, R, K>(
    exec: &mut OnlineDocExec<'_, '_, '_, S, B, H, C, R, K>,
    document_id: &str,
    container_projection: &Value,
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
    verify_and_pin_purged_online_document(
        exec.lane.storage,
        exec.lane.client,
        &PurgedSeedDocTarget {
            document_id,
            organization_id: exec.input.organization_id,
            folder: container_projection,
            now_iso: exec.timestamp_iso,
        },
        &exec.input.mutation_ctx,
        &mut exec.warmed_signers,
    )?;
    report.documents_skipped_purged += 1;
    Ok(())
}

pub(super) struct PersistOnlineSeedDoc<'a> {
    pub(super) local_id: &'a str,
    pub(super) document_id: &'a str,
    pub(super) manifest_hash: &'a str,
    pub(super) seed_commit_lsn: Option<&'a str>,
    pub(super) container_id: Option<&'a str>,
    pub(super) organization_id: &'a str,
    pub(super) revision_prefix: &'a str,
}

pub(super) fn persist_online_seeded_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    built: &BuiltSeedDocument,
    doc: &PersistOnlineSeedDoc<'_>,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let snapshot_b64 = encode_base64(&built.snapshot);
    run_in_savepoint(storage, "seed_persist_online_doc", |tx| {
        upsert_document(
            tx,
            &DocumentRecord {
                app_kind: "documents".to_owned(),
                local_id: doc.local_id.to_owned(),
                document_id: Some(doc.document_id.to_owned()),
                access_epoch: 1,
                access_state_hash: Some(doc.manifest_hash.to_owned()),
                effective_access_level: "admin".to_owned(),
                last_commit_lsn: doc.seed_commit_lsn.map(str::to_owned),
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
                local_id: doc.local_id.to_owned(),
                snapshot: snapshot_b64,
                end_version_vector: built.version_vector.clone(),
                revision: format!("{}-{}", doc.revision_prefix, doc.document_id),
                updated_at: timestamp_iso.to_owned(),
            },
            None,
        )?;
        if !saved {
            return Err(RepoError::Conflict(format!(
                "history checkpoint CAS conflict persisting online seeded document {}",
                doc.local_id
            )));
        }
        if let Some(cid) = doc.container_id {
            replace_document_container_links(tx, doc.document_id, &[cid], timestamp_iso)?;
        }
        let _ = materialize_document_projections(
            tx,
            &built.doc,
            &DocumentMaterializationInput {
                local_id: doc.local_id,
                document_id: Some(doc.document_id),
                container_id: doc.container_id,
                organization_id: Some(doc.organization_id),
                icon: None,
                updated_at: timestamp_iso,
            },
        )?;
        Ok(())
    })?;
    Ok(())
}
