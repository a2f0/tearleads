//! Coarse domain command dispatcher executing SQLite, CRDT, sync, and backup commands.

#[cfg(test)]
use serde_json::{Value, json};
#[cfg(test)]
use tearleads_client::schema::{LOCAL_SCHEMA_LATEST_VERSION, all_tables};
use tearleads_client::schema::{ensure_full_database_schema, run_local_repairs};

pub(crate) use crate::commands_params::req_str;
#[cfg(test)]
pub(crate) use crate::commands_params::{err_json, opt_bool, opt_limit, opt_str};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::WasmEngineState;
#[cfg(test)]
use crate::{
    backup::commands_backup::{cmd_read_blob, cmd_write_blob},
    commands_bootstrap::{
        cmd_bootstrap_local_root_container, cmd_get_bound_user_id, cmd_set_identity_account_binding,
    },
    commands_slices::{cmd_list_slice_revisions, dirty_slices_for_command},
    containers::commands_container_mutations::dispatch_mutation_or_seed_method,
    containers::commands_containers::{
        cmd_get_container, cmd_list_containers, cmd_upsert_container,
    },
    containers::commands_held_places::cmd_confirm_held_place,
    documents::commands_doc_lifecycle::{cmd_delete_document, cmd_list_document_history},
    documents::commands_documents::{cmd_read_document, cmd_save_document},
    documents::commands_projection::cmd_set_container_primary_document,
    documents::commands_sessions::{
        cmd_apply_document_session_edit, cmd_close_document_session, cmd_open_document_session,
    },
    org::commands_org::{
        cmd_get_device_enrollment, cmd_list_local_sync_notices, cmd_list_org_sync_pauses,
        cmd_list_security_incidents, cmd_record_security_incident, cmd_set_org_sync_pause,
    },
    org::commands_remote_org_local::{
        cmd_abandon_policy_journal, cmd_discard_unreadable_policy_journal,
        cmd_get_policy_journal_status, cmd_measure_org_device_data_usage,
    },
    queries::commands_pending_writes::json::cmd_list_pending_writes,
    remote::commands_remote::{
        cmd_remote_auth_workflow, cmd_remote_container_mutation, cmd_remote_org_workflow,
    },
    remote::commands_remote_reset::cmd_clear_remote_sync_state,
    remote::remote_secrets::cmd_take_remote_workflow_result,
    sync::commands_sync::{
        cmd_clear_session, cmd_install_blob_key, cmd_sync_http_error, cmd_sync_http_response,
        cmd_sync_init, cmd_sync_logout, cmd_sync_refresh_root_lane, cmd_sync_request_attachment,
        cmd_sync_request_crawl, cmd_sync_request_document, cmd_sync_set_online,
        cmd_sync_set_session, cmd_sync_status, cmd_sync_step, cmd_sync_timer, cmd_sync_ws_close,
        cmd_sync_ws_frame, cmd_sync_ws_open,
    },
    sync::commands_sync_creds::cmd_sync_install_credentials,
    sync::sync_download_history::{cmd_clear_download_history, cmd_list_download_history},
};

#[cfg(test)]
fn is_sync_delta_method(method: &str) -> bool {
    matches!(
        method,
        "syncStep"
            | "syncDeliverHttpResponse"
            | "syncDeliverHttpError"
            | "syncOnWsOpen"
            | "syncOnWsFrame"
            | "syncOnWsClose"
            | "syncOnTimer"
    )
}

/// Dispatches one legacy JSON command envelope `{ "method": "...", "params": { ... } }`
/// against `host` and per-instance `state` (retained strictly for `#[cfg(test)]`
/// Rust unit tests; all production hosts use `dispatch_engine_proto_with_state`).
#[cfg(test)]
#[must_use]
pub(crate) fn dispatch_engine_command_with_state<H: EngineHostCallbacks>(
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
    state.begin_command();
    let track_sync_delta = is_sync_delta_method(method);
    let prev_sync_fp = track_sync_delta
        .then(|| state.sync_status_fingerprint())
        .flatten();

    let outcome = dispatch_method(host, state, method, params);

    match outcome {
        Ok(result) => {
            let sync_changed = !track_sync_delta || state.sync_status_fingerprint() != prev_sync_fp;
            finalize_command_slices(host, method, params, &result, sync_changed, state);
            serde_json::to_vec(&json!({ "ok": true, "result": result }))
                .unwrap_or_else(|_| err_json("encode_error", "failed to serialize response"))
        }
        Err((code, message)) => err_json(code, &message),
    }
}

#[cfg(test)]
fn dispatch_proto_migrated_method<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Option<Result<Value, (&'static str, String)>> {
    let outcome = match method {
        "installBlobKey" => cmd_install_blob_key(state, params),
        "clearSession" => Ok(cmd_clear_session(host, state)),
        "migrateSchema" => {
            if let Err(err) = migrate_schema_core(host, state) {
                Err(err)
            } else {
                Ok(json!({
                    "schemaVersion": LOCAL_SCHEMA_LATEST_VERSION,
                    "tableCount": all_tables().len(),
                }))
            }
        }
        "listSliceRevisions" => Ok(cmd_list_slice_revisions(state)),
        "writeBlob" => cmd_write_blob(host, state, params),
        "readBlob" => cmd_read_blob(host, state, params),
        "bootstrapLocalRootContainer" => cmd_bootstrap_local_root_container(host, params),
        "getContainer" => cmd_get_container(host, state, params),
        "listContainers" => cmd_list_containers(host, state, params),
        "upsertContainer" => cmd_upsert_container(host, params),
        "setContainerPrimaryDocument" => cmd_set_container_primary_document(host, state, params),
        "saveDocument" => cmd_save_document(host, state, params),
        "readDocument" => cmd_read_document(host, params),
        "deleteDocument" => cmd_delete_document(host, state, params),
        "listDocumentHistory" => cmd_list_document_history(host, params),
        "openDocumentSession" => cmd_open_document_session(host, state, params),
        "applyDocumentSessionEdit" => cmd_apply_document_session_edit(host, state, params),
        "closeDocumentSession" => cmd_close_document_session(host, state, params),
        "listDownloadHistory" => Ok(cmd_list_download_history(state)),
        "clearDownloadHistory" => Ok(cmd_clear_download_history(state)),
        "listOrgSyncPauses" => cmd_list_org_sync_pauses(host),
        "setOrgSyncPause" => cmd_set_org_sync_pause(host, state, params),
        "listLocalSyncNotices" => cmd_list_local_sync_notices(host),
        "confirmHeldPlace" => cmd_confirm_held_place(host, state, params),
        other => return dispatch_host_param_method(host, other, params),
    };
    Some(outcome)
}

#[cfg(test)]
type CmdResult = Result<Value, (&'static str, String)>;
#[cfg(test)]
type HostParamHandler<H> = fn(&H, &Value) -> CmdResult;

#[cfg(test)]
fn dispatch_host_param_method<H: EngineHostCallbacks>(
    host: &H,
    method: &str,
    params: &Value,
) -> Option<CmdResult> {
    let handler: HostParamHandler<H> = match method {
        "getBoundUserId" => cmd_get_bound_user_id,
        "setIdentityAccountBinding" => cmd_set_identity_account_binding,
        "listPendingWrites" => cmd_list_pending_writes,
        "measureOrgDeviceDataUsage" => cmd_measure_org_device_data_usage,
        "getPolicyJournalStatus" => cmd_get_policy_journal_status,
        "abandonPolicyJournal" => cmd_abandon_policy_journal,
        "discardUnreadablePolicyJournal" => cmd_discard_unreadable_policy_journal,
        "listSecurityIncidents" => cmd_list_security_incidents,
        "recordSecurityIncident" => cmd_record_security_incident,
        "getDeviceEnrollment" => cmd_get_device_enrollment,
        _ => return None,
    };
    Some(handler(host, params))
}

#[cfg(test)]
fn dispatch_method<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    if let Some(outcome) = dispatch_proto_migrated_method(host, state, method, params) {
        return outcome;
    }
    match method {
        "clearRemoteSyncState" => cmd_clear_remote_sync_state(host, state, params),
        other => dispatch_sync_or_remote_method(host, state, other, params),
    }
}

#[cfg(test)]
fn dispatch_sync_or_remote_method<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    match method {
        "syncInit" => cmd_sync_init(state, params),
        "syncSetSession" => cmd_sync_set_session(host, state, params),
        "syncInstallCredentials" => cmd_sync_install_credentials(host, state, params),
        "syncRequestCrawl" => cmd_sync_request_crawl(host, state, params),
        "syncRefreshRootLane" => cmd_sync_refresh_root_lane(host, state, params),
        "syncRequestDocumentSync" => cmd_sync_request_document(host, state, params),
        "syncRequestAttachmentSync" => cmd_sync_request_attachment(state, params),
        "remoteContainerMutation" => cmd_remote_container_mutation(host, state, params),
        "remoteAuthWorkflow" => cmd_remote_auth_workflow(host, state, params),
        "remoteOrgWorkflow" => cmd_remote_org_workflow(host, state, params),
        "takeRemoteWorkflowResult" => cmd_take_remote_workflow_result(state, params),
        "syncStep" => cmd_sync_step(host, state),
        "syncDeliverHttpResponse" => cmd_sync_http_response(host, state, params),
        "syncDeliverHttpError" => cmd_sync_http_error(host, state, params),
        "syncOnWsOpen" => cmd_sync_ws_open(host, state),
        "syncOnWsFrame" => cmd_sync_ws_frame(host, state, params),
        "syncOnWsClose" => cmd_sync_ws_close(host, state, params),
        "syncOnTimer" => cmd_sync_timer(host, state, params),
        "syncLogout" => cmd_sync_logout(host, state, params),
        "syncSetOnline" => cmd_sync_set_online(host, state, params),
        "syncStatus" => cmd_sync_status(state),
        other => {
            dispatch_mutation_or_seed_method(host, state, other, params).unwrap_or_else(|| {
                Err((
                    "unknown_method",
                    format!("unknown tearleads-runtime method '{other}'"),
                ))
            })
        }
    }
}

#[cfg(test)]
fn finalize_command_slices<H: EngineHostCallbacks>(
    host: &H,
    method: &str,
    params: &Value,
    result: &Value,
    sync_changed: bool,
    state: &mut WasmEngineState,
) {
    let sessions_invalidated = reconcile_editing_sessions(host, method, params, state);
    let mut dirty = dirty_slices_for_command(method, params, result, sync_changed);
    if sessions_invalidated
        && !dirty.contains(&tearleads_viewmodels::slice::SliceId::DocumentSession)
    {
        dirty.push(tearleads_viewmodels::slice::SliceId::DocumentSession);
    }
    if !dirty.is_empty() {
        state.bump_slices(&dirty);
    }
}

#[cfg(test)]
fn reconcile_editing_sessions<H: EngineHostCallbacks>(
    host: &H,
    method: &str,
    params: &Value,
    state: &mut WasmEngineState,
) -> bool {
    match method {
        "saveDocument" | "deleteDocument" | "restoreDocumentContent" => params
            .get("localId")
            .and_then(Value::as_str)
            .is_some_and(|local_id| state.editing_sessions.close_session(local_id)),
        "clearRemoteSyncState" | "seedLocalContinuity" | "seedLocalSyncRefusals" => {
            let had_open = !state.editing_sessions.is_empty();
            state.editing_sessions.clear();
            had_open
        }
        "relinkDocument"
        | "purgeContainer"
        | "emptyTrash"
        | "purgeDocument"
        | "syncStep"
        | "syncDeliverHttpResponse"
        | "syncOnWsFrame"
            if !state.editing_sessions.is_empty() =>
        {
            let before_count = state.editing_sessions.len();
            let mut storage = HostStoragePort::new(host);
            let failures = state.editing_sessions.sync_refresh_all(&mut storage);
            !failures.is_empty() || state.editing_sessions.len() != before_count
        }
        _ => false,
    }
}

pub(crate) fn migrate_schema_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
) -> Result<(), (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let now_ms = i64::try_from(host.now_ms()).unwrap_or(i64::MAX);
    ensure_full_database_schema(&mut storage, now_ms)
        .map_err(|err| crate::cmd_errors::tagged_err("schema_error", err))?;
    run_local_repairs(&mut storage, now_ms);
    state.backup_sessions.sweep_orphaned_chunks(host);
    Ok(())
}
