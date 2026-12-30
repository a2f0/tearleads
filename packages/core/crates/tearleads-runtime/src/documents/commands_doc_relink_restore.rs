//! Command handlers for durable device-first document relink (`relinkDocument`)
//! and forward-only document content restore (`RestoreDocumentContent`).

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::repos::documents::get_document;
use tearleads_engine::editing::{
    DOCUMENTS_APP_KIND, RelinkDocumentInput, RelinkDocumentResult, RestoreDocumentInput,
    RestoreDocumentResult, RestoreDocumentSource, relink_document, restore_document_content,
};

#[cfg(test)]
use crate::commands::{opt_bool, opt_str};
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
