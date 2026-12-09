//! Coarse domain command dispatcher executing SQLite migrations, containers,
//! Loro CRDT document mutations + 26-projector materialization, FTS5 search,
//! calendar queries, and `.tbu` v19 backup/restore synchronously inside the
//! browser Dedicated Worker.

use serde_json::{Value, json};
use tearleads_client::repos::containers::{ContainerRecord, list_all_containers, upsert_container};
use tearleads_client::schema::{
    LOCAL_SCHEMA_LATEST_VERSION, all_tables, ensure_full_database_schema,
};
use tearleads_engine::projectors::ALL_REGISTERED_DOCUMENT_KINDS;

use crate::commands_backup::{
    cmd_delete_blob, cmd_export_backup, cmd_inspect_backup, cmd_read_blob, cmd_restore_backup,
    cmd_write_blob,
};
use crate::commands_documents::{
    cmd_list_documents, cmd_query_calendar, cmd_read_document, cmd_save_document,
    cmd_search_documents,
};
use crate::commands_sync::{
    cmd_clear_session, cmd_install_blob_key, cmd_sync_http_error, cmd_sync_http_response,
    cmd_sync_init, cmd_sync_logout, cmd_sync_request_crawl, cmd_sync_set_session, cmd_sync_status,
    cmd_sync_step, cmd_sync_timer, cmd_sync_ws_close, cmd_sync_ws_frame, cmd_sync_ws_open,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

/// Stateless convenience dispatcher creating an ephemeral [`WasmEngineState`].
#[must_use]
pub fn dispatch_engine_command<H: EngineHostCallbacks>(host: &H, req_bytes: &[u8]) -> Vec<u8> {
    let mut state = WasmEngineState::new();
    dispatch_engine_command_with_state(host, &mut state, req_bytes)
}

/// Dispatches one JSON command envelope `{ "method": "...", "params": { ... } }`
/// against `host` and per-instance `state`, returning UTF-8 JSON
/// `{ "ok": true, "result": ... }` or `{ "ok": false, "code": "...", "message": "..." }`.
#[must_use]
pub fn dispatch_engine_command_with_state<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    req_bytes: &[u8],
) -> Vec<u8> {
    let parsed: Result<Value, _> = serde_json::from_slice(req_bytes);
    let Ok(Value::Object(root)) = parsed else {
        return err_json("invalid_request", "engine command must be a JSON object");
    };
    let Some(method) = root.get("method").and_then(Value::as_str) else {
        return err_json("invalid_request", "engine command missing 'method' string");
    };
    let params = root.get("params").unwrap_or(&Value::Null);

    let outcome = match method {
        "version" => Ok(json!({
            "version": tearleads_core::CORE_VERSION,
            "schemaVersion": LOCAL_SCHEMA_LATEST_VERSION,
            "tableCount": all_tables().len(),
            "registeredKinds": ALL_REGISTERED_DOCUMENT_KINDS,
        })),
        "installBlobKey" => cmd_install_blob_key(state, params),
        "clearSession" => Ok(cmd_clear_session(state)),
        "migrateSchema" => cmd_migrate_schema(host),
        "upsertContainer" => cmd_upsert_container(host, params),
        "listContainers" => cmd_list_containers(host, params),
        "saveDocument" => cmd_save_document(host, state, params),
        "readDocument" => cmd_read_document(host, params),
        "listDocuments" => cmd_list_documents(host, params),
        "searchDocuments" => cmd_search_documents(host, params),
        "queryCalendar" => cmd_query_calendar(host, params),
        "writeBlob" => cmd_write_blob(host, state, params),
        "readBlob" => cmd_read_blob(host, state, params),
        "deleteBlob" => cmd_delete_blob(host, state, params),
        "exportBackup" => cmd_export_backup(host, state, params),
        "inspectBackup" => cmd_inspect_backup(params),
        "restoreBackup" => cmd_restore_backup(host, state, params),
        "syncInit" => cmd_sync_init(state, params),
        "syncSetSession" => cmd_sync_set_session(state, params),
        "syncRequestCrawl" => cmd_sync_request_crawl(state, params),
        "syncStep" => cmd_sync_step(host, state),
        "syncDeliverHttpResponse" => cmd_sync_http_response(host, state, params),
        "syncDeliverHttpError" => cmd_sync_http_error(host, state, params),
        "syncOnWsOpen" => cmd_sync_ws_open(host, state),
        "syncOnWsFrame" => cmd_sync_ws_frame(host, state, params),
        "syncOnWsClose" => cmd_sync_ws_close(host, state, params),
        "syncOnTimer" => cmd_sync_timer(host, state, params),
        "syncLogout" => cmd_sync_logout(host, state),
        "syncStatus" => cmd_sync_status(state),
        other => Err((
            "unknown_method",
            format!("unknown tearleads-engine-wasm method '{other}'"),
        )),
    };

    match outcome {
        Ok(result) => serde_json::to_vec(&json!({ "ok": true, "result": result }))
            .unwrap_or_else(|_| err_json("encode_error", "failed to serialize response")),
        Err((code, message)) => err_json(code, &message),
    }
}

pub(crate) fn err_json(code: &str, message: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({ "ok": false, "code": code, "message": message })).unwrap_or_else(
        |_| b"{\"ok\":false,\"code\":\"encode_error\",\"message\":\"encode failed\"}".to_vec(),
    )
}

pub(crate) fn req_str<'a>(
    params: &'a Value,
    field: &str,
) -> Result<&'a str, (&'static str, String)> {
    params
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                "invalid_params",
                format!("missing required non-empty string field '{field}'"),
            )
        })
}

pub(crate) fn opt_str<'a>(
    params: &'a Value,
    field: &str,
) -> Result<Option<&'a str>, (&'static str, String)> {
    let Some(raw) = params.get(field) else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let Some(s) = raw.as_str() else {
        return Err((
            "invalid_params",
            format!("optional field '{field}' must be a non-empty string"),
        ));
    };
    if s.is_empty() {
        return Err((
            "invalid_params",
            format!("optional field '{field}' must not be empty"),
        ));
    }
    Ok(Some(s))
}

fn cmd_migrate_schema<H: EngineHostCallbacks>(host: &H) -> Result<Value, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let now_ms = i64::try_from(host.now_ms()).unwrap_or(i64::MAX);
    ensure_full_database_schema(&mut storage, now_ms)
        .map_err(|err| ("schema_error", err.to_string()))?;
    Ok(json!({
        "schemaVersion": LOCAL_SCHEMA_LATEST_VERSION,
        "tableCount": all_tables().len(),
    }))
}

fn cmd_upsert_container<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let id = req_str(params, "id")?.to_owned();
    let organization_id = req_str(params, "organizationId")?.to_owned();
    let parent_id = opt_str(params, "parentId")?.map(str::to_owned);
    let root_lane_member = match params.get("rootLaneMember") {
        None | Some(Value::Null) => parent_id.is_none(),
        Some(raw) => raw.as_bool().ok_or_else(|| {
            (
                "invalid_params",
                "optional field 'rootLaneMember' must be a boolean".to_owned(),
            )
        })?,
    };
    let record = ContainerRecord {
        id: id.clone(),
        organization_id,
        parent_id,
        metadata_document_id: opt_str(params, "metadataDocumentId")?.map(str::to_owned),
        system_slot: opt_str(params, "systemSlot")?.map(str::to_owned),
        display_name: opt_str(params, "displayName")?.map(str::to_owned),
        icon: opt_str(params, "icon")?.map(str::to_owned),
        effective_access_level: opt_str(params, "effectiveAccessLevel")?
            .unwrap_or("admin")
            .to_owned(),
        root_lane_member,
        local_created_at: opt_str(params, "localCreatedAt")?
            .unwrap_or(&now_iso)
            .to_owned(),
        local_updated_at: opt_str(params, "localUpdatedAt")?
            .unwrap_or(&now_iso)
            .to_owned(),
        server_created_at: opt_str(params, "serverCreatedAt")?.map(str::to_owned),
        server_updated_at: opt_str(params, "serverUpdatedAt")?.map(str::to_owned),
    };
    let mut storage = HostStoragePort::new(host);
    upsert_container(&mut storage, &record).map_err(|e| ("repo_error", e.to_string()))?;
    Ok(json!({ "id": id }))
}

fn cmd_list_containers<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let org_filter = match params.get("organizationId") {
        None | Some(Value::Null) => None,
        Some(raw) => match raw.as_str() {
            Some(s) if !s.is_empty() => Some(s),
            _ => {
                return Err((
                    "invalid_params",
                    "listContainers 'organizationId' must be a non-empty string".to_owned(),
                ));
            }
        },
    };
    let mut storage = HostStoragePort::new(host);
    let all = list_all_containers(&mut storage).map_err(|e| ("repo_error", e.to_string()))?;
    let items: Vec<Value> = all
        .into_iter()
        .filter(|c| org_filter.is_none_or(|org| c.organization_id == org))
        .map(|c| {
            json!({
                "id": c.id,
                "organizationId": c.organization_id,
                "parentId": c.parent_id,
                "displayName": c.display_name,
                "systemSlot": c.system_slot,
                "effectiveAccessLevel": c.effective_access_level,
                "rootLaneMember": c.root_lane_member,
                "localUpdatedAt": c.local_updated_at,
            })
        })
        .collect();
    Ok(json!({ "containers": items }))
}
