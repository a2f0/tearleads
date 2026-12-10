//! Document lifecycle (delete, container link replacement, history listing)
//! and contact projection query commands for `tearleads-engine-wasm`.

use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_attachment_projections_by_storage_key,
};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, delete_document_local_records, get_document, list_contact_projections,
    list_document_container_links, replace_document_container_links,
    update_document_projection_container,
};
use tearleads_client::repos::history::{
    HistoryUpdateState, list_history_tail_updates, list_queued_history_updates,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_engine::blobs::BlobStorePort as _;
use tearleads_engine::materializer::delete_document_projections;

use crate::commands::{opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

fn opt_bool(params: &Value, field: &str) -> Result<bool, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(false),
        Some(raw) => raw.as_bool().ok_or_else(|| {
            (
                "invalid_params",
                format!("optional field '{field}' must be a boolean"),
            )
        }),
    }
}

/// Local-only document purge (removes local SQLite document/projection rows and
/// optionally unreferenced blobs; does not queue a server-side delete mutation).
pub(crate) fn cmd_delete_document<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let purge_blobs = opt_bool(params, "purgeBlobs")?;
    let force = opt_bool(params, "force")?;
    let mut blob_store = if purge_blobs {
        Some(state.open_encrypted_blob_store(host, params)?)
    } else {
        None
    };
    let mut storage = HostStoragePort::new(host);
    if !force {
        let queued = list_queued_history_updates(&mut storage, "documents", local_id)
            .map_err(|e| ("repo_error", e.to_string()))?;
        if !queued.is_empty() {
            return Err((
                "pending_local_writes",
                format!(
                    "cannot delete document '{local_id}' with {} unsynced local updates; pass force: true to discard",
                    queued.len()
                ),
            ));
        }
    }
    let candidate_keys: Vec<String> = if purge_blobs {
        list_attachment_blob_projections(&mut storage, local_id)
            .map_err(|e| ("repo_error", e.to_string()))?
            .into_iter()
            .map(|row| row.storage_key)
            .collect()
    } else {
        Vec::new()
    };

    let (deleted, server_doc_id, unreferenced_keys) =
        run_in_savepoint(&mut storage, "engine_delete_doc", |tx| {
            let server_id =
                get_document(tx, "documents", local_id)?.and_then(|doc| doc.document_id);
            delete_document_projections(tx, local_id)?;
            let existed = delete_document_local_records(tx, "documents", local_id)?;
            let mut reclaimable = Vec::new();
            for key in &candidate_keys {
                if list_attachment_projections_by_storage_key(tx, key)?.is_empty() {
                    reclaimable.push(key.clone());
                }
            }
            Ok((existed, server_id, reclaimable))
        })
        .map_err(|e| ("repo_error", e.to_string()))?;

    if let Some(ref mut sync) = state.sync {
        let matches_doc = |(lid, did): &(String, String)| {
            lid == local_id || server_doc_id.as_deref().is_some_and(|sid| did == sid)
        };
        sync.pending_document_syncs
            .retain(|item| !matches_doc(item));
        sync.pending_attachment_syncs
            .retain(|item| !matches_doc(item));
    }

    let mut purged_blob_count = 0_u64;
    let mut failed_blob_keys = Vec::new();
    if let Some(ref mut blobs) = blob_store {
        for key in &unreferenced_keys {
            if blobs.delete_blob(key).is_ok() {
                purged_blob_count = purged_blob_count.saturating_add(1);
            } else {
                failed_blob_keys.push(key.clone());
            }
        }
    }

    Ok(json!({
        "localId": local_id,
        "deleted": deleted,
        "purgedBlobCount": purged_blob_count,
        "failedBlobKeys": failed_blob_keys,
    }))
}

/// Local-only projection container-link update preserving caller order (first
/// container ID becomes the primary `document_projection.container_id`; does
/// not queue a server link-set mutation intent).
pub(crate) fn cmd_set_document_container_links<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let Some(arr) = params.get("containerIds").and_then(Value::as_array) else {
        return Err((
            "invalid_params",
            "missing required 'containerIds' array".to_owned(),
        ));
    };
    let mut container_ids = Vec::with_capacity(arr.len());
    for raw in arr {
        let Some(cid) = raw.as_str().filter(|s| !s.is_empty()) else {
            return Err((
                "invalid_params",
                "every containerId must be a non-empty string".to_owned(),
            ));
        };
        if !container_ids.iter().any(|existing| existing == cid) {
            container_ids.push(cid.to_owned());
        }
    }
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let Some(existing) = get_document(&mut storage, "documents", local_id)
        .map_err(|e| ("repo_error", e.to_string()))?
    else {
        return Err(("not_found", format!("document '{local_id}' not found")));
    };
    if matches!(
        existing.sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ) {
        return Err((
            "document_remotely_purged",
            format!("cannot relink terminally purged document '{local_id}'"),
        ));
    }
    let refs: Vec<&str> = container_ids.iter().map(String::as_str).collect();
    let primary = refs.first().copied();
    run_in_savepoint(&mut storage, "engine_relink_doc", |tx| {
        replace_document_container_links(tx, local_id, &refs, &now_iso)?;
        update_document_projection_container(tx, local_id, primary, &now_iso)?;
        Ok(())
    })
    .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(json!({
        "localId": local_id,
        "containerIds": container_ids,
    }))
}

pub(crate) fn cmd_list_document_container_links<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let mut storage = HostStoragePort::new(host);
    let links = list_document_container_links(&mut storage, local_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(json!({ "containerIds": links }))
}

pub(crate) fn cmd_list_document_history<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let include_payloads = match params.get("includePayloads") {
        None | Some(Value::Null) => false,
        Some(raw) => raw.as_bool().ok_or_else(|| {
            (
                "invalid_params",
                "optional field 'includePayloads' must be a boolean".to_owned(),
            )
        })?,
    };
    let limit = usize::try_from(params.get("limit").and_then(Value::as_u64).unwrap_or(500))
        .unwrap_or(500)
        .clamp(1, 5000);
    let mut storage = HostStoragePort::new(host);
    let updates = list_history_tail_updates(&mut storage, "documents", local_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let items: Vec<Value> = updates
        .into_iter()
        .take(limit)
        .map(|u| {
            let (status, origin, update_id, rekey_count) = match u.state {
                HistoryUpdateState::QueuedLocal {
                    update_id,
                    rekey_count,
                    ..
                } => ("queued_local", Some("local"), Some(update_id), rekey_count),
                HistoryUpdateState::Outbox {
                    update_id,
                    rekey_count,
                    ..
                } => ("outbox", Some("outbox"), Some(update_id), rekey_count),
                HistoryUpdateState::SettledTail {
                    origin,
                    rekey_count,
                } => ("settled", Some(origin.as_str()), None, rekey_count),
            };
            let mut obj = json!({
                "id": u.id,
                "status": status,
                "origin": origin,
                "updateId": update_id,
                "rekeyCount": rekey_count,
                "createdAt": u.created_at,
            });
            if include_payloads && let Some(map) = obj.as_object_mut() {
                map.insert("updateData".to_owned(), Value::String(u.update_data));
            }
            obj
        })
        .collect();
    Ok(json!({ "updates": items }))
}

pub(crate) fn cmd_list_contacts<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = opt_str(params, "containerId")?;
    let limit = usize::try_from(params.get("limit").and_then(Value::as_u64).unwrap_or(500))
        .unwrap_or(500)
        .clamp(1, 5000);
    let mut storage = HostStoragePort::new(host);
    let contacts = list_contact_projections(&mut storage, container_id, limit)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let items: Vec<Value> = contacts
        .into_iter()
        .map(|c| {
            json!({
                "localId": c.local_id,
                "documentId": c.document_id,
                "containerId": c.container_id,
                "firstName": c.first_name,
                "lastName": c.last_name,
                "nickname": c.nickname,
                "birthday": c.birthday,
                "userId": c.user_id,
                "encapsulationPublicKey": c.encapsulation_public_key,
                "isSelf": c.is_self,
                "updatedAt": c.updated_at,
            })
        })
        .collect();
    Ok(json!({ "contacts": items }))
}
