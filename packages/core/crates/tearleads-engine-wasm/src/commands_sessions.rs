//! Interactive CRDT document session, history/blame inspection, and bounded
//! FTS5/calendar/container index backfill command handlers for
//! `tearleads-engine-wasm`.

use serde_json::{Value, json};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_engine::editing::{
    ApplySessionEditRequest, DEFAULT_BACKFILL_BATCH_LIMIT, DOCUMENTS_APP_KIND,
    DocumentHistoryViewer, DocumentSessionCommitMode, DocumentSessionEdit,
    MAX_BLAME_CHARACTER_COUNT, OpenDocumentSessionOptions, compute_document_blame_report,
    read_local_founding_update_from_storage, run_index_backfill_batch_with_cursor,
};
use tearleads_engine::materializer::ProjectionSliceChanges;
use tearleads_viewmodels::slice::SliceId;

use crate::commands::{opt_bool, opt_limit, opt_str, req_str};
use crate::commands_doc_mutations::verify_attachment_blobs;
use crate::commands_documents::{
    auto_enqueue_document_sync, derive_record_peer_id, has_durable_attachment_work,
};
use crate::commands_sessions_encode::{
    encode_backfill_result, encode_blame_report, encode_founding_update, encode_history_change,
    encode_history_stop, encode_history_view, encode_session_snapshot,
};
use crate::commands_sessions_parse::{
    map_editing_error, parse_attribution_segments, parse_commit_mode,
    parse_session_edit_with_attachments, parse_string_map,
};
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

pub(crate) fn cmd_open_document_session<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let runtime_seed = req_str(params, "runtimePeerSeed")?;
    let user_id = opt_str(params, "userId")?.or_else(|| {
        state
            .sync
            .as_ref()
            .map(|r| r.engine.config().user_id.as_str())
    });
    let app_kind = opt_str(params, "appKind")?.unwrap_or(DOCUMENTS_APP_KIND);
    if app_kind != DOCUMENTS_APP_KIND {
        return Err((
            "invalid_params",
            format!("openDocumentSession only supports appKind '{DOCUMENTS_APP_KIND}'"),
        ));
    }
    let now_iso = format_epoch_ms_iso(host.now_ms());

    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let existing = get_document(&mut storage, app_kind, local_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let existed_before = existing.is_some();
    let peer_salt = existing.as_ref().and_then(|doc| doc.peer_salt.as_deref());
    let peer_id = derive_record_peer_id(runtime_seed, user_id, local_id, peer_salt)?;

    let mut options = OpenDocumentSessionOptions::new(local_id, peer_id, now_iso);
    app_kind.clone_into(&mut options.app_kind);
    options.document_id = opt_str(params, "documentId")?.map(str::to_owned);
    options.container_id = opt_str(params, "containerId")?.map(str::to_owned);
    options.organization_id = opt_str(params, "organizationId")?.map(str::to_owned);
    if let Some(kind) = opt_str(params, "documentKind")? {
        kind.clone_into(&mut options.document_kind);
    }
    if let Some(level) = opt_str(params, "effectiveAccessLevel")? {
        level.clone_into(&mut options.effective_access_level);
    }
    options.create_if_missing = opt_bool(params, "createIfMissing", false)?;
    options.defer_initial_update = opt_bool(params, "deferInitialUpdate", false)?;
    options.initial_text = params
        .get("initialText")
        .and_then(Value::as_str)
        .map(str::to_owned);
    options.initial_fields = parse_string_map(params.get("initialFields"), "initialFields")?;
    options.initial_icon = opt_str(params, "initialIcon")?.map(str::to_owned);
    options.initial_seed_tag = opt_str(params, "initialSeedTag")?.map(str::to_owned);

    let snapshot = state
        .editing_sessions
        .open_session(&mut storage, &mut rng, &options)
        .map_err(|err| map_editing_error(&err))?;
    let mut encoded = encode_session_snapshot(&snapshot);
    if let Some(obj) = encoded.as_object_mut() {
        obj.insert("created".to_owned(), Value::Bool(!existed_before));
    }
    Ok(encoded)
}

pub(crate) fn cmd_apply_document_session_edit<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);

    let pre_state = state
        .editing_sessions
        .get(local_id)
        .map(tearleads_engine::editing::DocumentSession::persistence_fingerprint);

    if let Some(action) = opt_str(params, "action")? {
        return apply_session_action(
            state,
            &mut storage,
            &mut rng,
            local_id,
            action,
            &now_iso,
            pre_state.as_ref(),
        );
    }

    let edit_val = params.get("edit").ok_or_else(|| {
        (
            "invalid_params",
            "missing required 'edit' object".to_owned(),
        )
    })?;
    let default_user_id = opt_str(params, "userId")?.unwrap_or("local");
    let (edit, attachment_projections) =
        parse_session_edit_with_attachments(local_id, edit_val, default_user_id, &now_iso)?;
    let commit_mode = parse_commit_mode(params)?;
    verify_attachment_blobs(host, state, params, &attachment_projections)?;

    let snap = state
        .editing_sessions
        .apply_edit_request(
            &mut storage,
            &mut rng,
            &ApplySessionEditRequest {
                local_id,
                edit: &edit,
                attachment_projections: &attachment_projections,
                commit_mode,
                now_iso: &now_iso,
            },
        )
        .map_err(|err| map_editing_error(&err))?;
    let edit_att = !attachment_projections.is_empty() || edit_touches_attachments(&edit);
    let persisted = commit_mode != DocumentSessionCommitMode::StageOnly
        && (did_session_persist(pre_state.as_ref(), &snap) || !attachment_projections.is_empty());
    if commit_mode == DocumentSessionCommitMode::Immediate && persisted {
        let live_slot_ids: Vec<String> =
            snap.attachments.iter().map(|a| a.slot_id.clone()).collect();
        auto_enqueue_document_sync(
            state,
            &mut storage,
            local_id,
            snap.document_id.as_deref(),
            &live_slot_ids,
            edit_att,
        );
    }
    let mut encoded = encode_session_snapshot(&snap);
    if let Some(obj) = encoded.as_object_mut() {
        obj.insert("persisted".to_owned(), Value::Bool(persisted));
    }
    Ok(encoded)
}

fn apply_session_action<H: EngineHostCallbacks>(
    state: &mut WasmEngineState,
    storage: &mut HostStoragePort<'_, H>,
    rng: &mut HostRng<'_, H>,
    local_id: &str,
    action: &str,
    now_iso: &str,
    pre_state: Option<&(bool, String, String)>,
) -> Result<Value, (&'static str, String)> {
    let (snap, persisted) = match action {
        "flush" => {
            let snap = state
                .editing_sessions
                .flush_session(storage, rng, local_id, now_iso)
                .map_err(|err| map_editing_error(&err))?;
            let persisted = did_session_persist(pre_state, &snap);
            (snap, persisted)
        }
        "settleDeferredInitialUpdate" => {
            let snap = state
                .editing_sessions
                .settle_deferred_initial_update(storage, rng, local_id, now_iso)
                .map_err(|err| map_editing_error(&err))?;
            let persisted = did_session_persist(pre_state, &snap);
            (snap, persisted)
        }
        "markRelinkedElsewhere" => {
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
        other => {
            return Err((
                "invalid_params",
                format!("unknown session action '{other}'"),
            ));
        }
    };
    if matches!(action, "flush" | "settleDeferredInitialUpdate") {
        let live_slot_ids: Vec<String> =
            snap.attachments.iter().map(|a| a.slot_id.clone()).collect();
        let app_kind = state
            .sync
            .as_ref()
            .map_or(DOCUMENTS_APP_KIND, |s| s.engine.config().app_kind.as_str());
        let has_durable_work = persisted
            || list_queued_history_updates(storage, app_kind, local_id)
                .is_ok_and(|rows| !rows.is_empty())
            || snap.document_id.as_deref().is_some_and(|doc_id| {
                has_durable_attachment_work(storage, app_kind, local_id, doc_id, &live_slot_ids)
            });
        if has_durable_work {
            auto_enqueue_document_sync(
                state,
                storage,
                local_id,
                snap.document_id.as_deref(),
                &live_slot_ids,
                false,
            );
        }
    }
    let mut encoded = encode_session_snapshot(&snap);
    if let Some(obj) = encoded.as_object_mut() {
        obj.insert("persisted".to_owned(), Value::Bool(persisted));
    }
    Ok(encoded)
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
    snap: &tearleads_engine::editing::DocumentSessionSnapshot,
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

pub(crate) fn cmd_close_document_session(
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let discard_unsaved = opt_bool(params, "discardUnsaved", false)?;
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
    let closed = state.editing_sessions.close_session(local_id);
    Ok(json!({
        "localId": local_id,
        "closed": closed,
        "discardedUnsavedEdits": had_unsaved,
    }))
}

pub(crate) fn cmd_inspect_document_history<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let app_kind = opt_str(params, "appKind")?.unwrap_or(DOCUMENTS_APP_KIND);
    let include_diff = opt_bool(params, "includeDiff", true)?;
    let include_founding = opt_bool(params, "includeFoundingUpdate", false)?;
    let segments = parse_attribution_segments(params)?;
    let include_blame = opt_bool(params, "includeBlame", segments.is_some())?;
    let stop_index = match params.get("stopIndex") {
        None | Some(Value::Null) => None,
        Some(raw) => {
            let n = raw.as_i64().ok_or_else(|| {
                (
                    "invalid_params",
                    "optional 'stopIndex' must be an integer >= -1".to_owned(),
                )
            })?;
            Some(isize::try_from(n).map_err(|_| {
                (
                    "invalid_params",
                    "optional 'stopIndex' out of range".to_owned(),
                )
            })?)
        }
    };

    let mut storage = HostStoragePort::new(host);
    let Some(mut viewer) =
        DocumentHistoryViewer::open_from_storage(&mut storage, app_kind, local_id)
            .map_err(|err| map_editing_error(&err))?
    else {
        return Err((
            "not_found",
            format!("no persisted history found for document '{local_id}'"),
        ));
    };
    let stop_count = viewer.stops().len();
    let stops: Vec<Value> = viewer.stops().iter().map(encode_history_stop).collect();

    let (view, diff) = if let Some(idx) = stop_index {
        let v = viewer.view_at(idx).map_err(|err| map_editing_error(&err))?;
        let d = if include_diff && idx >= 0 {
            let u = usize::try_from(idx).unwrap_or(0);
            Some(viewer.diff_at(u).map_err(|err| map_editing_error(&err))?)
        } else {
            None
        };
        (
            Some(encode_history_view(&v)),
            d.as_ref().map(encode_history_change),
        )
    } else {
        (None, None)
    };

    let latest_index = isize::try_from(stop_count).unwrap_or(0) - 1;
    let target_index = stop_index.unwrap_or(latest_index);
    let founding_update = if include_founding {
        read_local_founding_update_from_storage(&mut storage, app_kind, local_id)
            .map_err(|err| map_editing_error(&err))?
            .as_ref()
            .map(encode_founding_update)
    } else {
        None
    };

    let blame = if include_blame {
        let doc = viewer
            .checkout_at(target_index)
            .map_err(|err| map_editing_error(&err))?;
        let segs = segments.as_deref().unwrap_or(&[]);
        let report = compute_document_blame_report(doc, segs, MAX_BLAME_CHARACTER_COUNT)
            .map_err(|err| map_editing_error(&err))?;
        Some(encode_blame_report(&report))
    } else {
        None
    };

    Ok(json!({
        "localId": local_id,
        "stopCount": stop_count,
        "stops": stops,
        "view": view,
        "diff": diff,
        "foundingUpdate": founding_update,
        "blame": blame,
    }))
}

pub(crate) fn cmd_run_index_backfill_batch<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let read_only = opt_bool(params, "readOnly", false)?;
    let after_cursor = opt_str(params, "afterDocumentLocalId")?;
    let batch_limit = if read_only {
        0
    } else {
        opt_limit(params, "batchLimit", DEFAULT_BACKFILL_BATCH_LIMIT, 500)?
    };
    let mut storage = HostStoragePort::new(host);
    let result = run_index_backfill_batch_with_cursor(&mut storage, batch_limit, after_cursor)
        .map_err(|err| map_editing_error(&err))?;
    Ok(encode_backfill_result(&result))
}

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
