//! Coarse domain command dispatcher executing SQLite, CRDT, sync, and backup commands.

use serde_json::{Value, json};
use tearleads_client::schema::ensure_full_database_schema;
#[cfg(not(target_arch = "wasm32"))]
use tearleads_client::schema::{LOCAL_SCHEMA_LATEST_VERSION, all_tables};
#[cfg(not(target_arch = "wasm32"))]
use tearleads_engine::projectors::ALL_REGISTERED_DOCUMENT_KINDS;

#[cfg(not(target_arch = "wasm32"))]
use crate::commands_backup::{
    cmd_delete_blob, cmd_export_backup, cmd_inspect_backup, cmd_read_blob, cmd_restore_backup,
    cmd_write_blob,
};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_backup_stream::{
    cmd_abort_backup_session, cmd_append_backup_restore_chunk, cmd_begin_backup_export,
    cmd_begin_backup_restore, cmd_finish_backup_export, cmd_finish_backup_restore,
    cmd_read_backup_export_chunk,
};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_blob_info::cmd_list_blob_info;
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_bootstrap::{
    cmd_bootstrap_local_root_container, cmd_get_database_characteristics,
};
use crate::commands_bootstrap::{
    cmd_get_bound_user_id, cmd_list_local_organizations, cmd_set_identity_account_binding,
};
use crate::commands_calendar_queries::{cmd_list_calendar_sources, cmd_query_calendar};
use crate::commands_container_mutations::dispatch_mutation_or_seed_method;
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_containers::{
    cmd_delete_containers, cmd_get_container, cmd_list_child_containers, cmd_list_containers,
    cmd_record_container_tombstone, cmd_search_containers, cmd_upsert_container,
};
use crate::commands_doc_lifecycle::{
    cmd_delete_document, cmd_list_contacts, cmd_list_document_container_links,
    cmd_list_document_history, cmd_set_document_container_links,
};
use crate::commands_documents::{cmd_list_documents, cmd_read_document, cmd_save_document};
use crate::commands_org::{
    cmd_get_device_enrollment, cmd_get_org_read_model, cmd_list_local_intents,
    cmd_list_local_sync_notices, cmd_list_org_sync_pauses, cmd_list_security_incidents,
    cmd_record_security_incident, cmd_set_org_sync_pause,
};
pub(crate) use crate::commands_params::{err_json, opt_bool, opt_limit, opt_str, req_str};
use crate::commands_pending_writes::{cmd_dismiss_local_sync_notice, cmd_list_pending_writes};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_projection::{
    cmd_discard_recovery_folder, cmd_list_recovery_folders, cmd_set_container_primary_document,
};
use crate::commands_projection::{cmd_inspect_document_blame, cmd_list_pending_downloads};
use crate::commands_queries::{
    cmd_list_all_documents, cmd_list_contact_identity_candidates, cmd_load_document_summary,
};
use crate::commands_remote::{
    cmd_remote_auth_workflow, cmd_remote_container_mutation, cmd_remote_org_workflow,
    cmd_remote_root_admin,
};
use crate::commands_remote_org_local::{
    cmd_abandon_policy_journal, cmd_discard_unreadable_policy_journal,
    cmd_get_policy_journal_status, cmd_measure_org_device_data_usage,
};
use crate::commands_remote_reset::cmd_clear_remote_sync_state;
use crate::commands_search::cmd_search_documents;
use crate::commands_sessions::{
    cmd_apply_document_session_edit, cmd_close_document_session, cmd_inspect_document_history,
    cmd_open_document_session, cmd_run_index_backfill_batch,
};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_slices::cmd_list_slice_revisions;
use crate::commands_slices::{cmd_get_slice_snapshot, dirty_slices_for_command};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_sync::{cmd_clear_session, cmd_install_blob_key};
use crate::commands_sync::{
    cmd_sync_fetch_purge_proof, cmd_sync_http_error, cmd_sync_http_response, cmd_sync_init,
    cmd_sync_list_document_attachments, cmd_sync_logout, cmd_sync_pull_document_page,
    cmd_sync_query_container_projections, cmd_sync_refresh_root_lane, cmd_sync_request_attachment,
    cmd_sync_request_crawl, cmd_sync_request_document, cmd_sync_set_online, cmd_sync_set_session,
    cmd_sync_status, cmd_sync_step, cmd_sync_timer, cmd_sync_ws_close, cmd_sync_ws_frame,
    cmd_sync_ws_open,
};
use crate::commands_sync_creds::cmd_sync_install_credentials;
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_thumbnails::{
    cmd_delete_blob_thumbnail, cmd_get_blob_thumbnail, cmd_list_blobs_needing_thumbnails,
    cmd_record_blob_thumbnail,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::remote_secrets::cmd_take_remote_workflow_result;
use crate::session_state::WasmEngineState;
use crate::sync_download_history::{cmd_clear_download_history, cmd_list_download_history};

/// Stateless convenience dispatcher creating an ephemeral [`WasmEngineState`].
#[must_use]
pub fn dispatch_engine_command<H: EngineHostCallbacks>(host: &H, req_bytes: &[u8]) -> Vec<u8> {
    let mut state = WasmEngineState::new();
    dispatch_engine_command_with_state(host, &mut state, req_bytes)
}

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

#[cfg(not(target_arch = "wasm32"))]
fn dispatch_proto_migrated_method<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Option<Result<Value, (&'static str, String)>> {
    let outcome = match method {
        "version" => Ok(json!({
            "version": tearleads_core::CORE_VERSION,
            "schemaVersion": LOCAL_SCHEMA_LATEST_VERSION,
            "tableCount": all_tables().len(),
            "registeredKinds": ALL_REGISTERED_DOCUMENT_KINDS,
        })),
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
        "getDatabaseCharacteristics" => cmd_get_database_characteristics(host),
        "getBlobThumbnail" => cmd_get_blob_thumbnail(host, params),
        "recordBlobThumbnail" => cmd_record_blob_thumbnail(host, params),
        "deleteBlobThumbnail" => cmd_delete_blob_thumbnail(host, params),
        "listBlobsNeedingThumbnails" => cmd_list_blobs_needing_thumbnails(host, params),
        "listBlobInfo" => cmd_list_blob_info(host, params),
        "listSliceRevisions" => Ok(cmd_list_slice_revisions(state)),
        "writeBlob" => cmd_write_blob(host, state, params),
        "readBlob" => cmd_read_blob(host, state, params),
        "deleteBlob" => cmd_delete_blob(host, state, params),
        "exportBackup" => cmd_export_backup(host, state, params),
        "inspectBackup" => cmd_inspect_backup(params),
        "restoreBackup" => cmd_restore_backup(host, state, params),
        "beginBackupExport" => cmd_begin_backup_export(host, state, params),
        "readBackupExportChunk" => cmd_read_backup_export_chunk(host, state, params),
        "finishBackupExport" => cmd_finish_backup_export(host, state, params),
        "beginBackupRestore" => cmd_begin_backup_restore(host, state, params),
        "appendBackupRestoreChunk" => cmd_append_backup_restore_chunk(host, state, params),
        "finishBackupRestore" => cmd_finish_backup_restore(host, state, params),
        "abortBackupSession" => cmd_abort_backup_session(host, state, params),
        "bootstrapLocalRootContainer" => cmd_bootstrap_local_root_container(host, params),
        "getContainer" => cmd_get_container(host, state, params),
        "listContainers" => cmd_list_containers(host, state, params),
        "listChildContainers" => cmd_list_child_containers(host, state, params),
        "upsertContainer" => cmd_upsert_container(host, params),
        "deleteContainers" => cmd_delete_containers(host, state, params),
        "searchContainers" => cmd_search_containers(host, params),
        "recordContainerTombstone" => cmd_record_container_tombstone(host, params),
        "setContainerPrimaryDocument" => cmd_set_container_primary_document(host, state, params),
        "listRecoveryFolders" => cmd_list_recovery_folders(host, params),
        "discardRecoveryFolder" => cmd_discard_recovery_folder(host, params),
        _ => return None,
    };
    Some(outcome)
}

type CmdResult = Result<Value, (&'static str, String)>;
type HostParamHandler<H> = fn(&H, &Value) -> CmdResult;

fn dispatch_host_param_method<H: EngineHostCallbacks>(
    host: &H,
    method: &str,
    params: &Value,
) -> Option<CmdResult> {
    let handler: HostParamHandler<H> = match method {
        "getBoundUserId" => cmd_get_bound_user_id,
        "setIdentityAccountBinding" => cmd_set_identity_account_binding,
        "listLocalOrganizations" => cmd_list_local_organizations,
        "inspectDocumentBlame" => cmd_inspect_document_blame,
        "readDocument" => cmd_read_document,
        "inspectDocumentHistory" => cmd_inspect_document_history,
        "runIndexBackfillBatch" => cmd_run_index_backfill_batch,
        "setDocumentContainerLinks" => cmd_set_document_container_links,
        "listDocumentContainerLinks" => cmd_list_document_container_links,
        "listDocumentHistory" => cmd_list_document_history,
        "listDocuments" => cmd_list_documents,
        "listAllDocuments" => cmd_list_all_documents,
        "loadDocumentSummary" => cmd_load_document_summary,
        "searchDocuments" => cmd_search_documents,
        "queryCalendar" => cmd_query_calendar,
        "listCalendarSources" => cmd_list_calendar_sources,
        "listContacts" => cmd_list_contacts,
        "listContactIdentityCandidates" => cmd_list_contact_identity_candidates,
        "listPendingWrites" => cmd_list_pending_writes,
        "dismissLocalSyncNotice" => cmd_dismiss_local_sync_notice,
        "getOrgReadModel" => cmd_get_org_read_model,
        "measureOrgDeviceDataUsage" => cmd_measure_org_device_data_usage,
        "getPolicyJournalStatus" => cmd_get_policy_journal_status,
        "abandonPolicyJournal" => cmd_abandon_policy_journal,
        "discardUnreadablePolicyJournal" => cmd_discard_unreadable_policy_journal,
        "listLocalIntents" => cmd_list_local_intents,
        "listSecurityIncidents" => cmd_list_security_incidents,
        "recordSecurityIncident" => cmd_record_security_incident,
        "getDeviceEnrollment" => cmd_get_device_enrollment,
        _ => return None,
    };
    Some(handler(host, params))
}

fn dispatch_method<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(outcome) = dispatch_proto_migrated_method(host, state, method, params) {
        return outcome;
    }
    if let Some(outcome) = dispatch_host_param_method(host, method, params) {
        return outcome;
    }
    match method {
        "listPendingDownloads" => cmd_list_pending_downloads(host),
        "listDownloadHistory" => Ok(cmd_list_download_history(state)),
        "clearDownloadHistory" => Ok(cmd_clear_download_history(state)),
        "saveDocument" => cmd_save_document_guarded(host, state, params),
        "deleteDocument" => cmd_delete_document(host, state, params),
        "openDocumentSession" => cmd_open_document_session(host, state, params),
        "applyDocumentSessionEdit" => cmd_apply_document_session_edit(host, state, params),
        "closeDocumentSession" => cmd_close_document_session(state, params),
        "clearRemoteSyncState" => cmd_clear_remote_sync_state(host, state, params),
        "listOrgSyncPauses" => cmd_list_org_sync_pauses(host),
        "setOrgSyncPause" => cmd_set_org_sync_pause(host, state, params),
        "listLocalSyncNotices" => cmd_list_local_sync_notices(host),
        "getSliceSnapshot" => cmd_get_slice_snapshot(host, state, params),
        other => dispatch_sync_or_remote_method(host, state, other, params),
    }
}

fn dispatch_sync_or_remote_method<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    match method {
        "syncInit" => cmd_sync_init(state, params),
        "syncSetSession" => cmd_sync_set_session(state, params),
        "syncInstallCredentials" => cmd_sync_install_credentials(host, state, params),
        "syncRequestCrawl" => cmd_sync_request_crawl(host, state, params),
        "syncRefreshRootLane" => cmd_sync_refresh_root_lane(host, state, params),
        "syncRequestDocumentSync" => cmd_sync_request_document(host, state, params),
        "syncRequestAttachmentSync" => cmd_sync_request_attachment(state, params),
        "syncPullDocumentPage" => cmd_sync_pull_document_page(host, state, params),
        "syncFetchPurgeProof" => cmd_sync_fetch_purge_proof(host, state, params),
        "syncQueryContainerProjections" => {
            cmd_sync_query_container_projections(host, state, params)
        }
        "syncListDocumentAttachments" => cmd_sync_list_document_attachments(host, state, params),
        "remoteContainerMutation" => cmd_remote_container_mutation(host, state, params),
        "unwrapContainerKeks" => {
            let fallback_keys = state
                .sync
                .as_ref()
                .and_then(|s| s.executor.as_ref())
                .map(tearleads_engine::sync::executor::DefaultSyncLaneExecutor::caller_keys);
            crate::commands_remote_containers::cmd_unwrap_container_keks(params, fallback_keys)
        }
        "remoteAuthWorkflow" => cmd_remote_auth_workflow(host, state, params),
        "remoteOrgWorkflow" => cmd_remote_org_workflow(host, state, params),
        "remoteRootAdmin" => cmd_remote_root_admin(host, state, params),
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
                    format!("unknown tearleads-engine-wasm method '{other}'"),
                ))
            })
        }
    }
}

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

fn cmd_save_document_guarded<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    if let Some(lid) = params.get("localId").and_then(Value::as_str)
        && state
            .editing_sessions
            .get(lid)
            .is_some_and(tearleads_engine::editing::DocumentSession::unsaved_local_edits)
    {
        return Err((
            "unsaved_session_edits",
            format!(
                "document session '{lid}' has unflushed stageOnly edits; flush or close it before calling saveDocument"
            ),
        ));
    }
    cmd_save_document(host, state, params)
}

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
        "restoreBackup"
        | "finishBackupRestore"
        | "clearRemoteSyncState"
        | "seedLocalContinuity"
        | "seedLocalSyncRefusals" => {
            let had_open = !state.editing_sessions.is_empty();
            state.editing_sessions.clear();
            had_open
        }
        "setDocumentContainerLinks"
        | "relinkDocument"
        | "purgeContainer"
        | "emptyTrash"
        | "purgeDocument"
        | "discardRecoveryFolder"
        | "syncStep"
        | "syncDeliverHttpResponse"
        | "syncOnWsFrame"
        | "syncPullDocumentPage"
        | "syncFetchPurgeProof"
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
        .map_err(|err| ("schema_error", err.to_string()))?;
    state.backup_sessions.sweep_orphaned_chunks(host);
    Ok(())
}
