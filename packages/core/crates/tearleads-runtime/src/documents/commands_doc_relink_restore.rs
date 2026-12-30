//! Command handlers for durable device-first document relink (`relinkDocument`)
//! and forward-only document content restore (`restoreDocumentContent`).

#[cfg(test)]
use tearleads_core::canonical::StringMap;

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::repos::documents::get_document;
#[cfg(test)]
use tearleads_engine::crdt::document_shape::DocumentAttachment;
use tearleads_engine::editing::{
    DOCUMENTS_APP_KIND, RelinkDocumentInput, RelinkDocumentResult, RestoreDocumentInput,
    RestoreDocumentResult, RestoreDocumentSource, relink_document, restore_document_content,
};
#[cfg(test)]
use tearleads_engine::editing::{RestoreDocumentPayload, RestoreDocumentRow};

#[cfg(test)]
use crate::commands::{opt_bool, opt_str, req_str};
use crate::containers::commands_container_mutations::auto_enqueue_local_intents;
use crate::documents::commands_documents::auto_enqueue_document_sync;
use crate::documents::commands_sessions_parse::map_editing_error;
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

#[cfg(test)]
fn parse_opt_str_list(params: &Value, field: &str) -> Result<Vec<String>, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str().filter(|v| !v.is_empty()) else {
                    return Err((
                        "invalid_params",
                        format!("every entry in '{field}' must be a non-empty string"),
                    ));
                };
                out.push(s.to_owned());
            }
            Ok(out)
        }
        Some(_) => Err((
            "invalid_params",
            format!("optional field '{field}' must be an array of strings"),
        )),
    }
}

#[cfg(test)]
fn parse_restore_attachments(
    raw: Option<&Value>,
) -> Result<Option<Vec<DocumentAttachment>>, (&'static str, String)> {
    match raw {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(arr)) => {
            let mut list = Vec::with_capacity(arr.len());
            for item in arr {
                let slot_id = req_str(item, "slotId")?.to_owned();
                let content_sha256 = req_str(item, "contentSha256")?.to_owned();
                let name = req_str(item, "name")?.to_owned();
                let byte_length =
                    item.get("byteLength")
                        .and_then(Value::as_u64)
                        .ok_or_else(|| {
                            (
                                "invalid_params",
                                "attachment missing 'byteLength'".to_owned(),
                            )
                        })?;
                let mime_type = opt_str(item, "mimeType")?.map(str::to_owned);
                list.push(DocumentAttachment {
                    slot_id,
                    content_sha256,
                    name,
                    byte_length,
                    mime_type,
                });
            }
            Ok(Some(list))
        }
        Some(_) => Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "'content.attachments' must be an array",
        )),
    }
}

#[cfg(test)]
fn parse_restore_payload(raw: &Value) -> Result<RestoreDocumentPayload, (&'static str, String)> {
    let Some(obj) = raw.as_object() else {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "'content' must be a JSON object",
        ));
    };
    let Some(text) = obj.get("text").and_then(Value::as_str).map(str::to_owned) else {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "'content.text' must be a string",
        ));
    };
    let mut structured_fields = StringMap::new();
    if let Some(fields_raw) = obj.get("structuredFields").or_else(|| obj.get("fields"))
        && !fields_raw.is_null()
    {
        let Some(fmap) = fields_raw.as_object() else {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "'content.structuredFields' must be an object",
            ));
        };
        for (k, v) in fmap {
            let Some(s) = v.as_str() else {
                return Err((
                    "invalid_params",
                    format!("structured field '{k}' must be a string"),
                ));
            };
            structured_fields.insert(k.clone(), s.to_owned());
        }
    }
    let mut rows = Vec::new();
    if let Some(rows_raw) = obj.get("rows")
        && !rows_raw.is_null()
    {
        let Some(arr) = rows_raw.as_array() else {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "'content.rows' must be an array",
            ));
        };
        for entry in arr {
            let id = req_str(entry, "id")?.to_owned();
            let mut rfields = StringMap::new();
            if let Some(fields_val) = entry.get("fields")
                && !fields_val.is_null()
            {
                let Some(fmap) = fields_val.as_object() else {
                    return Err((
                        "invalid_params",
                        format!("row '{id}' fields must be an object"),
                    ));
                };
                for (k, v) in fmap {
                    let Some(s) = v.as_str() else {
                        return Err((
                            "invalid_params",
                            format!("row '{id}' field '{k}' must be a string"),
                        ));
                    };
                    rfields.insert(k.clone(), s.to_owned());
                }
            }
            rows.push(RestoreDocumentRow {
                id,
                fields: rfields,
            });
        }
    }
    let icon = match obj.get("icon") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) if s.trim().is_empty() => Some(None),
        Some(Value::String(s)) => Some(Some(s.clone())),
        Some(_) => {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "'content.icon' must be a string or null",
            ));
        }
    };
    let attachments = parse_restore_attachments(obj.get("attachments"))?;
    Ok(RestoreDocumentPayload {
        text,
        structured_fields,
        rows,
        icon,
        attachments,
    })
}

pub(crate) struct RelinkDocumentCoreInput<'a> {
    pub(crate) local_id: Option<&'a str>,
    pub(crate) document_id: Option<&'a str>,
    pub(crate) target_container_id: Option<&'a str>,
    pub(crate) source_container_id: Option<&'a str>,
    pub(crate) add_container_ids: &'a [String],
    pub(crate) remove_container_ids: &'a [String],
    pub(crate) replace_linked_containers: bool,
}

#[inline(never)]
pub(crate) fn relink_document_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    input: &RelinkDocumentCoreInput<'_>,
) -> Result<RelinkDocumentResult, (&'static str, String)> {
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let placement_subject: Option<String> = match input.document_id {
        Some(did) => Some(did.to_owned()),
        None => match input.local_id {
            Some(lid) => {
                tearleads_client::repos::documents::get_document(&mut storage, "documents", lid)
                    .map_err(crate::cmd_errors::repo_err)?
                    .and_then(|d| d.document_id)
            }
            None => None,
        },
    };
    if let Some(ref did) = placement_subject {
        crate::containers::commands_container_mutations::ensure_intent_not_in_flight(
            state,
            tearleads_client::repos::intents::LocalIntentLane::DocumentPlacement,
            did,
            "document_relink_in_flight",
            "relink",
        )?;
    }
    let mut rng = HostRng::new(host);
    let res = relink_document(
        &mut storage,
        &mut rng,
        &RelinkDocumentInput {
            local_id: input.local_id,
            document_id: input.document_id,
            target_container_id: input.target_container_id,
            source_container_id: input.source_container_id,
            add_container_ids: input.add_container_ids,
            remove_container_ids: input.remove_container_ids,
            replace_linked_containers: input.replace_linked_containers,
            now_iso: &now_iso,
        },
    )
    .map_err(|e| map_editing_error(&e))?;
    if (res.changed || res.intent_enqueued)
        && let Some(did) = res.document_id.as_deref().or(placement_subject.as_deref())
    {
        crate::sync::intents::sync_refused_moves::clear_refused_move_for_state(
            state,
            tearleads_client::repos::intents::LocalIntentLane::DocumentPlacement,
            did,
        );
    }
    if res.intent_enqueued || (res.changed && res.document_id.is_none()) {
        auto_enqueue_local_intents(state);
    } else if res.changed
        && let Some(ref mut sync) = state.sync
        && sync.engine.lifecycle()
            == tearleads_engine::sync::coordinator::SyncEngineLifecycle::Active
    {
        sync.enqueue_owed_document_lanes(host);
    }
    Ok(res)
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn cmd_relink_document<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let add_container_ids = parse_opt_str_list(params, "addContainerIds")?;
    let remove_container_ids = parse_opt_str_list(params, "removeContainerIds")?;
    let res = relink_document_core(
        host,
        state,
        &RelinkDocumentCoreInput {
            local_id: opt_str(params, "localId")?,
            document_id: opt_str(params, "documentId")?,
            target_container_id: opt_str(params, "targetContainerId")?,
            source_container_id: opt_str(params, "sourceContainerId")?,
            add_container_ids: &add_container_ids,
            remove_container_ids: &remove_container_ids,
            replace_linked_containers: opt_bool(params, "replaceLinkedContainers", false)?,
        },
    )?;
    Ok(json!({
        "localId": res.local_id,
        "documentId": res.document_id,
        "primaryContainerId": res.primary_container_id,
        "linkedContainerIds": res.linked_container_ids,
        "changed": res.changed,
        "intentEnqueued": res.intent_enqueued,
    }))
}

#[inline(never)]
pub(crate) fn restore_document_content_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    local_id: &str,
    runtime_seed: &str,
    user_id: Option<&str>,
    author_user_id: Option<&str>,
    source: RestoreDocumentSource,
) -> Result<RestoreDocumentResult, (&'static str, String)> {
    if state
        .editing_sessions
        .get(local_id)
        .is_some_and(tearleads_engine::editing::DocumentSession::unsaved_local_edits)
    {
        return Err((
            "unsaved_session_edits",
            format!(
                "document session '{local_id}' has unflushed stageOnly edits; flush or close before restoring"
            ),
        ));
    }
    let resolved_user_id = user_id.or_else(|| {
        state
            .sync
            .as_ref()
            .map(|rt| rt.engine.config().user_id.as_str())
            .filter(|s| !s.is_empty())
    });
    let author_user_id = author_user_id.or(resolved_user_id).unwrap_or("local");
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let existing = get_document(&mut storage, DOCUMENTS_APP_KIND, local_id)
        .map_err(crate::cmd_errors::repo_err)?;
    let claim_signer = crate::sync::sync_stored_device::resolve_active_peer_claim_signer(
        &mut storage,
        state,
        resolved_user_id,
    );
    let writer = crate::sync::sync_stored_device::resolve_record_writer_for_signer(
        &mut storage,
        &mut rng,
        &tearleads_engine::sync::RecordWriterScope {
            app_kind: DOCUMENTS_APP_KIND,
            local_id,
            document_id_hint: existing.as_ref().and_then(|d| d.document_id.as_deref()),
            runtime_seed,
            user_id: resolved_user_id,
            device_signing_public_key: claim_signer.as_ref().map(|s| s.public_key.as_slice()),
        },
    )?;

    let mut blobs = state
        .blob_encryption
        .as_ref()
        .map(|encryption| encryption.open_store(host))
        .transpose()?;

    let res = restore_document_content(
        &mut storage,
        &mut rng,
        blobs.as_mut(),
        &RestoreDocumentInput {
            local_id,
            source,
            author_user_id,
            peer_id: writer.peer_id,
            peer_salt: writer.peer_salt.as_deref(),
            new_row_salt: writer.new_row_salt.as_deref(),
            claim_signer: claim_signer.as_ref(),
            now_iso: &now_iso,
        },
    )
    .map_err(|e| map_editing_error(&e))?;

    if res.changed {
        auto_enqueue_document_sync(
            state,
            &mut storage,
            &res.local_id,
            res.document_id.as_deref(),
            &res.live_slot_ids,
            res.attachments_changed,
        );
    }
    Ok(res)
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn cmd_restore_document_content<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let runtime_seed = req_str(params, "runtimePeerSeed")?;
    let user_id = opt_str(params, "userId")?;
    let author_user_id = opt_str(params, "authorUserId")?;
    let has_stop = params.get("stopIndex").is_some_and(|v| !v.is_null());
    let has_content = params.get("content").is_some_and(|v| !v.is_null());
    if has_stop == has_content {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "restoreDocumentContent requires exactly one of 'stopIndex' or 'content'",
        ));
    }
    let source = if has_stop {
        let idx_i64 = params
            .get("stopIndex")
            .and_then(Value::as_i64)
            .ok_or_else(|| {
                (
                    "invalid_params",
                    "'stopIndex' must be an integer >= -1".to_owned(),
                )
            })?;
        let stop_index = isize::try_from(idx_i64)
            .map_err(|_| ("invalid_params", "'stopIndex' out of range".to_owned()))?;
        RestoreDocumentSource::HistoryStop { stop_index }
    } else {
        RestoreDocumentSource::Explicit(parse_restore_payload(
            params.get("content").unwrap_or(&Value::Null),
        )?)
    };
    let res = restore_document_content_core(
        host,
        state,
        local_id,
        runtime_seed,
        user_id,
        author_user_id,
        source,
    )?;
    Ok(json!({
        "localId": res.local_id,
        "documentId": res.document_id,
        "changed": res.changed,
        "queuedUpdateId": res.queued_update_id,
        "versionVector": res.version_vector,
        "contactChanged": res.slice_changes.contact,
        "calendarChanged": res.slice_changes.calendar,
    }))
}
