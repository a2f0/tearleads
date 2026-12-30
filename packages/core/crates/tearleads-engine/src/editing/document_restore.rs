//! Forward-only CRDT document content restore (`restoreDocumentContent`),
//! matching `packages/client-sdk/src/data/documents/documentRestore.ts`.
//!
//! Restores text, structured fields, rows (assigning fresh UUIDs to re-added
//! rows so concurrent restores merge cleanly), optional icon, and missing or
//! replaced attachment references from either a historical
//! `DocumentHistoryViewer` stop or an explicit content payload.

#[path = "document_restore_files.rs"]
mod files;

use tearleads_core::canonical::StringMap;

use loro::PeerID;
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::documents::{get_document, get_document_projection, upsert_document};
use tearleads_client::repos::history::append_history_updates;
use tearleads_client::repos::run_in_savepoint;

use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::{
    DEFAULT_DOCUMENT_KIND, DOCUMENT_TEXT_KEY, DocumentAttachment, DocumentRowAttribution,
    list_document_attachments, list_document_rows, read_document_kind, read_document_text,
    read_raw_structured_fields,
};
use crate::crdt::{encode_version_vector, export_updates_since};
use crate::materializer::{
    DocumentMaterializationInput, ProjectionSliceChanges, materialize_document_projections,
};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::error::EditingError;
use super::history::DocumentHistoryViewer;
use super::session_ops::{
    add_attachments_no_commit, apply_field_patch_no_commit, delete_row_no_commit,
    upsert_row_no_commit,
};
use super::session_persist::{HistoryRowSpec, build_history_row};
use super::session_refresh::persist_attachment_projections_in_tx;
use super::session_types::{
    DOCUMENTS_APP_KIND, can_write_effective_access_level, normalize_icon_id,
    read_stored_document_icon, write_stored_document_icon_no_commit,
};

/// One structured row payload to restore.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreDocumentRow {
    /// Original row identifier (matched against live rows; re-added rows receive a fresh UUID).
    pub id: String,
    /// User field map for the row.
    pub fields: StringMap<String>,
}

/// Explicit content payload to restore into a document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreDocumentPayload {
    /// Target plain body text.
    pub text: String,
    /// Target structured fields (ignored for `note` documents).
    pub structured_fields: StringMap<String>,
    /// Target structured rows.
    pub rows: Vec<RestoreDocumentRow>,
    /// Optional icon update (`Some(None)` clears icon, `Some(Some(slug))` sets it, `None` leaves unchanged).
    pub icon: Option<Option<String>>,
    /// Optional attachment metadata entries to re-attach if absent in the live
    /// doc, or to put back if their file was replaced and this device holds it.
    pub attachments: Option<Vec<DocumentAttachment>>,
}

/// Source of content for [`restore_document_content`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestoreDocumentSource {
    /// Restore from a zero-based history stop index (`-1` restores empty pre-edit state).
    HistoryStop {
        /// Zero-based stop index from `inspectDocumentHistory`.
        stop_index: isize,
    },
    /// Restore from an explicit content payload.
    Explicit(RestoreDocumentPayload),
}

/// Input for [`restore_document_content`].
#[derive(Debug, Clone)]
pub struct RestoreDocumentInput<'a> {
    /// Local document id (`documents.local_id`).
    pub local_id: &'a str,
    /// Source snapshot or explicit payload.
    pub source: RestoreDocumentSource,
    /// Author user id for restored row `@createdBy`/`@updatedBy` attribution.
    pub author_user_id: &'a str,
    /// Deterministic CRDT peer id for the restoring device/user.
    pub peer_id: PeerID,
    /// Per-document peer salt paired with `peer_id` for `PeerClaim` binding.
    pub peer_salt: Option<&'a str>,
    /// Newly sampled `peer_salt` to persist on `documents.peer_salt` when previously absent.
    pub new_row_salt: Option<&'a str>,
    /// Optional enrolled device signer for embedding a signed `PeerClaim`.
    pub claim_signer: Option<&'a crate::sync::peer_claim::PeerClaimSigner>,
    /// ISO-8601 commit timestamp.
    pub now_iso: &'a str,
}

/// Output of [`restore_document_content`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreDocumentResult {
    /// Local document id.
    pub local_id: String,
    /// Server document id, if synced.
    pub document_id: Option<String>,
    /// Whether any CRDT content changed.
    pub changed: bool,
    /// Queued outbox update id if a CRDT update was persisted.
    pub queued_update_id: Option<String>,
    /// Updated Loro version vector (canonical base64).
    pub version_vector: String,
    /// Materialized projection slice changes (FTS/calendar/contacts).
    pub slice_changes: ProjectionSliceChanges,
    /// Whether attachment entries were added or put back during restore.
    pub attachments_changed: bool,
    /// Current live attachment slot ids after restore.
    pub live_slot_ids: Vec<String>,
}

fn resolve_payload<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    source: RestoreDocumentSource,
) -> Result<RestoreDocumentPayload, EditingError> {
    match source {
        RestoreDocumentSource::Explicit(payload) => Ok(payload),
        RestoreDocumentSource::HistoryStop { stop_index } => {
            let Some(mut viewer) =
                DocumentHistoryViewer::open_from_storage(storage, DOCUMENTS_APP_KIND, local_id)?
            else {
                return Err(EditingError::DocumentNotFound(local_id.to_owned()));
            };
            let view = viewer.view_at(stop_index)?;
            Ok(RestoreDocumentPayload {
                text: view.text,
                structured_fields: view.structured_fields,
                rows: view
                    .rows
                    .into_iter()
                    .map(|r| RestoreDocumentRow {
                        id: r.id,
                        fields: r.fields,
                    })
                    .collect(),
                icon: Some(view.icon),
                attachments: Some(view.attachments),
            })
        }
    }
}

/// What a restore changed in the document.
struct AppliedRestore {
    changed: bool,
    attachments_changed: bool,
    replaced_files: Vec<DocumentAttachment>,
}

fn apply_restore_payload<R: RngPort + ?Sized, B: BlobStorePort + ?Sized>(
    doc: &loro::LoroDoc,
    rng: &mut R,
    blobs: Option<&mut B>,
    payload: &RestoreDocumentPayload,
    attribution: &DocumentRowAttribution,
) -> Result<AppliedRestore, EditingError> {
    let mut changed = false;

    if read_document_text(doc) != payload.text {
        doc.get_text(DOCUMENT_TEXT_KEY)
            .update(&payload.text, loro::UpdateOptions::default())
            .map_err(|err| crate::crdt::EngineCrdtError::Loro(err.to_string()))?;
        changed = true;
    }

    if read_document_kind(doc) != DEFAULT_DOCUMENT_KIND {
        let current_raw = read_raw_structured_fields(doc);
        let mut all_keys =
            tearleads_core::canonical::StringSet::from_iter(current_raw.keys().cloned());
        all_keys.extend(payload.structured_fields.keys().cloned());
        let mut patch: tearleads_core::canonical::StringMap<Option<String>> =
            tearleads_core::canonical::StringMap::new();
        for key in all_keys {
            let wanted = payload.structured_fields.get(&key).cloned();
            let current_str = current_raw.get(&key).and_then(|v| match v {
                crate::crdt::document_shape::RawFieldValue::String(s) => Some(s.as_str()),
                _ => None,
            });
            if current_str != wanted.as_deref() {
                let _ = patch.insert(key, wanted);
            }
        }
        if apply_field_patch_no_commit(doc, &patch)? {
            changed = true;
        }
    }

    let current_rows = list_document_rows(doc);
    let current_ids =
        tearleads_core::canonical::StringSet::from_iter(current_rows.iter().map(|r| r.id.clone()));
    let target_by_id = tearleads_core::canonical::StringMap::from_pairs(
        payload.rows.iter().map(|r| (r.id.clone(), r)),
    );
    for cur in &current_rows {
        if let Some(wanted) = target_by_id.get(cur.id.as_str()) {
            if upsert_row_no_commit(doc, &cur.id, &wanted.fields, true, attribution)? {
                changed = true;
            }
        } else if delete_row_no_commit(doc, &cur.id)? {
            changed = true;
        }
    }
    for wanted in &payload.rows {
        if !current_ids.contains(&wanted.id) {
            let fresh_row_id = random_uuid_v4(rng)?;
            if upsert_row_no_commit(doc, &fresh_row_id, &wanted.fields, true, attribution)? {
                changed = true;
            }
        }
    }

    if let Some(ref target_icon) = payload.icon {
        let normalized = normalize_icon_id(target_icon.as_deref());
        if read_stored_document_icon(doc) != normalized
            && write_stored_document_icon_no_commit(doc, normalized.as_deref())?
        {
            changed = true;
        }
    }

    let mut attachments_changed = false;
    let mut replaced_files = Vec::new();
    if let Some(ref target_attachments) = payload.attachments {
        replaced_files = files::restore_replaced_entries(doc, blobs, target_attachments)?;
        if !replaced_files.is_empty() {
            changed = true;
            attachments_changed = true;
        }
        let live_slots = tearleads_core::canonical::StringSet::from_iter(
            list_document_attachments(doc)
                .into_iter()
                .map(|a| a.slot_id),
        );
        let missing: Vec<DocumentAttachment> = target_attachments
            .iter()
            .filter(|a| !live_slots.contains(&a.slot_id))
            .cloned()
            .collect();
        if !missing.is_empty() && add_attachments_no_commit(doc, &missing)? {
            changed = true;
            attachments_changed = true;
        }
    }

    Ok(AppliedRestore {
        changed,
        attachments_changed,
        replaced_files,
    })
}

#[inline(never)]
fn maybe_embed_restore_peer_claim<R: RngPort + ?Sized>(
    doc: &loro::LoroDoc,
    rng: &mut R,
    doc_row: &tearleads_client::repos::documents::DocumentRecord,
    input: &RestoreDocumentInput<'_>,
) {
    if let (Some(signer), Some(salt), Some(scope_doc_id)) = (
        input.claim_signer,
        input.peer_salt,
        crate::sync::peer_claim::resolve_peer_claim_document_id(
            DOCUMENTS_APP_KIND,
            input.local_id,
            doc_row.document_id.as_deref(),
            doc_row.recovery_document_id.as_deref(),
        ),
    ) {
        let mut hedge = zeroize::Zeroizing::new([0_u8; 32]);
        if rng.fill_bytes(&mut *hedge).is_ok() {
            let _ = crate::sync::peer_claim::ensure_peer_claim_in_doc_with_hedge(
                doc,
                input.peer_id,
                &scope_doc_id,
                salt,
                signer,
                input.now_iso,
                &hedge,
            );
        }
    }
}

#[inline(never)]
fn persist_restored_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &loro::LoroDoc,
    doc_row: &tearleads_client::repos::documents::DocumentRecord,
    history_row: Option<&tearleads_client::repos::history::DocumentHistoryUpdate>,
    replaced_files: &[DocumentAttachment],
    input: &RestoreDocumentInput<'_>,
) -> Result<ProjectionSliceChanges, EditingError> {
    let proj = get_document_projection(storage, input.local_id)?;
    let icon = read_stored_document_icon(doc);
    let slice_changes = run_in_savepoint(storage, "restore_document_content", |tx| {
        let _ = upsert_document(tx, doc_row)?;
        if let Some(row) = history_row {
            append_history_updates(tx, std::slice::from_ref(row))?;
        }
        let mat = materialize_document_projections(
            tx,
            doc,
            &DocumentMaterializationInput {
                local_id: input.local_id,
                document_id: doc_row.document_id.as_deref(),
                container_id: proj.as_ref().and_then(|p| p.container_id.as_deref()),
                organization_id: proj.as_ref().and_then(|p| p.organization_id.as_deref()),
                icon: icon.as_deref(),
                updated_at: input.now_iso,
            },
        )?;
        if !replaced_files.is_empty() {
            let rows = files::restored_file_rows(input.local_id, replaced_files, input.now_iso);
            persist_attachment_projections_in_tx(tx, doc, input.local_id, &rows, input.now_iso)?;
        }
        Ok(mat.slice_changes)
    })?;
    Ok(slice_changes)
}

/// Restores a live document's content forward-only (preserving full history and
/// assigning fresh UUIDs to re-added rows), updates local projections/FTS5/
/// calendar/contacts, and queues a local sync update atomically. A replaced file
/// comes back only if `blobs` holds it; its upload is queued in the same step.
///
/// # Errors
/// Returns [`EditingError`] on missing/read-only/purged document, out-of-range
/// history stop, CRDT failure, or SQLite error.
pub fn restore_document_content<S, R, B>(
    storage: &mut S,
    rng: &mut R,
    blobs: Option<&mut B>,
    input: &RestoreDocumentInput<'_>,
) -> Result<RestoreDocumentResult, EditingError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    let mut doc_row = get_document(storage, DOCUMENTS_APP_KIND, input.local_id)?
        .ok_or_else(|| EditingError::DocumentNotFound(input.local_id.to_owned()))?;
    if let Some(ref sid) = doc_row.document_id
        && get_document_purge_checkpoint(storage, sid)?.is_some()
    {
        return Err(EditingError::RemotelyPurged(sid.clone()));
    }
    if !can_write_effective_access_level(&doc_row.effective_access_level) {
        return Err(EditingError::ReadOnlyAccess(input.local_id.to_owned()));
    }

    let payload = resolve_payload(storage, input.local_id, input.source.clone())?;
    let reconstructed = reconstruct_document_from_storage(
        storage,
        DOCUMENTS_APP_KIND,
        input.local_id,
        input.peer_id,
    )?;
    let doc = reconstructed.doc;
    let before_vv = encode_version_vector(&doc);
    let attribution = DocumentRowAttribution {
        user_id: input.author_user_id.to_owned(),
        at: input.now_iso.to_owned(),
    };
    let AppliedRestore {
        changed,
        attachments_changed,
        replaced_files,
    } = apply_restore_payload(&doc, rng, blobs, &payload, &attribution)?;

    if !changed {
        return Ok(RestoreDocumentResult {
            local_id: doc_row.local_id,
            document_id: doc_row.document_id,
            changed: false,
            queued_update_id: None,
            version_vector: before_vv,
            slice_changes: ProjectionSliceChanges::default(),
            attachments_changed: false,
            live_slot_ids: Vec::new(),
        });
    }

    maybe_embed_restore_peer_claim(&doc, rng, &doc_row, input);
    doc.commit();
    let end_vv = encode_version_vector(&doc);
    let mut delta = export_updates_since(&doc, Some(&before_vv))?;
    let (history_row, queued_update_id) = build_history_row(
        rng,
        &mut delta,
        &HistoryRowSpec {
            app_kind: DOCUMENTS_APP_KIND,
            local_id: input.local_id,
            start_vv: &before_vv,
            end_vv: &end_vv,
            defer_sync: false,
            now_iso: input.now_iso,
        },
    )?;

    if doc_row.peer_salt.is_none()
        && let Some(salt) = input.new_row_salt
    {
        doc_row.peer_salt = Some(salt.to_owned());
    }
    doc_row.snapshot_end_version.clone_from(&end_vv);
    doc_row.pending_base_version = Some(end_vv.clone());
    input.now_iso.clone_into(&mut doc_row.updated_at);

    let slice_changes = persist_restored_document(
        storage,
        &doc,
        &doc_row,
        history_row.as_ref(),
        &replaced_files,
        input,
    )?;

    let live_slot_ids: Vec<String> = list_document_attachments(&doc)
        .into_iter()
        .map(|a| a.slot_id)
        .collect();
    Ok(RestoreDocumentResult {
        local_id: doc_row.local_id,
        document_id: doc_row.document_id,
        changed: true,
        queued_update_id,
        version_vector: end_vv,
        slice_changes,
        attachments_changed,
        live_slot_ids,
    })
}
