//! Document history/blame inspection and bounded index backfill command
//! handlers for `tearleads-engine-wasm`.

#[cfg(test)]
use serde_json::{Value, json};
#[cfg(test)]
use tearleads_engine::crdt::decode_base64;
#[cfg(test)]
use tearleads_engine::editing::{DEFAULT_BACKFILL_BATCH_LIMIT, DOCUMENTS_APP_KIND};
use tearleads_engine::editing::{
    DocumentBlameReport, DocumentFoundingUpdate, DocumentHistoryChange, DocumentHistoryStop,
    DocumentHistoryView, DocumentHistoryViewer, DocumentSessionManager, HistoryVersionEntry,
    IndexBackfillBatchResult, MAX_BLAME_CHARACTER_COUNT, compute_document_blame_report,
    read_local_founding_update_from_storage, run_index_backfill_batch_with_cursor,
};
#[cfg(test)]
use zeroize::Zeroizing;

#[cfg(test)]
use crate::commands::{opt_bool, opt_limit, opt_str, req_str};
#[cfg(test)]
use crate::commands_sessions::{
    ApplySessionEditCoreInput, OpenDocumentSessionCoreInput, SessionActionKind,
    apply_session_action_core, apply_session_edit_core, close_document_session_core,
    open_document_session_core,
};
#[cfg(test)]
use crate::commands_sessions_encode::{
    encode_backfill_result, encode_blame_report, encode_founding_update, encode_history_change,
    encode_history_stop, encode_history_view, encode_session_snapshot,
};
use crate::commands_sessions_parse::map_editing_error;
#[cfg(test)]
use crate::commands_sessions_parse::{
    parse_commit_mode, parse_session_edit_with_attachments, parse_string_map,
};
#[cfg(test)]
use crate::host_bridge::format_epoch_ms_iso;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_documents_attribution::{
    read_runtime_document_attribution_context, spans_to_attribution_intervals,
};
use crate::session_state::WasmEngineState;

pub(crate) struct InspectHistoryCoreInput<'a> {
    pub(crate) local_id: &'a str,
    pub(crate) app_kind: &'a str,
    pub(crate) snapshot_bytes: Option<&'a [u8]>,
    pub(crate) stop_index: Option<isize>,
    pub(crate) include_diff: bool,
    pub(crate) include_founding: bool,
    pub(crate) include_blame: bool,
}

pub(crate) struct InspectHistoryCoreOutput {
    pub(crate) stop_count: usize,
    pub(crate) stops: Vec<DocumentHistoryStop>,
    pub(crate) head_version: Vec<HistoryVersionEntry>,
    pub(crate) view: Option<DocumentHistoryView>,
    pub(crate) diff: Option<DocumentHistoryChange>,
    pub(crate) founding_update: Option<DocumentFoundingUpdate>,
    pub(crate) blame: Option<DocumentBlameReport>,
}

fn open_inspect_viewer_bytes<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    app_kind: &str,
    local_id: &str,
    snapshot_bytes: Option<&[u8]>,
) -> Result<DocumentHistoryViewer, (&'static str, String)> {
    if let Some(bytes) = snapshot_bytes {
        return DocumentHistoryViewer::open_from_snapshot_bytes(bytes)
            .map_err(|err| map_editing_error(&err));
    }
    DocumentHistoryViewer::open_from_storage(storage, app_kind, local_id)
        .map_err(|err| map_editing_error(&err))?
        .ok_or_else(|| {
            (
                "not_found",
                format!("no persisted history found for document '{local_id}'"),
            )
        })
}

fn read_optional_founding_update_core<H: EngineHostCallbacks>(
    viewer: &mut DocumentHistoryViewer,
    storage: &mut HostStoragePort<'_, H>,
    app_kind: &str,
    local_id: &str,
    from_snapshot: bool,
) -> Result<Option<DocumentFoundingUpdate>, (&'static str, String)> {
    if from_snapshot {
        if viewer.stops().is_empty() {
            return Ok(None);
        }
        let content = viewer.view_at(0).map_err(|err| map_editing_error(&err))?;
        let seed_tag = content.seed_tag.clone();
        return Ok(Some(DocumentFoundingUpdate {
            content,
            seed_tag,
            writer_user_id: None,
        }));
    }
    read_local_founding_update_from_storage(storage, app_kind, local_id)
        .map_err(|err| map_editing_error(&err))
}

pub(crate) fn inspect_document_history_core<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    input: &InspectHistoryCoreInput<'_>,
) -> Result<InspectHistoryCoreOutput, (&'static str, String)> {
    let (segments, baseline_peers) = if input.include_blame {
        let attr =
            read_runtime_document_attribution_context(host, state, input.app_kind, input.local_id)?;
        (
            spans_to_attribution_intervals(&attr.spans),
            attr.baseline_peers,
        )
    } else {
        (Vec::new(), Vec::new())
    };
    let mut storage = HostStoragePort::new(host);
    let mut viewer = open_inspect_viewer_bytes(
        &mut storage,
        input.app_kind,
        input.local_id,
        input.snapshot_bytes,
    )?;
    let stops = viewer.stops().to_vec();
    let stop_count = stops.len();
    let latest_index = isize::try_from(stop_count).unwrap_or(0) - 1;
    let head_version = viewer
        .version_at(latest_index)
        .map_err(|err| map_editing_error(&err))?;
    let (view, diff) = if let Some(idx) = input.stop_index {
        let v = viewer.view_at(idx).map_err(|err| map_editing_error(&err))?;
        let d = if input.include_diff && idx >= 0 {
            let u = usize::try_from(idx).unwrap_or(0);
            Some(viewer.diff_at(u).map_err(|err| map_editing_error(&err))?)
        } else {
            None
        };
        (Some(v), d)
    } else {
        (None, None)
    };
    let target_index = input.stop_index.unwrap_or(latest_index);
    let founding_update = if input.include_founding {
        read_optional_founding_update_core(
            &mut viewer,
            &mut storage,
            input.app_kind,
            input.local_id,
            input.snapshot_bytes.is_some(),
        )?
    } else {
        None
    };
    let blame = if input.include_blame {
        let doc = viewer
            .checkout_at(target_index)
            .map_err(|err| map_editing_error(&err))?;
        Some(
            compute_document_blame_report(
                doc,
                &segments,
                &baseline_peers,
                MAX_BLAME_CHARACTER_COUNT,
            )
            .map_err(|err| map_editing_error(&err))?,
        )
    } else {
        None
    };
    Ok(InspectHistoryCoreOutput {
        stop_count,
        stops,
        head_version,
        view,
        diff,
        founding_update,
        blame,
    })
}

#[cfg(test)]
pub(crate) fn cmd_inspect_document_history<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let app_kind = opt_str(params, "appKind")?.unwrap_or(DOCUMENTS_APP_KIND);
    let include_diff = opt_bool(params, "includeDiff", true)?;
    let include_founding = opt_bool(params, "includeFoundingUpdate", false)?;
    let include_blame = opt_bool(params, "includeBlame", false)?;
    let decoded_snapshot = match params.get("snapshotBase64") {
        None | Some(Value::Null) => None,
        Some(raw) => {
            let s = raw.as_str().ok_or_else(|| {
                (
                    "invalid_params",
                    "optional 'snapshotBase64' must be a string".to_owned(),
                )
            })?;
            let bytes = if s.is_empty() {
                Vec::new()
            } else {
                decode_base64(s).map_err(|err| ("invalid_params", err.to_string()))?
            };
            Some(Zeroizing::new(bytes))
        }
    };
    let stop_index = crate::commands_projection::parse_opt_stop_index(params)?;
    let out = inspect_document_history_core(
        host,
        state,
        &InspectHistoryCoreInput {
            local_id,
            app_kind,
            snapshot_bytes: decoded_snapshot.as_deref().map(Vec::as_slice),
            stop_index,
            include_diff,
            include_founding,
            include_blame,
        },
    )?;
    let stops: Vec<Value> = out.stops.iter().map(encode_history_stop).collect();
    let head_version: Vec<Value> = out
        .head_version
        .into_iter()
        .map(|entry| {
            json!({
                "peerId": entry.peer_id.to_string(),
                "counter": entry.counter,
            })
        })
        .collect();
    Ok(json!({
        "localId": local_id,
        "stopCount": out.stop_count,
        "stops": stops,
        "headVersion": head_version,
        "view": out.view.as_ref().map(encode_history_view),
        "diff": out.diff.as_ref().map(encode_history_change),
        "foundingUpdate": out.founding_update.as_ref().map(encode_founding_update),
        "blame": out.blame.as_ref().map(encode_blame_report),
    }))
}

pub(crate) fn flush_deferred_search_indexes_core<H: EngineHostCallbacks>(
    host: &H,
    editing_sessions: &mut DocumentSessionManager,
) -> usize {
    if !editing_sessions.has_deferred_search_indexes() {
        return 0;
    }
    let mut storage = HostStoragePort::new(host);
    editing_sessions.flush_all_deferred_search_indexes(&mut storage)
}

pub(crate) fn run_index_backfill_batch_core<H: EngineHostCallbacks>(
    host: &H,
    editing_sessions: &mut DocumentSessionManager,
    batch_limit: usize,
    after_cursor: Option<&str>,
) -> Result<IndexBackfillBatchResult, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    // Reserve at least one slot for `run_index_backfill_batch_with_cursor` so
    // it never sees `batch_limit == 0` (read-only mode) and omits
    // `next_document_cursor` while stale documents or containers remain.
    let deferred_budget = batch_limit.saturating_sub(1);
    let flushed = if deferred_budget > 0
        && after_cursor.is_none()
        && editing_sessions.has_deferred_search_indexes()
    {
        editing_sessions.flush_deferred_search_indexes_bounded(&mut storage, deferred_budget)
    } else {
        0
    };
    let mut result = run_index_backfill_batch_with_cursor(
        &mut storage,
        batch_limit.saturating_sub(flushed),
        after_cursor,
    )
    .map_err(|err| map_editing_error(&err))?;
    result.processed_documents = result.processed_documents.saturating_add(flushed);
    Ok(result)
}

#[cfg(test)]
pub(crate) fn cmd_run_index_backfill_batch<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let read_only = opt_bool(params, "readOnly", false)?;
    let after_cursor = opt_str(params, "afterDocumentLocalId")?;
    let batch_limit = if read_only {
        0
    } else {
        opt_limit(params, "batchLimit", DEFAULT_BACKFILL_BATCH_LIMIT, 500)?
    };
    let result = run_index_backfill_batch_core(
        host,
        &mut state.editing_sessions,
        batch_limit,
        after_cursor,
    )?;
    Ok(encode_backfill_result(&result))
}

#[cfg(test)]
pub(crate) fn cmd_open_document_session<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let out = open_document_session_core(
        host,
        state,
        OpenDocumentSessionCoreInput {
            local_id: req_str(params, "localId")?,
            runtime_seed: req_str(params, "runtimePeerSeed")?,
            user_id: opt_str(params, "userId")?,
            app_kind: opt_str(params, "appKind")?.unwrap_or(DOCUMENTS_APP_KIND),
            document_id: opt_str(params, "documentId")?.map(str::to_owned),
            container_id: opt_str(params, "containerId")?.map(str::to_owned),
            organization_id: opt_str(params, "organizationId")?.map(str::to_owned),
            document_kind: opt_str(params, "documentKind")?,
            effective_access_level: opt_str(params, "effectiveAccessLevel")?,
            create_if_missing: opt_bool(params, "createIfMissing", false)?,
            defer_initial_update: opt_bool(params, "deferInitialUpdate", false)?,
            initial_text: params
                .get("initialText")
                .and_then(Value::as_str)
                .map(str::to_owned),
            initial_fields: parse_string_map(params.get("initialFields"), "initialFields")?,
            initial_icon: opt_str(params, "initialIcon")?.map(str::to_owned),
            initial_seed_tag: opt_str(params, "initialSeedTag")?.map(str::to_owned),
        },
    )?;
    let mut encoded = encode_session_snapshot(&out.snapshot, &out.files);
    if let Some(obj) = encoded.as_object_mut() {
        obj.insert("created".to_owned(), Value::Bool(out.created));
    }
    Ok(encoded)
}

#[cfg(test)]
pub(crate) fn cmd_apply_document_session_edit<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let out = if let Some(action_str) = opt_str(params, "action")? {
        let action = match action_str {
            "flush" => SessionActionKind::Flush,
            "settleDeferredInitialUpdate" => SessionActionKind::SettleDeferredInitialUpdate,
            "markRelinkedElsewhere" => SessionActionKind::MarkRelinkedElsewhere,
            other => {
                return Err((
                    "invalid_params",
                    format!("unknown session action '{other}'"),
                ));
            }
        };
        apply_session_action_core(host, state, local_id, action)?
    } else {
        let now_iso = format_epoch_ms_iso(host.now_ms());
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
        let enc = if !attachment_projections.is_empty() && state.blob_encryption.is_none() {
            let resolved = state.resolve_blob_encryption(params)?;
            Some((
                Zeroizing::new(*resolved.key_bytes()),
                resolved.namespace().to_owned(),
            ))
        } else {
            None
        };
        let enc_ref = enc.as_ref().map(|(k, ns)| (k.as_slice(), ns.as_str()));
        apply_session_edit_core(
            host,
            state,
            &ApplySessionEditCoreInput {
                local_id,
                edit: &edit,
                attachment_projections: &attachment_projections,
                commit_mode,
                encryption: enc_ref,
                base_version: None,
                now_iso: &now_iso,
            },
        )?
    };
    let mut encoded = encode_session_snapshot(&out.snapshot, &out.files);
    if let Some(obj) = encoded.as_object_mut() {
        obj.insert("persisted".to_owned(), Value::Bool(out.persisted));
    }
    Ok(encoded)
}

#[cfg(test)]
pub(crate) fn cmd_close_document_session<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let discard_unsaved = opt_bool(params, "discardUnsaved", false)?;
    let out = close_document_session_core(host, state, local_id, discard_unsaved)?;
    Ok(json!({
        "localId": local_id,
        "closed": out.closed,
        "discardedUnsavedEdits": out.discarded_unsaved_edits,
    }))
}
