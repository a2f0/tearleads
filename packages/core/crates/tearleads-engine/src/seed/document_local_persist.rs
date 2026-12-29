//! Atomic SQLite persistence helper for [`super::document_builder::create_seeded_document_local`].

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, upsert_attachment_blob_projection,
    upsert_pending_attachment,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    append_history_updates, get_history_checkpoint, save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::crdt::{encode_base64, get_import_blob_metadata};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::document_write::random_uuid_v4;

use super::SeedError;
use super::document_builder::{BuiltSeedDocument, LocalSeedDocumentParams};
use super::runner_local_v9::SeedDeterministicRng;

/// Shared queued-local `DocumentHistoryUpdate` constructor for initial seeds,
/// member additions, owner self-contact merges, and local org-profile renames.
#[inline(never)]
pub(super) fn build_queued_history_row(
    rng: &mut SeedDeterministicRng,
    provenance: Option<super::deterministic::SeedProvenance>,
    local_id: &str,
    updates: &[u8],
    timestamp_iso: &str,
) -> Result<DocumentHistoryUpdate, SeedError> {
    let update_id = random_uuid_v4(rng)?;
    let meta = get_import_blob_metadata(updates)?;
    let id = provenance.map_or_else(
        || format!("local:{update_id}"),
        |p| p.format_update_id(&update_id),
    );
    Ok(DocumentHistoryUpdate {
        id,
        app_kind: "documents".to_owned(),
        local_id: local_id.to_owned(),
        update_data: encode_base64(updates),
        created_at: timestamp_iso.to_owned(),
        state: HistoryUpdateState::QueuedLocal {
            update_id,
            partial: Some(PartialVersionRange {
                start_version_vector: meta.partial_start_version_vector,
                end_version_vector: meta.partial_end_version_vector,
            }),
            rekey_count: 0,
        },
    })
}

pub(super) fn build_queued_initial_seed_update(
    signing_private_key: &[u8],
    local_id: &str,
    timestamp_iso: &str,
    runtime_peer_seed: Option<&str>,
    updates: &[u8],
) -> Result<Option<DocumentHistoryUpdate>, SeedError> {
    if updates.is_empty() {
        return Ok(None);
    }
    let salt = match runtime_peer_seed.filter(|s| !s.trim().is_empty()) {
        Some(rt) => format!("{timestamp_iso}:{rt}"),
        None => timestamp_iso.to_owned(),
    };
    let mut rng =
        SeedDeterministicRng::new(signing_private_key, "seed-doc-initial", local_id, &salt);
    Ok(Some(build_queued_history_row(
        &mut rng,
        Some(super::deterministic::SeedProvenance::Initial),
        local_id,
        updates,
        timestamp_iso,
    )?))
}

pub(super) fn persist_seeded_document_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    params: &LocalSeedDocumentParams<'_>,
    built: &BuiltSeedDocument,
    queued_initial: Option<&DocumentHistoryUpdate>,
    blob_records: &[AttachmentBlobProjectionRecord],
    pending_attachments: &[PendingAttachmentRecord],
) -> Result<(), SeedError> {
    let snapshot_b64 = encode_base64(&built.snapshot);
    let rev = format!("seed-{}", built.seed_tag.as_deref().unwrap_or("initial"));
    let link_key = params.document_id.unwrap_or(params.local_id);
    run_in_savepoint(storage, "seed_create_doc_local", |tx| {
        upsert_document(
            tx,
            &DocumentRecord {
                app_kind: "documents".to_owned(),
                local_id: params.local_id.to_owned(),
                document_id: params.document_id.map(str::to_owned),
                access_epoch: 1,
                access_state_hash: None,
                effective_access_level: "admin".to_owned(),
                last_commit_lsn: None,
                pending_base_version: Some(built.version_vector.clone()),
                pull_continuation: None,
                peer_salt: None,
                committed_version: None,
                recovery_generation: 0,
                recovery_document_id: None,
                snapshot_end_version: built.version_vector.clone(),
                restored_from_backup: false,
                sync_failure: DocumentSyncFailure::None,
                updated_at: params.timestamp_iso.to_owned(),
            },
        )?;
        let existing_rev =
            get_history_checkpoint(tx, "documents", params.local_id)?.map(|c| c.revision);
        let saved = save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: params.local_id.to_owned(),
                snapshot: snapshot_b64.clone(),
                end_version_vector: built.version_vector.clone(),
                revision: rev.clone(),
                updated_at: params.timestamp_iso.to_owned(),
            },
            existing_rev.as_deref(),
        )?;
        if !saved {
            return Err(RepoError::Conflict(format!(
                "history checkpoint CAS conflict seeding local document {}",
                params.local_id
            )));
        }
        replace_document_container_links(
            tx,
            link_key,
            &[params.container_id],
            params.timestamp_iso,
        )?;
        for rec in blob_records {
            upsert_attachment_blob_projection(tx, rec)?;
        }
        let _ = materialize_document_projections(
            tx,
            &built.doc,
            &DocumentMaterializationInput {
                local_id: params.local_id,
                document_id: params.document_id,
                container_id: Some(params.container_id),
                organization_id: Some(params.organization_id),
                icon: None,
                updated_at: params.timestamp_iso,
            },
        )?;
        if let Some(row) = queued_initial {
            append_history_updates(tx, std::slice::from_ref(row))?;
        }
        for pending in pending_attachments {
            upsert_pending_attachment(tx, pending)?;
        }
        Ok(())
    })?;
    Ok(())
}
