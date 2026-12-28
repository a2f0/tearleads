//! Local offline demo collaborative note and file addition persistence
//! helpers. Uses deterministic per-document peer IDs; local offline demo
//! additions are attributed to the local writer user ID.

use loro::LoroDoc;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    append_history_updates, get_history_checkpoint, save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::crdt::document_shape::DocumentRowAttribution;
use crate::crdt::{
    derive_peer_id, encode_base64, encode_version_vector, export_updates_since,
    get_import_blob_metadata, version_vectors_equal,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::SeedError;
use super::document_builder::{
    apply_file_addition_to_doc_with_options, apply_note_addition_to_doc,
};
use super::documents::resolve_file_addition_for_account;
use super::runner::LocalSeedSyncMode;
use super::runner_local_v9::SeedDeterministicRng;
use super::spec::{SeedFileAddition, SeedNoteAddition};

fn load_doc_for_local_addition<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    peer_prefix: &str,
    runtime_peer_seed: Option<&str>,
) -> Result<Option<(DocumentHistoryCheckpoint, LoroDoc, String)>, SeedError> {
    let Some(cp) = get_history_checkpoint(storage, "documents", local_id)? else {
        return Ok(None);
    };
    let peer_seed = match runtime_peer_seed.filter(|s| !s.trim().is_empty()) {
        Some(rt) => format!("{peer_prefix}:{rt}:{local_id}"),
        None => format!("{peer_prefix}:{local_id}"),
    };
    let doc = reconstruct_document_from_storage(
        storage,
        "documents",
        local_id,
        derive_peer_id(peer_seed.as_bytes()),
    )?
    .doc;
    let before_vv = encode_version_vector(&doc);
    Ok(Some((cp, doc, before_vv)))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn apply_local_note_additions<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    folder_id: &str,
    organization_id: &str,
    additions: &[SeedNoteAddition],
    signing_private_key: &[u8],
    runtime_peer_seed: Option<&str>,
    sync_mode: LocalSeedSyncMode,
    timestamp_iso: &str,
) -> Result<usize, SeedError> {
    let Some((cp, doc, before_vv)) =
        load_doc_for_local_addition(storage, local_id, "local-note-addition", runtime_peer_seed)?
    else {
        return Ok(0);
    };
    let mut applied = 0_usize;
    for add in additions {
        if apply_note_addition_to_doc(&doc, &add.text)? {
            applied += 1;
        }
    }
    if applied > 0 {
        doc.commit();
        persist_updated_local_doc(
            storage,
            local_id,
            folder_id,
            organization_id,
            &doc,
            &before_vv,
            &cp,
            signing_private_key,
            runtime_peer_seed,
            sync_mode,
            timestamp_iso,
        )?;
    }
    Ok(applied)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn apply_local_file_additions<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: &str,
    doc_kind: &str,
    folder_id: &str,
    organization_id: &str,
    additions: &[SeedFileAddition],
    relative_row_keys: &[String],
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    signing_private_key: &[u8],
    writer_user_id: &str,
    runtime_peer_seed: Option<&str>,
    sync_mode: LocalSeedSyncMode,
    timestamp_iso: &str,
) -> Result<usize, SeedError> {
    let Some((cp, doc, before_vv)) =
        load_doc_for_local_addition(storage, local_id, "local-file-addition", runtime_peer_seed)?
    else {
        return Ok(0);
    };
    let mut resolved = Vec::with_capacity(additions.len());
    for add in additions {
        resolved.push(resolve_file_addition_for_account(
            doc_kind,
            add,
            document_id,
            reference_date,
            resolve_assignee,
        )?);
    }
    let resolved_additions: Vec<SeedFileAddition> =
        resolved.iter().map(|(a, _)| a.clone()).collect();
    let mut applied = 0_usize;
    for (idx, (add, row_ids)) in resolved.iter().enumerate() {
        let later = resolved_additions.get(idx + 1..).unwrap_or(&[]);
        let attr = DocumentRowAttribution {
            user_id: writer_user_id.to_owned(),
            at: timestamp_iso.to_owned(),
        };
        if apply_file_addition_to_doc_with_options(
            &doc,
            add,
            later,
            row_ids,
            relative_row_keys,
            local_id,
            idx,
            signing_private_key,
            &attr,
        )? {
            applied += 1;
        }
    }
    if applied > 0 {
        doc.commit();
        persist_updated_local_doc(
            storage,
            local_id,
            folder_id,
            organization_id,
            &doc,
            &before_vv,
            &cp,
            signing_private_key,
            runtime_peer_seed,
            sync_mode,
            timestamp_iso,
        )?;
    }
    Ok(applied)
}

#[allow(clippy::too_many_arguments)]
fn persist_updated_local_doc<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    container_id: &str,
    organization_id: &str,
    doc: &LoroDoc,
    before_vv: &str,
    cp: &DocumentHistoryCheckpoint,
    signing_private_key: &[u8],
    runtime_peer_seed: Option<&str>,
    sync_mode: LocalSeedSyncMode,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let snapshot = crate::crdt::export_full_history_snapshot(doc)?;
    let vv = encode_version_vector(doc);
    let existing_row = get_document(storage, "documents", local_id)?;
    let document_id = existing_row.as_ref().and_then(|d| d.document_id.clone());
    let has_uncompacted_tail =
        !version_vectors_equal(Some(before_vv), Some(&cp.end_version_vector))?;
    let queued_delta = if sync_mode == LocalSeedSyncMode::DeviceFirstSync && before_vv != vv {
        let delta = export_updates_since(doc, Some(before_vv))?;
        if delta.is_empty() {
            None
        } else {
            let meta = get_import_blob_metadata(&delta)?;
            let salt = match runtime_peer_seed.filter(|s| !s.trim().is_empty()) {
                Some(rt) => format!("{timestamp_iso}:{rt}"),
                None => timestamp_iso.to_owned(),
            };
            let mut rng = SeedDeterministicRng::new(
                signing_private_key,
                "seed-doc-addition",
                local_id,
                &salt,
            );
            let update_id = random_uuid_v4(&mut rng)?;
            Some(DocumentHistoryUpdate {
                id: super::deterministic::SeedProvenance::Addition.format_update_id(&update_id),
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                update_data: encode_base64(&delta),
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
    } else {
        None
    };
    // When device-first sync queues the delta and uncompacted local edits exist,
    // keep the founding checkpoint intact so `cp.end_version_vector` still
    // cleanly separates seed ops from post-seed tail edits.
    let rewrite_checkpoint =
        !(sync_mode == LocalSeedSyncMode::DeviceFirstSync && has_uncompacted_tail);
    let next_revision = if has_uncompacted_tail {
        format!("local-add-{}", cp.revision)
    } else {
        format!("{}+add", cp.revision)
    };
    run_in_savepoint(storage, "seed_update_local_doc", |tx| {
        if rewrite_checkpoint {
            let saved = save_history_checkpoint_cas(
                tx,
                &DocumentHistoryCheckpoint {
                    app_kind: "documents".to_owned(),
                    local_id: local_id.to_owned(),
                    snapshot: encode_base64(&snapshot),
                    end_version_vector: vv.clone(),
                    revision: next_revision.clone(),
                    updated_at: timestamp_iso.to_owned(),
                },
                Some(&cp.revision),
            )?;
            if !saved {
                return Err(RepoError::Conflict(format!(
                    "history checkpoint CAS conflict updating seeded document {local_id}"
                )));
            }
        }
        if let Some(ref row) = queued_delta {
            append_history_updates(tx, std::slice::from_ref(row))?;
        }
        if let Some(mut row) = existing_row {
            row.snapshot_end_version.clone_from(&vv);
            row.pending_base_version = Some(vv.clone());
            row.updated_at = timestamp_iso.to_owned();
            upsert_document(tx, &row)?;
        }
        let _ = materialize_document_projections(
            tx,
            doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: document_id.as_deref(),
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
