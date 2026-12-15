//! Command handlers for per-instance blob key installation (`installBlobKey`,
//! `clearSession`) and step-driven Sans-I/O sync (`syncInit`, `syncSetSession`,
//! `syncRequestCrawl`, `syncStep`, `syncDeliverHttpResponse`,
//! `syncDeliverHttpError`, `syncOnWsOpen`, `syncOnWsFrame`, `syncOnWsClose`,
//! `syncOnTimer`, `syncLogout`, `syncStatus`).

use serde_json::{Value, json};
use tearleads_client::ports::PortError;
use tearleads_engine::sync::coordinator::SyncEngineConfig;
use tearleads_engine::sync::document_sync_wire::DocumentPullFrontier;
use tearleads_engine::sync::http::{LoginWsTicket, SessionContext};

use crate::commands::{opt_bool, opt_str, req_str};
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::{InstalledBlobEncryption, WasmEngineState, decode_blob_key_params};
use crate::sync_effects::{
    MAX_SYNC_HTTP_BLOB_BODY_BYTES, MAX_SYNC_HTTP_BODY_BYTES, decode_http_response,
};
use crate::sync_runtime::WasmSyncRuntime;

fn req_u64(params: &Value, field: &str) -> Result<u64, (&'static str, String)> {
    params.get(field).and_then(Value::as_u64).ok_or_else(|| {
        (
            "invalid_params",
            format!("'{field}' must be a non-negative integer"),
        )
    })
}

fn require_sync(
    state: &mut WasmEngineState,
) -> Result<&mut WasmSyncRuntime, (&'static str, String)> {
    state.sync.as_mut().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })
}

fn split_sync(
    state: &mut WasmEngineState,
) -> Result<(&mut WasmSyncRuntime, Option<&InstalledBlobEncryption>), (&'static str, String)> {
    let WasmEngineState {
        ref blob_encryption,
        ref mut sync,
        ..
    } = *state;
    let runtime = sync.as_mut().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })?;
    Ok((runtime, blob_encryption.as_ref()))
}

pub(crate) fn cmd_install_blob_key(
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let allow_local_seeding = opt_bool(params, "allowLocalSeeding", false)?;
    let (key, namespace) = decode_blob_key_params(params)?;
    state.latch_local_seeding_policy(allow_local_seeding)?;
    state.install_blob_encryption(key, namespace);
    Ok(json!({ "installed": true }))
}

pub(crate) fn cmd_clear_session<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
) -> Value {
    state.backup_sessions.cleanup_all(host);
    state.clear();
    json!({ "cleared": true })
}

pub(crate) fn cmd_sync_init(
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let api_origin = req_str(params, "apiOrigin")?.to_owned();
    let app_kind = opt_str(params, "appKind")?
        .unwrap_or("documents")
        .to_owned();
    let user_id = req_str(params, "userId")?.to_owned();
    let device_id = req_str(params, "deviceId")?.to_owned();
    let carried_root_binding = state
        .sync
        .as_ref()
        .and_then(|prev| prev.session_root_binding.clone())
        .filter(|(uid, _, _)| uid == &user_id);
    let carried_ws_ticket = state
        .sync
        .as_ref()
        .and_then(|prev| prev.pending_login_ws_ticket.clone())
        .filter(|(uid, _, _)| uid == &user_id);
    let carried_primed = state
        .sync
        .as_ref()
        .and_then(|prev| prev.primed_bootstrap.clone())
        .filter(|(uid, _)| uid == &user_id);
    let mut runtime = WasmSyncRuntime::new(SyncEngineConfig {
        api_origin,
        app_kind,
        user_id,
        device_id,
    });
    runtime.session_root_binding = carried_root_binding;
    runtime.pending_login_ws_ticket = carried_ws_ticket;
    runtime.primed_bootstrap = carried_primed;
    let status = runtime.status_json(&[]);
    state.sync = Some(runtime);
    Ok(status)
}

pub(crate) fn cmd_sync_set_session(
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let user_id = req_str(params, "userId")?.to_owned();
    let token = req_str(params, "token")?.to_owned();
    let issued_at_ms = req_u64(params, "issuedAtMs")?;
    let login_ws_ticket = match params.get("loginWsTicket") {
        None | Some(Value::Null) => None,
        Some(obj) => {
            let ticket = req_str(obj, "ticket")?.to_owned();
            let ticket_issued = req_u64(obj, "issuedAtMs")?;
            Some(LoginWsTicket {
                ticket,
                issued_at_ms: ticket_issued,
            })
        }
    };
    let runtime = require_sync(state)?;
    let login_ws_ticket = login_ws_ticket.or_else(|| {
        let matches = runtime
            .pending_login_ws_ticket
            .as_ref()
            .is_some_and(|(uid, tok, _)| uid == &user_id && tok == &token);
        if matches {
            runtime
                .pending_login_ws_ticket
                .take()
                .map(|(_, _, ticket)| ticket)
        } else {
            None
        }
    });
    runtime.set_session(SessionContext {
        user_id,
        token,
        issued_at_ms,
        login_ws_ticket,
    })?;
    runtime.engine.scheduler_mut().clear_all_backoff();
    Ok(runtime.status_json(&[]))
}

pub(crate) fn cmd_sync_request_crawl<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let parent_id = opt_str(params, "parentId")?.map(str::to_owned);
    let container_id = opt_str(params, "containerId")?.map(str::to_owned);
    if parent_id.is_some() && container_id.is_some() {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "specify either 'parentId' or 'containerId', not both",
        ));
    }
    let runtime = require_sync(state)?;
    if let Some(cid) = container_id {
        let mut storage = crate::host_bridge::HostStoragePort::new(host);
        let app_kind = runtime.engine.config().app_kind.clone();
        let _ = tearleads_client::ports::StoragePort::exec(
            &mut storage,
            &tearleads_client::ports::SqlQuery {
                sql: r#"UPDATE "documents"
                        SET sync_failure_code = NULL,
                            sync_failure_message = NULL,
                            sync_failure_attempted_at = NULL
                        WHERE app_kind = ?1
                          AND document_id IS NULL
                          AND (sync_failure_code IS NOT NULL OR sync_failure_message IS NOT NULL)
                          AND EXISTS (
                            SELECT 1 FROM "document_projection" p
                            WHERE p.local_id = "documents".local_id AND p.container_id = ?2
                          )"#
                .to_owned(),
                bindings: vec![
                    tearleads_client::ports::SqlValue::Text(app_kind.clone()),
                    tearleads_client::ports::SqlValue::Text(cid.clone()),
                ],
            },
        );
        if let Ok(Some(ctr)) =
            tearleads_client::repos::containers::get_container(&mut storage, &cid)
            && let Some(meta_id) = ctr.metadata_document_id.filter(|s| !s.is_empty())
        {
            runtime
                .engine
                .scheduler_mut()
                .clear_backoff(&format!("meta:{meta_id}"));
            runtime
                .engine
                .request_metadata_document_sync(cid.clone(), meta_id);
        }
        if let Ok(res) = tearleads_client::ports::StoragePort::exec(
            &mut storage,
            &tearleads_client::ports::SqlQuery {
                sql: r#"SELECT d.local_id, d.document_id
                        FROM "documents" d
                        JOIN "document_container_projection" l ON l.document_id = d.document_id
                        WHERE d.app_kind = ?1
                          AND l.container_id = ?2
                          AND d.document_id IS NOT NULL
                          AND d.snapshot_end_version = ''"#
                    .to_owned(),
                bindings: vec![
                    tearleads_client::ports::SqlValue::Text(app_kind),
                    tearleads_client::ports::SqlValue::Text(cid.clone()),
                ],
            },
        ) {
            for row in res.rows {
                if let (
                    Some(tearleads_client::ports::SqlValue::Text(lid)),
                    Some(tearleads_client::ports::SqlValue::Text(did)),
                ) = (row.columns.get("local_id"), row.columns.get("document_id"))
                {
                    runtime
                        .engine
                        .scheduler_mut()
                        .clear_backoff(&format!("doc:{did}"));
                    runtime
                        .engine
                        .request_document_sync(lid.clone(), did.clone());
                }
            }
        }
        runtime.request_document_lane_crawl(cid);
        runtime.engine.scheduler_mut().clear_backoff(
            &tearleads_engine::sync::coordinator_lanes::SyncLaneKind::LocalIntents.key(),
        );
        runtime.request_local_intents_replay();
    } else {
        let key = match parent_id.as_deref() {
            None => "struct:parent:root".to_owned(),
            Some(pid) => format!("struct:parent:{pid}"),
        };
        runtime.engine.scheduler_mut().clear_backoff(&key);
        runtime.request_container_crawl(parent_id);
    }
    Ok(runtime.status_json(&[]))
}

pub(crate) fn cmd_sync_refresh_root_lane<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let confirm_root_child_listing = opt_bool(params, "confirmRootChildListing", false)?;
    let include_active_root_child_lane = opt_bool(params, "includeActiveRootChildLane", false)?;
    let organization_id = opt_str(params, "organizationId")?;
    let (runtime, blob_enc) = split_sync(state)?;
    runtime.refresh_root_lane(
        host,
        blob_enc,
        confirm_root_child_listing,
        include_active_root_child_lane,
        organization_id,
    )
}

pub(crate) fn cmd_sync_step<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
) -> Result<Value, (&'static str, String)> {
    let (runtime, blob_enc) = split_sync(state)?;
    Ok(runtime.step(host, blob_enc))
}

pub(crate) fn cmd_sync_http_response<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let request_id = req_u64(params, "requestId")?;
    let (runtime, blob_enc) = split_sync(state)?;
    let max_body_bytes = if runtime.driver.is_attachment_sync_request(request_id) {
        MAX_SYNC_HTTP_BLOB_BODY_BYTES
    } else {
        MAX_SYNC_HTTP_BODY_BYTES
    };
    let status = match decode_http_response(params, max_body_bytes) {
        Ok(response) => runtime.deliver_http(host, blob_enc, request_id, Ok(response)),
        Err((_code, message)) => {
            runtime.deliver_http(host, blob_enc, request_id, Err(PortError::Io(message)))
        }
    };
    if runtime.take_primary_doc_cache_dirty() {
        state.primary_doc_cache.clear();
    }
    Ok(status)
}

pub(crate) fn cmd_sync_http_error<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let request_id = req_u64(params, "requestId")?;
    let message = req_str(params, "message")?.to_owned();
    let (runtime, blob_enc) = split_sync(state)?;
    Ok(runtime.deliver_http(host, blob_enc, request_id, Err(PortError::Io(message))))
}

pub(crate) fn cmd_sync_ws_open<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
) -> Result<Value, (&'static str, String)> {
    let (runtime, blob_enc) = split_sync(state)?;
    runtime.on_ws_open(host, blob_enc)
}

pub(crate) fn cmd_sync_ws_frame<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let text = params.get("text").and_then(Value::as_str).ok_or_else(|| {
        crate::cmd_errors::err_msg("invalid_params", "missing string field 'text'")
    })?;
    let (runtime, blob_enc) = split_sync(state)?;
    runtime.on_ws_frame(host, blob_enc, text)
}

pub(crate) fn cmd_sync_ws_close<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let code = match params.get("code") {
        None | Some(Value::Null) => None,
        Some(raw) => Some(
            raw.as_u64()
                .and_then(|v| u16::try_from(v).ok())
                .ok_or_else(|| {
                    (
                        "invalid_params",
                        "'code' must be a 16-bit integer".to_owned(),
                    )
                })?,
        ),
    };
    Ok(require_sync(state)?.on_ws_close(host, code))
}

pub(crate) fn cmd_sync_timer<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let timer_id = req_u64(params, "timerId")?;
    let (runtime, blob_enc) = split_sync(state)?;
    Ok(runtime.on_timer(host, blob_enc, timer_id))
}

pub(crate) fn cmd_sync_logout<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let revoke_session = crate::commands::opt_bool(params, "revokeSession", true)?;
    Ok(require_sync(state)?.logout_with_options(host, revoke_session))
}

pub(crate) fn cmd_sync_set_online<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let online = params
        .get("online")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            (
                "invalid_params",
                "missing required boolean field 'online'".to_owned(),
            )
        })?;
    let (runtime, blob_enc) = split_sync(state)?;
    Ok(runtime.set_online(host, blob_enc, online))
}

pub(crate) fn cmd_sync_status(
    state: &mut WasmEngineState,
) -> Result<Value, (&'static str, String)> {
    Ok(require_sync(state)?.status_json(&[]))
}

pub(crate) fn cmd_sync_request_document<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?.to_owned();
    let document_id = req_str(params, "documentId")?.to_owned();
    let if_needed = opt_bool(params, "ifNeeded", false)?;
    let runtime = require_sync(state)?;
    if if_needed {
        let mut storage = crate::host_bridge::HostStoragePort::new(host);
        runtime.request_document_sync_if_needed(&mut storage, local_id, document_id);
    } else {
        runtime.request_document_sync(local_id, document_id);
    }
    Ok(runtime.status_json(&[]))
}

pub(crate) fn cmd_sync_request_attachment(
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?.to_owned();
    let document_id = req_str(params, "documentId")?.to_owned();
    let runtime = require_sync(state)?;
    runtime.request_attachment_sync(local_id, document_id);
    Ok(runtime.status_json(&[]))
}

pub(crate) fn cmd_sync_pull_document_page<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let document_id = req_str(params, "documentId")?.to_owned();
    let content_key_epoch = u32::try_from(req_u64(params, "contentKeyEpoch")?).map_err(|_| {
        (
            "invalid_params",
            "'contentKeyEpoch' out of u32 range".to_owned(),
        )
    })?;
    let expected_link_set_manifest_hash =
        req_str(params, "expectedLinkSetManifestHash")?.to_owned();
    let expected_target_hash = req_str(params, "expectedTargetHash")?.to_owned();
    let max_page_updates = match params.get("maxPageUpdates") {
        None | Some(Value::Null) => None,
        Some(raw) => Some(
            raw.as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| {
                    (
                        "invalid_params",
                        "'maxPageUpdates' must be a non-negative 32-bit integer".to_owned(),
                    )
                })?,
        ),
    };
    let frontier = DocumentPullFrontier {
        document_id,
        content_key_epoch,
        expected_link_set_manifest_hash,
        expected_target_hash,
        local_version_vector: opt_str(params, "localVersionVector")?.map(str::to_owned),
        max_page_updates,
        min_lsn: opt_str(params, "minLsn")?.map(str::to_owned),
        processed_through_update_id: opt_str(params, "processedThroughUpdateId")?
            .map(str::to_owned),
        pull_cursor: opt_str(params, "pullCursor")?.map(str::to_owned),
    };
    require_sync(state)?.start_document_pull_page(host, frontier)
}

pub(crate) use crate::commands_sync_creds::{
    cmd_sync_fetch_purge_proof, cmd_sync_list_document_attachments,
    cmd_sync_query_container_projections,
};
