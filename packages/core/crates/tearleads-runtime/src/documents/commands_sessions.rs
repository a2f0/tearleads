//! Interactive CRDT document session, history/blame inspection, and bounded
//! FTS5/calendar/container index backfill command handlers for
//! `tearleads-engine-wasm`.

use tearleads_core::canonical::StringMap;

#[cfg(test)]
use serde_json::Value;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_engine::editing::{
    ApplySessionEditRequest, DOCUMENTS_APP_KIND, DocumentSessionCommitMode, DocumentSessionEdit,
    DocumentSessionSnapshot, OpenDocumentSessionOptions, SessionEditOutcome,
};
use tearleads_engine::materializer::ProjectionSliceChanges;
#[cfg(test)]
use tearleads_viewmodels::slice::SliceId;

use crate::documents::commands_doc_mutations::verify_attachment_blobs_raw;
use crate::documents::commands_documents::{
    auto_enqueue_document_sync, has_durable_attachment_work,
};
#[cfg(test)]
pub(crate) use crate::documents::commands_sessions_history::{
    cmd_apply_document_session_edit, cmd_close_document_session, cmd_inspect_document_history,
    cmd_open_document_session, cmd_run_index_backfill_batch,
};
use crate::documents::commands_sessions_parse::map_editing_error;
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;
use crate::sync::sync_stored_device::{
    resolve_active_peer_claim_signer, resolve_record_writer_for_signer,
};

pub(crate) struct OpenDocumentSessionCoreInput<'a> {
    pub(crate) local_id: &'a str,
    pub(crate) runtime_seed: &'a str,
    pub(crate) user_id: Option<&'a str>,
    pub(crate) app_kind: &'a str,
    pub(crate) document_id: Option<String>,
    pub(crate) container_id: Option<String>,
    pub(crate) organization_id: Option<String>,
    pub(crate) document_kind: Option<&'a str>,
    pub(crate) effective_access_level: Option<&'a str>,
    pub(crate) create_if_missing: bool,
    pub(crate) defer_initial_update: bool,
    pub(crate) initial_text: Option<String>,
    pub(crate) initial_fields: StringMap<String>,
    pub(crate) initial_icon: Option<String>,
    pub(crate) initial_seed_tag: Option<String>,
}

pub(crate) struct OpenDocumentSessionCoreOutput {
    pub(crate) snapshot: DocumentSessionSnapshot,
    pub(crate) files: StringMap<RecordedFile>,
    pub(crate) created: bool,
}

#[derive(Clone, Copy)]
pub(crate) enum SessionActionKind {
    Flush,
    SettleDeferredInitialUpdate,
    MarkRelinkedElsewhere,
}

pub(crate) struct ApplySessionCoreOutput {
    pub(crate) snapshot: DocumentSessionSnapshot,
    pub(crate) files: StringMap<RecordedFile>,
    pub(crate) persisted: bool,
    /// The edit was made for an older version of the document.
    pub(crate) overtaken: bool,
}

pub(crate) struct CloseSessionCoreOutput {
    pub(crate) closed: bool,
    pub(crate) discarded_unsaved_edits: bool,
}

/// The local file that a document's rows name for a slot.
pub(crate) struct RecordedFile {
    pub(crate) storage_key: String,
    pub(crate) content_sha256: String,
    pub(crate) waits_for_upload: bool,
}

/// The files on record by slot. One that waits for its upload is the newer one.
pub(crate) fn recorded_files<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    local_id: &str,
) -> Result<StringMap<RecordedFile>, RepoError> {
    let settled = list_attachment_blob_projections(storage, local_id)?;
    let waiting = list_pending_attachments(storage, local_id)?;
    let settled = settled
        .into_iter()
        .filter(|row| row.detached_at.is_none())
        .map(|row| (row.slot_id, row.storage_key, row.content_sha256, false));
    let waiting = waiting
        .into_iter()
        .map(|row| (row.slot_id, row.storage_key, row.content_sha256, true));
    let mut recorded = StringMap::new();
    for (slot_id, storage_key, content_sha256, waits_for_upload) in settled.chain(waiting) {
        let _ = recorded.insert(
            slot_id,
            RecordedFile {
                storage_key,
                content_sha256,
                waits_for_upload,
            },
        );
    }
    Ok(recorded)
}

fn load_session_files<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    local_id: &str,
    has_attachments: bool,
) -> StringMap<RecordedFile> {
    if !has_attachments {
        return StringMap::new();
    }
    recorded_files(storage, local_id).unwrap_or_default()
}

pub(crate) fn open_document_session_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    input: OpenDocumentSessionCoreInput<'_>,
) -> Result<OpenDocumentSessionCoreOutput, (&'static str, String)> {
    if input.app_kind != DOCUMENTS_APP_KIND {
        return Err((
            "invalid_params",
            format!("openDocumentSession only supports appKind '{DOCUMENTS_APP_KIND}'"),
        ));
    }
    let user_id = input.user_id.or_else(|| {
        state
            .sync
            .as_ref()
            .map(|r| r.engine.config().user_id.as_str())
    });
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let claim_signer = resolve_active_peer_claim_signer(&mut storage, state, user_id);
    let scope = tearleads_engine::sync::RecordWriterScope {
        app_kind: input.app_kind,
        local_id: input.local_id,
        document_id_hint: input.document_id.as_deref(),
        runtime_seed: input.runtime_seed,
        user_id,
        device_signing_public_key: claim_signer.as_ref().map(|s| s.public_key.as_slice()),
    };
    let writer = resolve_record_writer_for_signer(&mut storage, &mut rng, &scope)?;
    let existed_before = writer.new_row_salt.is_none();

    let mut options = OpenDocumentSessionOptions::new(input.local_id, writer.peer_id, now_iso);
    options.peer_salt = writer.new_row_salt;
    options.peer_claim_signer = claim_signer;
    input.app_kind.clone_into(&mut options.app_kind);
    options.document_id = input.document_id;
    options.container_id = input.container_id;
    let container_org_id = options
        .container_id
        .as_deref()
        .and_then(|cid| get_container(&mut storage, cid).ok().flatten())
        .map(|c| c.organization_id)
        .filter(|org| !org.is_empty());
    options.organization_id = container_org_id.or(input.organization_id);
    if let Some(kind) = input.document_kind {
        kind.clone_into(&mut options.document_kind);
    }
    if let Some(level) = input.effective_access_level {
        level.clone_into(&mut options.effective_access_level);
    }
    options.create_if_missing = input.create_if_missing;
    options.defer_initial_update = input.defer_initial_update;
    options.initial_text = input.initial_text;
    options.initial_fields = input.initial_fields;
    options.initial_icon = input.initial_icon;
    options.initial_seed_tag = input.initial_seed_tag;

    let snapshot = state
        .editing_sessions
        .open_session(&mut storage, &mut rng, &options)
        .map_err(|err| map_editing_error(&err))?;
    if !options.defer_initial_update && snapshot.queued_update_id.is_some() {
        let live_slot_ids: Vec<String> = snapshot
            .attachments
            .iter()
            .map(|a| a.slot_id.clone())
            .collect();
        auto_enqueue_document_sync(
            state,
            &mut storage,
            input.local_id,
            snapshot.document_id.as_deref(),
            &live_slot_ids,
            false,
        );
    }
    if !existed_before
        && snapshot.defer_initial_update
        && let Some(sync) = state.sync.as_mut()
    {
        sync.plan_birth_release(host.now_ms());
    }
    let files = load_session_files(
        &mut storage,
        input.local_id,
        !snapshot.attachments.is_empty(),
    );
    Ok(OpenDocumentSessionCoreOutput {
        snapshot,
        files,
        created: !existed_before,
    })
}

pub(crate) fn apply_session_action_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    local_id: &str,
    action: SessionActionKind,
) -> Result<ApplySessionCoreOutput, (&'static str, String)> {
    let now_ms = host.now_ms();
    let now_iso = format_epoch_ms_iso(now_ms);
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let pre_state = state
        .editing_sessions
        .get(local_id)
        .map(tearleads_engine::editing::DocumentSession::persistence_fingerprint);

    let (snapshot, persisted) = match action {
        SessionActionKind::Flush => {
            let snap = state
                .editing_sessions
                .flush_session_at(&mut storage, &mut rng, local_id, &now_iso, Some(now_ms))
                .map_err(|err| map_editing_error(&err))?;
            let persisted = did_session_persist(pre_state.as_ref(), &snap);
            (snap, persisted)
        }
        SessionActionKind::SettleDeferredInitialUpdate => {
            let snap = state
                .editing_sessions
                .settle_deferred_initial_update_at(
                    &mut storage,
                    &mut rng,
                    local_id,
                    &now_iso,
                    Some(now_ms),
                )
                .map_err(|err| map_editing_error(&err))?;
            let persisted = did_session_persist(pre_state.as_ref(), &snap);
            (snap, persisted)
        }
        SessionActionKind::MarkRelinkedElsewhere => {
            if !state.editing_sessions.mark_relinked_elsewhere(local_id) {
                return Err((
                    "session_not_open",
                    format!("no open document session for '{local_id}'"),
                ));
            }
            let Some(session) = state.editing_sessions.get(local_id) else {
                return Err((
                    "session_not_open",
                    format!("no open document session for '{local_id}'"),
                ));
            };
            (
                session.snapshot(None, ProjectionSliceChanges::default()),
                false,
            )
        }
    };
    if matches!(
        action,
        SessionActionKind::Flush | SessionActionKind::SettleDeferredInitialUpdate
    ) {
        let live_slot_ids: Vec<String> = snapshot
            .attachments
            .iter()
            .map(|a| a.slot_id.clone())
            .collect();
        let app_kind = state
            .sync
            .as_ref()
            .map_or(DOCUMENTS_APP_KIND, |s| s.engine.config().app_kind.as_str());
        let has_durable_work = persisted
            || has_queued_history_updates(&mut storage, app_kind, local_id).unwrap_or(false)
            || snapshot.document_id.as_deref().is_some_and(|doc_id| {
                has_durable_attachment_work(
                    &mut storage,
                    app_kind,
                    local_id,
                    doc_id,
                    &live_slot_ids,
                )
            });
        let attachment_touched = (matches!(action, SessionActionKind::Flush) || persisted)
            && state
                .editing_sessions
                .take_staged_attachment_edits(local_id);
        if has_durable_work {
            auto_enqueue_document_sync(
                state,
                &mut storage,
                local_id,
                snapshot.document_id.as_deref(),
                &live_slot_ids,
                attachment_touched,
            );
        }
    }
    let files = load_session_files(&mut storage, local_id, !snapshot.attachments.is_empty());
    Ok(ApplySessionCoreOutput {
        snapshot,
        files,
        persisted,
        overtaken: false,
    })
}

pub(crate) struct ApplySessionEditCoreInput<'a> {
    pub(crate) local_id: &'a str,
    pub(crate) edit: &'a DocumentSessionEdit,
    pub(crate) attachment_projections: &'a [AttachmentBlobProjectionRecord],
    pub(crate) commit_mode: DocumentSessionCommitMode,
    pub(crate) encryption: Option<(&'a [u8], &'a str)>,
    pub(crate) base_version: Option<&'a str>,
    pub(crate) now_iso: &'a str,
}

pub(crate) fn apply_session_edit_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    input: &ApplySessionEditCoreInput<'_>,
) -> Result<ApplySessionCoreOutput, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let pre_state = state
        .editing_sessions
        .get(input.local_id)
        .map(tearleads_engine::editing::DocumentSession::persistence_fingerprint);

    verify_attachment_blobs_raw(host, state, input.encryption, input.attachment_projections)?;

    let outcome = state
        .editing_sessions
        .apply_edit_request(
            &mut storage,
            &mut rng,
            &ApplySessionEditRequest {
                local_id: input.local_id,
                edit: input.edit,
                attachment_projections: input.attachment_projections,
                commit_mode: input.commit_mode,
                base_version: input.base_version,
                now_iso: input.now_iso,
                now_ms: Some(host.now_ms()),
            },
        )
        .map_err(|err| map_editing_error(&err))?;
    let overtaken = matches!(outcome, SessionEditOutcome::Overtaken(_));
    let snapshot = outcome.into_snapshot();
    let edit_att = !input.attachment_projections.is_empty() || edit_touches_attachments(input.edit);
    let persisted = !overtaken
        && input.commit_mode != DocumentSessionCommitMode::StageOnly
        && (did_session_persist(pre_state.as_ref(), &snapshot)
            || !input.attachment_projections.is_empty());
    if !overtaken && edit_att && input.commit_mode != DocumentSessionCommitMode::Immediate {
        state
            .editing_sessions
            .mark_staged_attachment_edits(input.local_id);
    }
    if !overtaken
        && input.commit_mode == DocumentSessionCommitMode::Immediate
        && (persisted || (!snapshot.defer_initial_update && snapshot.document_id.is_none()))
    {
        let attachment_touched = edit_att
            | state
                .editing_sessions
                .take_staged_attachment_edits(input.local_id);
        let live_slot_ids: Vec<String> = snapshot
            .attachments
            .iter()
            .map(|a| a.slot_id.clone())
            .collect();
        auto_enqueue_document_sync(
            state,
            &mut storage,
            input.local_id,
            snapshot.document_id.as_deref(),
            &live_slot_ids,
            attachment_touched,
        );
    }
    let files = load_session_files(
        &mut storage,
        input.local_id,
        !snapshot.attachments.is_empty(),
    );
    Ok(ApplySessionCoreOutput {
        snapshot,
        files,
        persisted,
        overtaken,
    })
}

fn edit_touches_attachments(edit: &DocumentSessionEdit) -> bool {
    match edit {
        DocumentSessionEdit::AddAttachments { .. }
        | DocumentSessionEdit::ReplaceAttachment { .. }
        | DocumentSessionEdit::RemoveAttachments { .. } => true,
        DocumentSessionEdit::Batch(edits) => edits.iter().any(edit_touches_attachments),
        _ => false,
    }
}

fn did_session_persist(
    pre: Option<&(bool, String, String)>,
    snap: &DocumentSessionSnapshot,
) -> bool {
    if snap.queued_update_id.is_some() {
        return true;
    }
    let Some((had_unsaved, prev_pending_base, prev_vv)) = pre else {
        return false;
    };
    (*had_unsaved && !snap.unsaved_local_edits)
        || snap.pending_base_version != *prev_pending_base
        || snap.version_vector != *prev_vv
}

pub(crate) fn close_document_session_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    local_id: &str,
    discard_unsaved: bool,
) -> Result<CloseSessionCoreOutput, (&'static str, String)> {
    let had_unsaved = state
        .editing_sessions
        .get(local_id)
        .is_some_and(tearleads_engine::editing::DocumentSession::unsaved_local_edits);
    if had_unsaved && !discard_unsaved {
        return Err((
            "unsaved_session_edits",
            format!(
                "document session '{local_id}' has unflushed stageOnly edits; flush it first or pass discardUnsaved: true"
            ),
        ));
    }
    let mut storage = HostStoragePort::new(host);
    let _ = state
        .editing_sessions
        .flush_session_search_index(&mut storage, local_id);
    let closed = state.editing_sessions.close_session(local_id);
    Ok(CloseSessionCoreOutput {
        closed,
        discarded_unsaved_edits: had_unsaved,
    })
}

#[cfg(test)]
pub(crate) fn dirty_slices_for_session_command(method: &str, result: &Value) -> Vec<SliceId> {
    match method {
        "openDocumentSession" if result.get("created").and_then(Value::as_bool) == Some(true) => {
            crate::commands_slices::dirty_slices_for_save_document(&Value::Null, result)
        }
        "applyDocumentSessionEdit" => {
            if result.get("persisted").and_then(Value::as_bool) == Some(true) {
                crate::commands_slices::dirty_slices_for_save_document(&Value::Null, result)
            } else {
                vec![SliceId::DocumentSession]
            }
        }
        "runIndexBackfillBatch" => {
            let changed = [
                "processedDocuments",
                "processedContainers",
                "prunedDocumentOrphans",
                "prunedContainerOrphans",
            ]
            .iter()
            .any(|k| result.get(*k).and_then(Value::as_u64).unwrap_or(0) > 0);
            if changed {
                vec![SliceId::Explorer, SliceId::Calendar, SliceId::SystemMonitor]
            } else {
                Vec::new()
            }
        }
        _ => Vec::new(),
    }
}
