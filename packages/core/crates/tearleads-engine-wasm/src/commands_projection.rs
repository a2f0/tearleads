//! Device-first local projection, container primary document, dormant recovery
//! folder, pending download queue, and focused document blame command handlers
//! for `tearleads-engine-wasm`.

#[cfg(not(target_arch = "wasm32"))]
use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
#[cfg(not(target_arch = "wasm32"))]
use tearleads_client::repos::documents::get_document;
#[cfg(not(target_arch = "wasm32"))]
use tearleads_engine::editing::{
    CONTAINER_METADATA_APP_KIND, ProjectionContainerNode, RecoveryFolder, discard_recovery_folder,
    list_recovery_folders, set_container_primary_document,
};
#[cfg(not(target_arch = "wasm32"))]
use tearleads_engine::editing::{DOCUMENTS_APP_KIND, MAX_BLAME_CHARACTER_COUNT};
use tearleads_engine::editing::{
    DocumentAttributionInterval, DocumentBlameReport, DocumentHistoryViewer,
    compute_document_blame_report, count_pending_downloads as count_engine_pending_downloads,
};
#[cfg(not(target_arch = "wasm32"))]
use tearleads_engine::editing::{
    PendingDownloadObjectKind, PendingDownloadQueueItem, PendingDownloadReason,
    list_pending_downloads,
};
#[cfg(not(target_arch = "wasm32"))]
use tearleads_viewmodels::slice::SliceId;

#[cfg(not(target_arch = "wasm32"))]
use crate::commands::{opt_limit, opt_str, req_str};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_container_mutations::auto_enqueue_metadata_sync;
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_documents::derive_record_peer_id;
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_sessions_encode::encode_blame_report;
use crate::commands_sessions_parse::map_editing_error;
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_sessions_parse::parse_attribution_segments;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
#[cfg(not(target_arch = "wasm32"))]
use crate::host_bridge::{HostRng, format_epoch_ms_iso};
#[cfg(not(target_arch = "wasm32"))]
use crate::session_state::WasmEngineState;

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn encode_projection_container_node(node: &ProjectionContainerNode) -> Value {
    json!({
        "id": node.id,
        "organizationId": node.organization_id,
        "parentId": node.parent_id,
        "metadataDocumentId": node.metadata_document_id,
        "systemSlot": node.system_slot,
        "name": node.name,
        "icon": node.icon,
        "primaryDocumentId": node.primary_document_id,
        "effectiveAccessLevel": node.effective_access_level,
        "rootLaneMember": node.root_lane_member,
        "metadataReady": node.metadata_ready,
    })
}

#[cfg(not(target_arch = "wasm32"))]
fn encode_recovery_folder(folder: &RecoveryFolder) -> Value {
    json!({
        "containerId": folder.container_id,
        "organizationId": folder.organization_id,
        "name": folder.name,
        "icon": folder.icon,
        "primaryDocumentId": folder.primary_document_id,
        "pendingUpdateCount": folder.pending_update_count,
        "hasStructuralIntent": folder.has_structural_intent,
        "revision": folder.revision,
    })
}

#[cfg(not(target_arch = "wasm32"))]
fn encode_pending_download(item: &PendingDownloadQueueItem) -> Value {
    match item {
        PendingDownloadQueueItem::Content {
            local_id,
            document_id,
            object_kind,
            title,
            reason,
            last_error,
        } => json!({
            "kind": "content",
            "localId": local_id,
            "documentId": document_id,
            "objectKind": match object_kind {
                PendingDownloadObjectKind::Document => "document",
                PendingDownloadObjectKind::Container => "container",
            },
            "title": title,
            "reason": match reason {
                PendingDownloadReason::Initial => "initial",
                PendingDownloadReason::Continuation => "continuation",
            },
            "lastError": last_error,
        }),
        PendingDownloadQueueItem::Attachment {
            local_id,
            document_id,
            title,
            last_error,
            slot_id,
            file_name,
        } => json!({
            "kind": "attachment",
            "localId": local_id,
            "documentId": document_id,
            "title": title,
            "lastError": last_error,
            "slotId": slot_id,
            "fileName": file_name,
        }),
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn cmd_set_container_primary_document<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    let document_id = opt_str(params, "documentId")?;
    let runtime_seed = req_str(params, "runtimePeerSeed")?;
    let user_id = opt_str(params, "userId")?;
    let now_iso = format_epoch_ms_iso(host.now_ms());

    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let existing = get_document(&mut storage, CONTAINER_METADATA_APP_KIND, container_id)
        .map_err(crate::cmd_errors::repo_err)?;
    let peer_salt = existing.as_ref().and_then(|doc| doc.peer_salt.as_deref());
    let peer_id = derive_record_peer_id(runtime_seed, user_id, container_id, peer_salt)?;

    let node = set_container_primary_document(
        &mut storage,
        &mut rng,
        container_id,
        document_id,
        peer_id,
        &now_iso,
    )
    .map_err(|err| map_editing_error(&err))?;
    auto_enqueue_metadata_sync(state, &node.id, node.metadata_document_id.as_deref());
    Ok(json!({ "container": encode_projection_container_node(&node) }))
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn cmd_list_recovery_folders<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let current_org = opt_str(params, "currentOrganizationId")?;
    let accessible = match params.get("accessibleOrganizationIds") {
        None | Some(Value::Null) => None,
        Some(raw) => {
            let Some(arr) = raw.as_array() else {
                return Err(crate::cmd_errors::err_msg(
                    "invalid_params",
                    "'accessibleOrganizationIds' must be an array of strings",
                ));
            };
            let mut ids = Vec::with_capacity(arr.len());
            for entry in arr {
                let Some(s) = entry.as_str().filter(|v| !v.is_empty()) else {
                    return Err((
                        "invalid_params",
                        "every entry in 'accessibleOrganizationIds' must be a non-empty string"
                            .to_owned(),
                    ));
                };
                ids.push(s.to_owned());
            }
            Some(ids)
        }
    };
    let mut storage = HostStoragePort::new(host);
    let folders = list_recovery_folders(&mut storage, current_org, accessible.as_deref())
        .map_err(|err| map_editing_error(&err))?;
    let encoded: Vec<Value> = folders.iter().map(encode_recovery_folder).collect();
    Ok(json!({ "recoveryFolders": encoded }))
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn cmd_discard_recovery_folder<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    let organization_id = req_str(params, "organizationId")?;
    let expected_revision = req_str(params, "expectedRevision")?;
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let discarded = discard_recovery_folder(
        &mut storage,
        container_id,
        organization_id,
        expected_revision,
        &now_iso,
    )
    .map_err(|err| map_editing_error(&err))?;
    Ok(json!({
        "containerId": container_id,
        "discarded": discarded,
    }))
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn cmd_list_pending_downloads<H: EngineHostCallbacks>(
    host: &H,
) -> Result<Value, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let items = list_pending_downloads(&mut storage).map_err(|err| map_editing_error(&err))?;
    let encoded: Vec<Value> = items.iter().map(encode_pending_download).collect();
    Ok(json!({ "items": encoded }))
}

pub(crate) fn inspect_document_blame_core<H: EngineHostCallbacks>(
    host: &H,
    local_id: &str,
    app_kind: &str,
    max_characters: usize,
    stop_index: Option<isize>,
    segments: &[DocumentAttributionInterval],
) -> Result<(usize, isize, DocumentBlameReport), (&'static str, String)> {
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
    let latest_index = isize::try_from(stop_count).unwrap_or(0) - 1;
    let target_index = stop_index.unwrap_or(latest_index);
    let doc = viewer
        .checkout_at(target_index)
        .map_err(|err| map_editing_error(&err))?;
    let report = compute_document_blame_report(doc, segments, max_characters)
        .map_err(|err| map_editing_error(&err))?;
    Ok((stop_count, target_index, report))
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn cmd_inspect_document_blame<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let app_kind = opt_str(params, "appKind")?.unwrap_or(DOCUMENTS_APP_KIND);
    let max_characters = opt_limit(
        params,
        "maxCharacters",
        MAX_BLAME_CHARACTER_COUNT,
        MAX_BLAME_CHARACTER_COUNT,
    )?;
    let segments = parse_attribution_segments(params)?;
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
    let segs = segments.as_deref().unwrap_or(&[]);
    let (stop_count, target_index, report) =
        inspect_document_blame_core(host, local_id, app_kind, max_characters, stop_index, segs)?;
    Ok(json!({
        "localId": local_id,
        "stopCount": stop_count,
        "stopIndex": target_index,
        "blame": encode_blame_report(&report),
    }))
}

/// Fast count of dormant recovery folders not currently materialized in `containers`.
pub(crate) fn count_recovery_folders<H: EngineHostCallbacks>(
    host: &H,
    organization_id: Option<&str>,
) -> Result<usize, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let query = match organization_id {
        Some(org_id) => SqlQuery {
            sql: r#"SELECT COUNT(*) AS cnt FROM "dormant_container_metadata" d
                    WHERE d.organization_id = ?1
                      AND d.container_id <> ''
                      AND NOT EXISTS (SELECT 1 FROM "containers" c WHERE c.id = d.container_id)"#
                .to_owned(),
            bindings: vec![SqlValue::Text(org_id.to_owned())],
        },
        None => SqlQuery {
            sql: r#"SELECT COUNT(*) AS cnt FROM "dormant_container_metadata" d
                    WHERE d.container_id <> '' AND d.organization_id <> ''
                      AND NOT EXISTS (SELECT 1 FROM "containers" c WHERE c.id = d.container_id)"#
                .to_owned(),
            bindings: Vec::new(),
        },
    };
    let res = storage.exec(&query).map_err(crate::cmd_errors::repo_err)?;
    let count = res
        .rows
        .first()
        .and_then(|r| r.columns.get("cnt"))
        .and_then(|v| match v {
            SqlValue::Integer(n) => usize::try_from(*n).ok(),
            _ => None,
        })
        .unwrap_or(0);
    Ok(count)
}

/// Count of durable pending content and attachment downloads for slice summaries.
pub(crate) fn count_pending_downloads<H: EngineHostCallbacks>(
    host: &H,
    organization_id: Option<&str>,
) -> Result<usize, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    count_engine_pending_downloads(&mut storage, organization_id)
        .map_err(|err| map_editing_error(&err))
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn dirty_slices_for_projection_command(method: &str, result: &Value) -> Vec<SliceId> {
    match method {
        "setContainerPrimaryDocument" => vec![
            SliceId::Explorer,
            SliceId::Favorites,
            SliceId::SyncQueues,
            SliceId::SystemMonitor,
        ],
        "discardRecoveryFolder"
            if result.get("discarded").and_then(Value::as_bool) == Some(true) =>
        {
            vec![
                SliceId::Explorer,
                SliceId::DocumentSession,
                SliceId::Favorites,
                SliceId::OrgManager,
                SliceId::SyncQueues,
                SliceId::SystemMonitor,
            ]
        }
        _ => Vec::new(),
    }
}
