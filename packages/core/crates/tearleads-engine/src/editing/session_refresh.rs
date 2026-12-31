//! Storage refresh and atomic dirty-delta persistence helpers for live
//! [`super::session::DocumentSession`] instances.

use loro::{LoroDoc, PeerID};
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, delete_pending_attachment,
    list_attachment_blob_projections, list_pending_attachments, upsert_attachment_blob_projection,
    upsert_pending_attachment,
};
use tearleads_client::repos::documents::{
    DocumentRecord, get_document, get_document_projection, upsert_document,
};
use tearleads_client::repos::history::{
    append_history_updates, get_history_checkpoint, has_queued_history_updates,
    list_history_tail_updates,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use zeroize::Zeroizing;

use crate::crdt::document_shape::list_document_attachments;
use crate::crdt::{
    decode_base64, decode_version_vector, empty_version_vector, encode_version_vector,
    export_full_history_snapshot, export_updates_since, import_snapshot, import_updates,
    merge_version_vectors, satisfies_version_vector,
};
use crate::materializer::{
    DocumentMaterializationInput, ProjectionSliceChanges, SearchIndexMode,
    materialize_document_projections_with_search_mode,
};

use super::error::EditingError;
use super::session_persist::{HistoryRowSpec, build_history_row};
use super::session_types::{DOCUMENTS_APP_KIND, read_stored_document_icon};

pub(super) struct StorageRefreshOutcome {
    pub record: DocumentRecord,
    pub replaced_doc: Option<LoroDoc>,
    pub updated_peer_id: Option<PeerID>,
    pub container_id: Option<String>,
    pub organization_id: Option<String>,
    pub pending_base_version: String,
    pub last_durable_version: String,
    pub has_queued_updates: bool,
    pub birth_settled: bool,
}

fn merge_storage_history_into_doc<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &LoroDoc,
    app_kind: &str,
    local_id: &str,
) -> Result<(), EditingError> {
    if let Some(cp) = get_history_checkpoint(storage, app_kind, local_id)?
        && !cp.snapshot.is_empty()
    {
        let bytes = Zeroizing::new(decode_base64(&cp.snapshot)?);
        import_snapshot(doc, &bytes)?;
    }
    let tail_rows = list_history_tail_updates(storage, app_kind, local_id)?;
    if !tail_rows.is_empty() {
        let mut decoded = Vec::with_capacity(tail_rows.len());
        for row in &tail_rows {
            decoded.push(Zeroizing::new(decode_base64(&row.update_data)?));
        }
        import_updates(doc, &decoded)?;
    }
    Ok(())
}

fn remote_version_marker(
    fresh: &tearleads_client::repos::documents::DocumentRecord,
) -> Option<&str> {
    fresh
        .committed_version
        .as_deref()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            fresh
                .pending_base_version
                .as_deref()
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            (!fresh.snapshot_end_version.is_empty()).then_some(fresh.snapshot_end_version.as_str())
        })
}

/// Snapshot of open editing session fields needed to refresh from SQLite.
pub(super) struct SessionRefreshState<'a> {
    pub(super) peer_id: PeerID,
    pub(super) prev_peer_salt: Option<&'a str>,
    pub(super) app_kind: &'a str,
    pub(super) local_id: &'a str,
    pub(super) last_durable_version: &'a str,
    pub(super) pending_base_version: &'a str,
    pub(super) defer_initial_update: bool,
    pub(super) unsaved_local_edits: bool,
}

/// Refreshes an open session's metadata, authoritative container placement,
/// live queued-update status, and remote CRDT updates from SQLite without
/// discarding staged local edits.
///
/// Returns `Ok(None)` if the underlying `documents` row was deleted.
pub(super) fn refresh_session_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &LoroDoc,
    state: &SessionRefreshState<'_>,
) -> Result<Option<StorageRefreshOutcome>, EditingError> {
    let Some(fresh) = get_document(storage, state.app_kind, state.local_id)? else {
        return Ok(None);
    };
    let mut next_pending_base = state.pending_base_version.to_owned();
    let mut next_durable = state.last_durable_version.to_owned();
    let (mut replaced_doc, mut updated_peer_id) = (None, None);
    let last_durable = state.last_durable_version;
    let was_rebased = fresh.peer_salt.as_deref() != state.prev_peer_salt
        || (!last_durable.is_empty()
            && !fresh.snapshot_end_version.is_empty()
            && !satisfies_version_vector(Some(&fresh.snapshot_end_version), last_durable)
                .unwrap_or(true));
    if was_rebased {
        let old_vv = doc.oplog_vv();
        let mut next_doc = LoroDoc::new();
        merge_storage_history_into_doc(storage, &next_doc, state.app_kind, state.local_id)?;
        let committed_vv = decode_version_vector(fresh.committed_version.as_deref())?;
        let rebased_peer = if fresh.peer_salt.as_deref() == state.prev_peer_salt {
            state.peer_id
        } else {
            let is_new = |p: &PeerID| {
                *p != state.peer_id && !old_vv.contains_key(p) && !committed_vv.contains_key(p)
            };
            next_doc
                .oplog_vv()
                .keys()
                .copied()
                .find(is_new)
                .unwrap_or(state.peer_id)
        };
        next_doc
            .set_peer_id(rebased_peer)
            .map_err(|err| EditingError::Crdt(err.into()))?;
        if state.unsaved_local_edits && !state.last_durable_version.is_empty() {
            doc.commit();
            let durable_vv = decode_version_vector(Some(state.last_durable_version))?;
            let from = doc.vv_to_frontiers(&durable_vv);
            let durable_doc = LoroDoc::new();
            let snap = Zeroizing::new(export_full_history_snapshot(doc)?);
            import_snapshot(&durable_doc, &snap)?;
            durable_doc
                .checkout(&from)
                .map_err(|err| EditingError::Crdt(err.into()))?;
            crate::sync::carry_or_merge_doc_edits(
                &mut next_doc,
                &durable_doc,
                doc,
                &from,
                rebased_peer,
            )?;
            next_doc.commit();
        }
        next_durable.clone_from(&fresh.snapshot_end_version);
        if !state.defer_initial_update {
            next_pending_base.clear();
            next_pending_base.push_str(remote_version_marker(&fresh).unwrap_or_default());
        }
        if rebased_peer != state.peer_id {
            updated_peer_id = Some(rebased_peer);
        }
        replaced_doc = Some(next_doc);
    } else if fresh.snapshot_end_version != state.last_durable_version {
        merge_storage_history_into_doc(storage, doc, state.app_kind, state.local_id)?;
        next_durable.clone_from(&fresh.snapshot_end_version);
        if !state.defer_initial_update
            && let Some(marker) = remote_version_marker(&fresh)
        {
            next_pending_base = merge_version_vectors(&[state.pending_base_version, marker])?;
        }
    }
    // The birth that this session holds back was queued without it, so its next
    // update starts after what was queued, and after what came in since then.
    if state.defer_initial_update
        && let Some(released) = fresh.pending_base_version.as_deref()
        && !released.is_empty()
        && released != empty_version_vector()
    {
        let marker = remote_version_marker(&fresh).unwrap_or(released);
        next_pending_base = merge_version_vectors(&[&next_pending_base, released, marker])?;
    }
    let projection = if state.app_kind == DOCUMENTS_APP_KIND {
        get_document_projection(storage, state.local_id)?
    } else {
        None
    };
    let has_queued_updates = has_queued_history_updates(storage, state.app_kind, state.local_id)?;
    let birth_settled = has_queued_updates
        || fresh.document_id.is_some()
        || (!next_pending_base.is_empty() && next_pending_base != empty_version_vector());
    Ok(Some(StorageRefreshOutcome {
        record: fresh,
        replaced_doc,
        updated_peer_id,
        container_id: projection.as_ref().and_then(|p| p.container_id.clone()),
        organization_id: projection.as_ref().and_then(|p| p.organization_id.clone()),
        pending_base_version: next_pending_base,
        last_durable_version: next_durable,
        has_queued_updates,
        birth_settled,
    }))
}

pub(super) struct DeltaPersistInput<'a> {
    pub doc: &'a LoroDoc,
    pub app_kind: &'a str,
    pub local_id: &'a str,
    pub container_id: Option<&'a str>,
    pub organization_id: Option<&'a str>,
    pub pending_base_version: &'a str,
    pub last_durable_version: &'a str,
    pub unsaved_local_edits: bool,
    pub effective_defer: bool,
    pub search_index_mode: SearchIndexMode,
    pub attachment_projections: &'a [AttachmentBlobProjectionRecord],
    pub now_iso: &'a str,
}

pub(super) struct DeltaPersistResult {
    pub updated_record: Option<DocumentRecord>,
    pub container_id: Option<String>,
    pub organization_id: Option<String>,
    pub current_vv: String,
    pub queued_update_id: Option<String>,
    pub has_queued_updates: bool,
    pub search_index_deferred: bool,
    pub slice_changes: ProjectionSliceChanges,
}

/// Persists attachment blob projections and keeps `document_pending_attachments`
/// and detached markers in lockstep with the document's live Loro attachment slots.
///
/// # Errors
/// Returns [`RepoError`] if any SQLite read or write fails.
#[inline(never)]
pub fn persist_attachment_projections_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    doc: &LoroDoc,
    local_id: &str,
    attachment_projections: &[AttachmentBlobProjectionRecord],
    now_iso: &str,
) -> Result<(), RepoError> {
    let live_attachments = list_document_attachments(doc);
    for att in attachment_projections {
        upsert_attachment_blob_projection(tx, att)?;
        if att.blob_id.is_none() && att.detached_at.is_none() {
            let name = live_attachments
                .iter()
                .find(|live| live.slot_id == att.slot_id)
                .map_or_else(|| att.slot_id.clone(), |live| live.name.clone());
            upsert_pending_attachment(
                tx,
                &PendingAttachmentRecord {
                    local_id: att.local_id.clone(),
                    slot_id: att.slot_id.clone(),
                    name,
                    mime_type: att.mime_type.clone(),
                    storage_key: att.storage_key.clone(),
                    byte_length: att.byte_length,
                    content_sha256: att.content_sha256.clone(),
                    created_at: att.updated_at.clone(),
                    requeued: false,
                    upload: None,
                },
            )?;
        }
    }
    for pending in list_pending_attachments(tx, local_id)? {
        if !live_attachments
            .iter()
            .any(|live| live.slot_id == pending.slot_id)
        {
            let _ = delete_pending_attachment(tx, local_id, &pending.slot_id)?;
        }
    }
    for mut proj in list_attachment_blob_projections(tx, local_id)? {
        if proj.detached_at.is_none()
            && !live_attachments
                .iter()
                .any(|live| live.slot_id == proj.slot_id)
        {
            proj.detached_at = Some(now_iso.to_owned());
            upsert_attachment_blob_projection(tx, &proj)?;
        }
    }
    Ok(())
}

fn materialize_session_delta_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    fresh: &DocumentRecord,
    input: &DeltaPersistInput<'_>,
    icon: Option<&str>,
) -> Result<(Option<String>, Option<String>, ProjectionSliceChanges), RepoError> {
    if input.app_kind != DOCUMENTS_APP_KIND {
        return Ok((None, None, ProjectionSliceChanges::default()));
    }
    let existing_proj = get_document_projection(tx, &fresh.local_id)?;
    let effective_cid = existing_proj.as_ref().map_or_else(
        || input.container_id.map(str::to_owned),
        |p| p.container_id.clone(),
    );
    let effective_org = existing_proj.as_ref().map_or_else(
        || input.organization_id.map(str::to_owned),
        |p| p.organization_id.clone(),
    );
    let mat = materialize_document_projections_with_search_mode(
        tx,
        input.doc,
        &DocumentMaterializationInput {
            local_id: &fresh.local_id,
            document_id: fresh.document_id.as_deref(),
            container_id: effective_cid.as_deref(),
            organization_id: effective_org.as_deref(),
            icon,
            updated_at: input.now_iso,
        },
        input.search_index_mode,
    )?;
    persist_attachment_projections_in_tx(
        tx,
        input.doc,
        &fresh.local_id,
        input.attachment_projections,
        input.now_iso,
    )?;
    Ok((effective_cid, effective_org, mat.slice_changes))
}

pub(super) fn persist_session_delta<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    input: &DeltaPersistInput<'_>,
) -> Result<DeltaPersistResult, EditingError> {
    let current_vv = encode_version_vector(input.doc);
    let export_from = if input.effective_defer {
        input.last_durable_version
    } else {
        input.pending_base_version
    };
    // `LoroDoc::export(ExportMode::updates(&vv))` still emits a non-empty binary
    // header when `vv` already covers `oplog_vv()`, so check version-vector
    // coverage before exporting to avoid queuing empty 0-op history rows.
    let has_unexported_ops =
        !satisfies_version_vector(Some(export_from), &current_vv).unwrap_or(false);
    let (history_row, queued_update_id) = if has_unexported_ops {
        let mut delta = export_updates_since(input.doc, Some(export_from))?;
        build_history_row(
            rng,
            &mut delta,
            &HistoryRowSpec {
                app_kind: input.app_kind,
                local_id: input.local_id,
                start_vv: export_from,
                end_vv: &current_vv,
                defer_sync: input.effective_defer,
                now_iso: input.now_iso,
            },
        )?
    } else {
        (None, None)
    };

    if history_row.is_none()
        && !input.unsaved_local_edits
        && input.attachment_projections.is_empty()
    {
        let has_queued = has_queued_history_updates(storage, input.app_kind, input.local_id)?;
        return Ok(DeltaPersistResult {
            updated_record: None,
            container_id: input.container_id.map(str::to_owned),
            organization_id: input.organization_id.map(str::to_owned),
            current_vv,
            queued_update_id: None,
            has_queued_updates: has_queued,
            search_index_deferred: false,
            slice_changes: ProjectionSliceChanges::default(),
        });
    }

    let icon = read_stored_document_icon(input.doc);
    let (next_record, next_cid, next_org_id, has_queued_updates, slice_changes) =
        run_in_savepoint(storage, "doc_session_commit", |tx| {
            let mut fresh = get_document(tx, input.app_kind, input.local_id)?.ok_or_else(|| {
                RepoError::InvalidInput(format!("document '{}' was deleted", input.local_id))
            })?;
            if !fresh.snapshot_end_version.is_empty()
                && !satisfies_version_vector(Some(&current_vv), &fresh.snapshot_end_version)
                    .unwrap_or(false)
            {
                return Err(RepoError::Conflict(format!(
                    "session '{}' version vector is behind stored snapshot_end_version",
                    input.local_id
                )));
            }
            fresh.snapshot_end_version.clone_from(&current_vv);
            fresh.pending_base_version = Some(if input.effective_defer {
                input.pending_base_version.to_owned()
            } else {
                current_vv.clone()
            });
            input.now_iso.clone_into(&mut fresh.updated_at);

            let _ = upsert_document(tx, &fresh)?;
            if let Some(ref row) = history_row {
                append_history_updates(tx, std::slice::from_ref(row))?;
            }
            let (resolved_cid, resolved_org, changes) =
                materialize_session_delta_in_tx(tx, &fresh, input, icon.as_deref())?;
            let has_queued = has_queued_history_updates(tx, &fresh.app_kind, &fresh.local_id)?;
            Ok((fresh, resolved_cid, resolved_org, has_queued, changes))
        })?;

    Ok(DeltaPersistResult {
        updated_record: Some(next_record),
        container_id: next_cid,
        organization_id: next_org_id,
        current_vv,
        queued_update_id,
        has_queued_updates,
        search_index_deferred: input.app_kind == DOCUMENTS_APP_KIND
            && input.search_index_mode == SearchIndexMode::Defer,
        slice_changes,
    })
}
