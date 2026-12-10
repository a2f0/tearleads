//! Container CRUD, tree listing, FTS5 hybrid search, cascade deletion, and
//! hydration tombstone command handlers for `tearleads-engine-wasm`.

use serde_json::{Value, json};
use tearleads_client::persistence::projections::normalize_document_search_text;
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, delete_containers_cascade, get_container,
    list_all_containers, list_child_containers, record_container_tombstone, upsert_container,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::search::{
    delete_container_search_entry, search_containers_hybrid, upsert_container_search_entry,
};

use crate::commands::{opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};

fn encode_container_summary(c: &ContainerRecord) -> Value {
    json!({
        "id": c.id,
        "organizationId": c.organization_id,
        "parentId": c.parent_id,
        "metadataDocumentId": c.metadata_document_id,
        "displayName": c.display_name,
        "icon": c.icon,
        "systemSlot": c.system_slot,
        "effectiveAccessLevel": c.effective_access_level,
        "rootLaneMember": c.root_lane_member,
        "localCreatedAt": c.local_created_at,
        "localUpdatedAt": c.local_updated_at,
        "serverCreatedAt": c.server_created_at,
        "serverUpdatedAt": c.server_updated_at,
    })
}

pub(crate) fn cmd_upsert_container<H: EngineHostCallbacks>(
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
    let display_name = opt_str(params, "displayName")?.map(str::to_owned);
    let record = ContainerRecord {
        id: id.clone(),
        organization_id,
        parent_id,
        metadata_document_id: opt_str(params, "metadataDocumentId")?.map(str::to_owned),
        system_slot: opt_str(params, "systemSlot")?.map(str::to_owned),
        display_name: display_name.clone(),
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
    run_in_savepoint(&mut storage, "engine_upsert_container", |tx| {
        upsert_container(tx, &record)?;
        if let Some(ref name) = display_name {
            let normalized = normalize_document_search_text(name, 512);
            upsert_container_search_entry(tx, &id, name, &normalized)?;
        } else {
            let _ = delete_container_search_entry(tx, &id)?;
        }
        Ok(())
    })
    .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(json!({ "id": id }))
}

pub(crate) fn cmd_get_container<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let id = req_str(params, "id")?;
    let mut storage = HostStoragePort::new(host);
    let found = get_container(&mut storage, id).map_err(|e| ("repo_error", e.to_string()))?;
    Ok(json!({
        "container": found.as_ref().map(encode_container_summary),
    }))
}

pub(crate) fn cmd_list_containers<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let org_filter = opt_str(params, "organizationId")?;
    let mut storage = HostStoragePort::new(host);
    let all = list_all_containers(&mut storage).map_err(|e| ("repo_error", e.to_string()))?;
    let items: Vec<Value> = all
        .iter()
        .filter(|c| org_filter.is_none_or(|org| c.organization_id == org))
        .map(encode_container_summary)
        .collect();
    Ok(json!({ "containers": items }))
}

pub(crate) fn cmd_list_child_containers<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let parent_id = req_str(params, "parentId")?;
    let mut storage = HostStoragePort::new(host);
    let children = list_child_containers(&mut storage, parent_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let items: Vec<Value> = children.iter().map(encode_container_summary).collect();
    Ok(json!({ "containers": items }))
}

/// Local-only cascade container cleanup (recursively deletes the requested
/// containers, all descendant child containers, and their FTS5 search entries;
/// does not queue a server-side container delete intent).
pub(crate) fn cmd_delete_containers<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let Some(arr) = params.get("ids").and_then(Value::as_array) else {
        return Err(("invalid_params", "missing required 'ids' array".to_owned()));
    };
    let mut seed_ids = Vec::with_capacity(arr.len());
    for raw in arr {
        let Some(id) = raw.as_str().filter(|s| !s.is_empty()) else {
            return Err((
                "invalid_params",
                "every entry in 'ids' must be a non-empty string".to_owned(),
            ));
        };
        if !seed_ids.iter().any(|existing| existing == id) {
            seed_ids.push(id.to_owned());
        }
    }
    let mut storage = HostStoragePort::new(host);
    let existing_count = run_in_savepoint(&mut storage, "engine_delete_containers", |tx| {
        let mut all_ids = Vec::new();
        let mut queue = seed_ids;
        let mut present = 0_usize;
        while let Some(id) = queue.pop() {
            if all_ids.iter().any(|seen| seen == &id) {
                continue;
            }
            if get_container(tx, &id)?.is_some() {
                present += 1;
            }
            for child in list_child_containers(tx, &id)? {
                queue.push(child.id);
            }
            let _ = delete_container_search_entry(tx, &id)?;
            all_ids.push(id);
        }
        let id_refs: Vec<&str> = all_ids.iter().map(String::as_str).collect();
        delete_containers_cascade(tx, &id_refs)?;
        Ok(present)
    })
    .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(json!({ "deletedCount": existing_count }))
}

pub(crate) fn cmd_search_containers<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let query = params.get("query").and_then(Value::as_str).unwrap_or("");
    let limit = usize::try_from(params.get("limit").and_then(Value::as_u64).unwrap_or(50))
        .unwrap_or(50)
        .min(500);
    let mut storage = HostStoragePort::new(host);
    let ids = search_containers_hybrid(&mut storage, query, limit)
        .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(json!({ "containerIds": ids }))
}

pub(crate) fn cmd_record_container_tombstone<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    let reason_raw = req_str(params, "reason")?;
    let reason = match reason_raw {
        "deleted" => TombstoneReason::Deleted,
        "access_revoked" => TombstoneReason::AccessRevoked,
        other => {
            return Err((
                "invalid_params",
                format!("unsupported tombstone reason '{other}'"),
            ));
        }
    };
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let updated_at = opt_str(params, "updatedAt")?.unwrap_or(&now_iso);
    let mut storage = HostStoragePort::new(host);
    let tombstone = record_container_tombstone(&mut storage, container_id, reason, updated_at)
        .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(json!({
        "containerId": tombstone.container_id,
        "reason": match tombstone.reason {
            TombstoneReason::Deleted => "deleted",
            TombstoneReason::AccessRevoked => "access_revoked",
        },
        "generation": tombstone.generation,
        "cleared": tombstone.cleared,
        "updatedAt": tombstone.updated_at,
    }))
}
