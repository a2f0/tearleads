//! Live storage-backed `ViewModel` slice snapshots (`getSliceSnapshot`,
//! `listSliceRevisions`) and deterministic per-command dirty-slice attribution
//! across all 10 canonical [`SliceId`] values.

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::get_document_projection;
use tearleads_client::repos::org_ops::read_org_sync_pause_state;
use tearleads_client::schema::{LOCAL_SCHEMA_LATEST_VERSION, all_tables};
use tearleads_viewmodels::slice::SliceId;

use crate::commands::{opt_limit, opt_str, req_str};
use crate::commands_containers::{
    cmd_list_containers, cmd_search_containers, encode_container_summary,
};
use crate::commands_doc_lifecycle::{
    cmd_list_contacts, cmd_list_document_container_links, cmd_list_document_history,
};
use crate::commands_documents::{
    cmd_list_documents, cmd_query_calendar, cmd_read_document, cmd_search_documents,
    encode_document_summary,
};
use crate::commands_org::{
    cmd_get_org_read_model, cmd_list_local_intents, cmd_list_local_sync_notices,
    cmd_list_org_sync_pauses, cmd_list_security_incidents,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::WasmEngineState;

const MAX_FAVORITE_IDS: usize = 500;

fn take_field(mut obj: Value, key: &str) -> Value {
    obj.as_object_mut()
        .and_then(|m| m.remove(key))
        .unwrap_or(Value::Null)
}

fn expand_legacy_key(raw_key: &str, out: &mut Vec<SliceId>) {
    match raw_key {
        "containers" => out.extend([
            SliceId::Explorer,
            SliceId::Favorites,
            SliceId::OrgManager,
            SliceId::SystemMonitor,
        ]),
        "documents" => out.extend([
            SliceId::Explorer,
            SliceId::DocumentSession,
            SliceId::DocumentHistory,
            SliceId::Calendar,
            SliceId::Favorites,
            SliceId::Contacts,
            SliceId::SyncQueues,
            SliceId::SystemMonitor,
        ]),
        "blobs" => out.extend([SliceId::DocumentSession, SliceId::SystemMonitor]),
        _ => {}
    }
}

fn push_effect_slices(result: &Value, out: &mut Vec<SliceId>) {
    let Some(effects) = result.get("effects").and_then(Value::as_array) else {
        return;
    };
    for eff in effects {
        if eff.get("type").and_then(Value::as_str) != Some("invalidateSlices") {
            continue;
        }
        let Some(keys) = eff.get("sliceKeys").and_then(Value::as_array) else {
            continue;
        };
        let mut has_canonical = false;
        for raw_key in keys.iter().filter_map(Value::as_str) {
            if let Some(slice) = SliceId::parse_key(raw_key) {
                has_canonical = true;
                out.push(slice);
            }
        }
        if !has_canonical {
            for raw_key in keys.iter().filter_map(Value::as_str) {
                expand_legacy_key(raw_key, out);
            }
        }
    }
}

pub(crate) fn dirty_slices_for_save_document(params: &Value, result: &Value) -> Vec<SliceId> {
    let mut slices = vec![
        SliceId::Explorer,
        SliceId::DocumentSession,
        SliceId::DocumentHistory,
        SliceId::Favorites,
        SliceId::SyncQueues,
        SliceId::SystemMonitor,
    ];
    let kind = params
        .get("documentKind")
        .or_else(|| result.get("documentKind"))
        .and_then(Value::as_str);
    let contact_touched = result
        .get("contactChanged")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || result
            .get("contactProjected")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        || kind == Some("contact");
    if contact_touched {
        slices.push(SliceId::Contacts);
    }
    let calendar_touched = result
        .get("calendarChanged")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || result
            .get("calendarItemCount")
            .and_then(Value::as_u64)
            .is_some_and(|n| n > 0)
        || kind == Some("calendar")
        || kind == Some("event");
    if calendar_touched {
        slices.push(SliceId::Calendar);
    }
    slices
}

/// Computes the exact set of [`SliceId`] values affected by a succeeded command.
#[must_use]
pub(crate) fn dirty_slices_for_command(
    method: &str,
    params: &Value,
    result: &Value,
    sync_status_changed: bool,
) -> Vec<SliceId> {
    match method {
        "migrateSchema" | "restoreBackup" | "clearSession" => SliceId::ALL.to_vec(),
        "upsertContainer" | "recordContainerTombstone" => vec![
            SliceId::Explorer,
            SliceId::Favorites,
            SliceId::OrgManager,
            SliceId::SystemMonitor,
        ],
        "deleteContainers" => vec![
            SliceId::Explorer,
            SliceId::DocumentSession,
            SliceId::Favorites,
            SliceId::Contacts,
            SliceId::OrgManager,
            SliceId::SyncQueues,
            SliceId::SystemMonitor,
        ],
        "saveDocument" => dirty_slices_for_save_document(params, result),
        "openDocumentSession" | "applyDocumentSessionEdit" | "runIndexBackfillBatch" => {
            crate::commands_sessions::dirty_slices_for_session_command(method, result)
        }
        "deleteDocument" => vec![
            SliceId::Explorer,
            SliceId::DocumentSession,
            SliceId::DocumentHistory,
            SliceId::Calendar,
            SliceId::Favorites,
            SliceId::Contacts,
            SliceId::SyncQueues,
            SliceId::SystemMonitor,
        ],
        "setDocumentContainerLinks" => vec![
            SliceId::Explorer,
            SliceId::DocumentSession,
            SliceId::Favorites,
            SliceId::Contacts,
        ],
        "setOrgSyncPause" => vec![
            SliceId::Runtime,
            SliceId::OrgManager,
            SliceId::SyncQueues,
            SliceId::SystemMonitor,
        ],
        "syncInit" | "syncSetSession" | "syncLogout" => {
            vec![
                SliceId::Runtime,
                SliceId::SyncQueues,
                SliceId::SystemMonitor,
            ]
        }
        "syncRequestCrawl"
        | "syncRequestDocumentSync"
        | "syncRequestAttachmentSync"
        | "syncPullDocumentPage"
        | "syncFetchPurgeProof"
        | "syncQueryContainerProjections"
        | "syncListDocumentAttachments" => {
            let mut slices = vec![
                SliceId::Runtime,
                SliceId::SyncQueues,
                SliceId::SystemMonitor,
            ];
            push_effect_slices(result, &mut slices);
            slices
        }
        "syncStep"
        | "syncDeliverHttpResponse"
        | "syncDeliverHttpError"
        | "syncOnWsOpen"
        | "syncOnWsFrame"
        | "syncOnWsClose"
        | "syncOnTimer" => {
            let mut slices = Vec::new();
            push_effect_slices(result, &mut slices);
            if sync_status_changed || !slices.is_empty() {
                slices.extend([
                    SliceId::Runtime,
                    SliceId::SyncQueues,
                    SliceId::SystemMonitor,
                ]);
            }
            slices
        }
        _ => Vec::new(),
    }
}

pub(crate) fn cmd_list_slice_revisions(state: &WasmEngineState) -> Value {
    let entries: Vec<Value> = state
        .all_slice_revisions()
        .into_iter()
        .map(|(slice, rev)| json!({ "slice": slice.key(), "revision": rev.0 }))
        .collect();
    json!({ "revisions": entries })
}

fn parse_optional_id_list<'a>(
    params: &'a Value,
    field: &str,
) -> Result<Vec<&'a str>, (&'static str, String)> {
    let Some(raw) = params.get(field) else {
        return Ok(Vec::new());
    };
    if raw.is_null() {
        return Ok(Vec::new());
    }
    let Some(arr) = raw.as_array() else {
        return Err((
            "invalid_params",
            format!("optional field '{field}' must be an array of strings"),
        ));
    };
    if arr.len() > MAX_FAVORITE_IDS {
        return Err((
            "invalid_params",
            format!("'{field}' exceeds maximum of {MAX_FAVORITE_IDS} items"),
        ));
    }
    let mut ids = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(s) = entry.as_str().filter(|v| !v.is_empty()) else {
            return Err((
                "invalid_params",
                format!("every entry in '{field}' must be a non-empty string"),
            ));
        };
        if !ids.contains(&s) {
            ids.push(s);
        }
    }
    Ok(ids)
}

fn build_runtime_slice<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
) -> Result<Value, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let pauses =
        read_org_sync_pause_state(&mut storage).map_err(|e| ("repo_error", e.to_string()))?;
    let sync_status = state.sync.as_ref().map(|s| s.status_json(&[]));
    Ok(json!({
        "version": tearleads_core::CORE_VERSION,
        "schemaVersion": LOCAL_SCHEMA_LATEST_VERSION,
        "tableCount": all_tables().len(),
        "syncInitialized": state.sync.is_some(),
        "lifecycle": sync_status.as_ref().and_then(|s| s.get("lifecycle")).cloned(),
        "authenticated": sync_status.as_ref().and_then(|s| s.get("authenticated")).and_then(Value::as_bool).unwrap_or(false),
        "realtimeState": sync_status.as_ref().and_then(|s| s.get("realtimeState")).cloned(),
        "treeReady": sync_status.as_ref().and_then(|s| s.get("treeReady")).and_then(Value::as_bool).unwrap_or(false),
        "pausedOrganizationCount": pauses.paused.len(),
    }))
}

fn build_explorer_slice<H: EngineHostCallbacks>(
    host: &H,
    slice_params: &Value,
) -> Result<Value, (&'static str, String)> {
    let containers_res = cmd_list_containers(host, slice_params)?;
    let documents = if opt_str(slice_params, "containerId")?.is_some() {
        take_field(cmd_list_documents(host, slice_params)?, "documents")
    } else {
        json!([])
    };
    let (search_doc_ids, search_ctr_ids) =
        if let Some(query) = opt_str(slice_params, "searchQuery")? {
            let limit = opt_limit(slice_params, "limit", 50, 500)?;
            let q_params = json!({ "query": query, "limit": limit });
            (
                take_field(cmd_search_documents(host, &q_params)?, "localIds"),
                take_field(cmd_search_containers(host, &q_params)?, "containerIds"),
            )
        } else {
            (json!([]), json!([]))
        };
    Ok(json!({
        "containers": take_field(containers_res, "containers"),
        "documents": documents,
        "searchDocumentIds": search_doc_ids,
        "searchContainerIds": search_ctr_ids,
    }))
}

fn build_document_session_slice<H: EngineHostCallbacks>(
    host: &H,
    slice_params: &Value,
) -> Result<Value, (&'static str, String)> {
    let Some(local_id) = opt_str(slice_params, "localId")? else {
        return Ok(json!({ "localId": null, "document": null, "containerIds": [] }));
    };
    let read_params = json!({ "localId": local_id });
    let doc = match cmd_read_document(host, &read_params) {
        Ok(val) => Some(val),
        Err(("not_found", _)) => None,
        Err(other) => return Err(other),
    };
    let links = cmd_list_document_container_links(host, &read_params)?;
    Ok(json!({
        "localId": local_id,
        "document": doc,
        "containerIds": take_field(links, "containerIds"),
    }))
}

fn build_document_history_slice<H: EngineHostCallbacks>(
    host: &H,
    slice_params: &Value,
) -> Result<Value, (&'static str, String)> {
    let Some(local_id) = opt_str(slice_params, "localId")? else {
        return Ok(json!({ "localId": null, "updates": [] }));
    };
    let history = cmd_list_document_history(host, slice_params)?;
    Ok(json!({ "localId": local_id, "updates": take_field(history, "updates") }))
}

fn build_calendar_slice<H: EngineHostCallbacks>(
    host: &H,
    slice_params: &Value,
) -> Result<Value, (&'static str, String)> {
    let start_date = opt_str(slice_params, "startDate")?.unwrap_or("0000-01-01");
    let end_date = opt_str(slice_params, "endDate")?.unwrap_or("9999-12-31");
    let cal = cmd_query_calendar(
        host,
        &json!({ "startDate": start_date, "endDate": end_date }),
    )?;
    Ok(json!({
        "startDate": start_date,
        "endDate": end_date,
        "items": take_field(cal, "items"),
    }))
}

fn build_sync_queues_slice<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    slice_params: &Value,
) -> Result<Value, (&'static str, String)> {
    let intents = cmd_list_local_intents(host, slice_params)?;
    let notices = cmd_list_local_sync_notices(host)?;
    let sync_status = state.sync.as_ref().map(|s| s.status_json(&[]));
    Ok(json!({
        "syncStatus": sync_status,
        "intents": take_field(intents, "intents"),
        "notices": take_field(notices, "notices"),
    }))
}

fn build_org_manager_slice<H: EngineHostCallbacks>(
    host: &H,
    slice_params: &Value,
) -> Result<Value, (&'static str, String)> {
    let mut pauses = cmd_list_org_sync_pauses(host)?;
    let paused_ids = pauses
        .as_object_mut()
        .and_then(|m| m.remove("pausedOrganizationIds"))
        .unwrap_or_else(|| json!([]));
    let resets = take_field(pauses, "resumeResets");
    let read_model = if opt_str(slice_params, "organizationId")?.is_some() {
        Some(cmd_get_org_read_model(host, slice_params)?)
    } else {
        None
    };
    Ok(json!({
        "pausedOrganizationIds": paused_ids,
        "resumeResets": resets,
        "readModel": read_model,
    }))
}

fn build_favorites_slice<H: EngineHostCallbacks>(
    host: &H,
    slice_params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_ids = parse_optional_id_list(slice_params, "containerIds")?;
    let doc_ids = parse_optional_id_list(slice_params, "documentLocalIds")?;
    let mut storage = HostStoragePort::new(host);
    let mut containers = Vec::new();
    for cid in container_ids {
        if let Some(c) =
            get_container(&mut storage, cid).map_err(|e| ("repo_error", e.to_string()))?
        {
            containers.push(encode_container_summary(&c));
        }
    }
    let mut documents = Vec::new();
    for lid in doc_ids {
        if let Some(d) =
            get_document_projection(&mut storage, lid).map_err(|e| ("repo_error", e.to_string()))?
        {
            documents.push(encode_document_summary(&d));
        }
    }
    Ok(json!({ "containers": containers, "documents": documents }))
}

fn build_system_monitor_slice<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    slice_params: &Value,
) -> Result<Value, (&'static str, String)> {
    let incident_limit = opt_limit(slice_params, "incidentLimit", 50, 500)?;
    let intent_limit = opt_limit(slice_params, "intentLimit", 100, 500)?;
    let pauses = cmd_list_org_sync_pauses(host)?;
    let incidents = cmd_list_security_incidents(host, &json!({ "limit": incident_limit }))?;
    let intents = cmd_list_local_intents(host, &json!({ "limit": intent_limit }))?;
    let notices = cmd_list_local_sync_notices(host)?;
    let sync_status = state.sync.as_ref().map(|s| s.status_json(&[]));
    Ok(json!({
        "version": tearleads_core::CORE_VERSION,
        "schemaVersion": LOCAL_SCHEMA_LATEST_VERSION,
        "tableCount": all_tables().len(),
        "syncStatus": sync_status,
        "pausedOrganizationIds": take_field(pauses, "pausedOrganizationIds"),
        "recentIncidents": take_field(incidents, "incidents"),
        "recentIntents": take_field(intents, "intents"),
        "recentNotices": take_field(notices, "notices"),
    }))
}

pub(crate) fn cmd_get_slice_snapshot<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let slice_key = req_str(params, "slice")?;
    let Some(slice) = SliceId::parse_key(slice_key) else {
        return Err((
            "invalid_params",
            format!("unknown viewmodel slice '{slice_key}'"),
        ));
    };
    let slice_params = match params.get("params") {
        None | Some(Value::Null) => &Value::Null,
        Some(v) if v.is_object() => v,
        Some(_) => {
            return Err((
                "invalid_params",
                "optional field 'params' must be a JSON object".to_owned(),
            ));
        }
    };
    let state_value = match slice {
        SliceId::Runtime => build_runtime_slice(host, state)?,
        SliceId::Explorer => build_explorer_slice(host, slice_params)?,
        SliceId::DocumentSession => build_document_session_slice(host, slice_params)?,
        SliceId::DocumentHistory => build_document_history_slice(host, slice_params)?,
        SliceId::Calendar => build_calendar_slice(host, slice_params)?,
        SliceId::SyncQueues => build_sync_queues_slice(host, state, slice_params)?,
        SliceId::OrgManager => build_org_manager_slice(host, slice_params)?,
        SliceId::Favorites => build_favorites_slice(host, slice_params)?,
        SliceId::Contacts => cmd_list_contacts(host, slice_params)?,
        SliceId::SystemMonitor => build_system_monitor_slice(host, state, slice_params)?,
    };
    Ok(json!({
        "slice": slice.key(),
        "revision": state.slice_revision(slice).0,
        "state": state_value,
    }))
}
