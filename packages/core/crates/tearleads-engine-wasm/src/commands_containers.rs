//! Container CRUD, tree listing, FTS5 hybrid search, cascade deletion, and
//! hydration tombstone command handlers for `tearleads-engine-wasm`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::persistence::projections::normalize_document_search_text;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, count_pending_container_intents, delete_containers_cascade,
    get_container, list_all_containers, list_child_containers, record_container_tombstone,
    upsert_container,
};
use tearleads_client::repos::org_ops::read_org_sync_pause_state;
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::search::{
    delete_container_search_entry, search_containers_hybrid, upsert_container_search_entry,
};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;

use crate::commands::{opt_bool, opt_limit, opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

fn encode_container_summary_with(
    c: &ContainerRecord,
    primary_document_id: Option<&str>,
    sync_state: &str,
) -> Value {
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
        "primaryDocumentId": primary_document_id,
        "syncState": sync_state,
    })
}

fn read_container_primary_document_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Option<String> {
    let rec =
        reconstruct_document_from_storage(storage, CONTAINER_METADATA_APP_KIND, container_id, 1)
            .ok()?;
    if rec.checkpoint.is_none() && rec.tail_rows.is_empty() {
        return None;
    }
    let map = rec.doc.get_map("container");
    match map.get("primaryDocumentId") {
        Some(loro::ValueOrContainer::Value(loro::LoroValue::String(s))) if !s.trim().is_empty() => {
            Some((*s).clone())
        }
        _ => None,
    }
}

/// Computes `primaryDocumentId` and `syncState` (`"local-only" | "pending" | "synced" | "blocked"`)
/// for a batch of containers in minimal SQL round-trips.
#[inline(never)]
pub(crate) fn encode_container_summaries<S: StoragePort + ?Sized>(
    storage: &mut S,
    containers: &[ContainerRecord],
) -> Vec<Value> {
    if containers.is_empty() {
        return Vec::new();
    }
    let mut blocked_ids = BTreeSet::new();
    let mut pending_ids = BTreeSet::new();
    if let Ok(res) = storage.exec(&SqlQuery {
        sql: r#"SELECT subject_id, sync_status FROM "local_intents"
                WHERE lane IN ('container.create', 'container.move')"#
            .to_owned(),
        bindings: Vec::new(),
    }) {
        for row in &res.rows {
            if let (Some(SqlValue::Text(sid)), Some(SqlValue::Text(st))) = (
                row.columns.get("subject_id"),
                row.columns.get("sync_status"),
            ) {
                match st.as_str() {
                    "blocked" | "denied" | "unavailable" => {
                        blocked_ids.insert(sid.clone());
                    }
                    "pending" => {
                        pending_ids.insert(sid.clone());
                    }
                    _ => {}
                }
            }
        }
    }
    if let Ok(res) = storage.exec(&SqlQuery {
        sql: r#"SELECT DISTINCT local_id FROM "document_history_updates"
                WHERE app_kind = 'container-metadata' AND update_id IS NOT NULL"#
            .to_owned(),
        bindings: Vec::new(),
    }) {
        for row in &res.rows {
            if let Some(SqlValue::Text(lid)) = row.columns.get("local_id") {
                pending_ids.insert(lid.clone());
            }
        }
    }
    let mut meta_doc_ids = BTreeSet::new();
    let mut meta_failure_map: BTreeMap<String, String> = BTreeMap::new();
    if let Ok(res) = storage.exec(&SqlQuery {
        sql: r#"SELECT local_id, sync_failure_code FROM "documents"
                WHERE app_kind = 'container-metadata'"#
            .to_owned(),
        bindings: Vec::new(),
    }) {
        for row in &res.rows {
            if let Some(SqlValue::Text(lid)) = row.columns.get("local_id") {
                meta_doc_ids.insert(lid.clone());
                if let Some(SqlValue::Text(code)) = row.columns.get("sync_failure_code")
                    && !code.is_empty()
                {
                    meta_failure_map.insert(lid.clone(), code.clone());
                }
            }
        }
    }

    containers
        .iter()
        .map(|c| {
            let primary_doc_id = if meta_doc_ids.contains(&c.id) {
                read_container_primary_document_id(storage, &c.id)
            } else {
                None
            };
            let sync_state = if blocked_ids.contains(&c.id) || meta_failure_map.contains_key(&c.id)
            {
                "blocked"
            } else if pending_ids.contains(&c.id) {
                "pending"
            } else if c.server_created_at.is_none() && c.metadata_document_id.is_none() {
                "local-only"
            } else {
                "synced"
            };
            encode_container_summary_with(c, primary_doc_id.as_deref(), sync_state)
        })
        .collect()
}

pub(crate) fn cmd_upsert_container<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let id = req_str(params, "id")?.to_owned();
    let organization_id = req_str(params, "organizationId")?.to_owned();
    let parent_id = opt_str(params, "parentId")?.map(str::to_owned);
    let root_lane_member = opt_bool(params, "rootLaneMember", parent_id.is_none())?;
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
    let encoded = found.map(|c| {
        encode_container_summaries(&mut storage, std::slice::from_ref(&c))
            .into_iter()
            .next()
            .unwrap_or(Value::Null)
    });
    Ok(json!({
        "container": encoded,
    }))
}

pub(crate) fn cmd_list_containers<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let org_filter = opt_str(params, "organizationId")?;
    let mut storage = HostStoragePort::new(host);
    let all = list_all_containers(&mut storage).map_err(|e| ("repo_error", e.to_string()))?;
    let filtered: Vec<ContainerRecord> = all
        .into_iter()
        .filter(|c| org_filter.is_none_or(|org| c.organization_id == org))
        .collect();
    let items = encode_container_summaries(&mut storage, &filtered);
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
    let items = encode_container_summaries(&mut storage, &children);
    Ok(json!({ "containers": items }))
}

enum ContainerDeleteOutcome {
    Paused {
        container_id: String,
    },
    PendingIntents {
        container_id: String,
        count: u64,
    },
    Deleted {
        present: usize,
        all_ids: BTreeSet<String>,
    },
}

/// Local-only cascade container cleanup (recursively deletes the requested
/// containers, all descendant child containers, their FTS5 search entries, and
/// dangling document container links; does not queue a server-side delete
/// intent). Refuses containers belonging to a paused org or carrying pending
/// local intents unless `force: true` is passed. `deletedCount` counts every
/// existing container removed across the deleted subtree(s).
pub(crate) fn cmd_delete_containers<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let Some(arr) = params.get("ids").and_then(Value::as_array) else {
        return Err(("invalid_params", "missing required 'ids' array".to_owned()));
    };
    let force = opt_bool(params, "force", false)?;
    let mut seed_ids = BTreeSet::new();
    for raw in arr {
        let Some(id) = raw.as_str().filter(|s| !s.is_empty()) else {
            return Err((
                "invalid_params",
                "every entry in 'ids' must be a non-empty string".to_owned(),
            ));
        };
        seed_ids.insert(id.to_owned());
    }
    let mut storage = HostStoragePort::new(host);
    let outcome = run_in_savepoint(&mut storage, "engine_delete_containers", |tx| {
        let pauses = read_org_sync_pause_state(tx)?;
        let mut all_ids = BTreeSet::new();
        let mut queue: Vec<String> = seed_ids.into_iter().collect();
        let mut present = 0_usize;
        while let Some(id) = queue.pop() {
            if !all_ids.insert(id.clone()) {
                continue;
            }
            if let Some(record) = get_container(tx, &id)? {
                present += 1;
                if !force && pauses.paused.contains(&record.organization_id) {
                    return Ok(ContainerDeleteOutcome::Paused { container_id: id });
                }
            }
            if !force {
                let pending = count_pending_container_intents(tx, &id)?;
                if pending > 0 {
                    return Ok(ContainerDeleteOutcome::PendingIntents {
                        container_id: id,
                        count: pending,
                    });
                }
            }
            for child in list_child_containers(tx, &id)? {
                queue.push(child.id);
            }
        }
        for id in &all_ids {
            let _ = delete_container_search_entry(tx, id)?;
        }
        let id_refs: Vec<&str> = all_ids.iter().map(String::as_str).collect();
        delete_containers_cascade(tx, &id_refs)?;
        Ok(ContainerDeleteOutcome::Deleted { present, all_ids })
    })
    .map_err(|e| ("repo_error", e.to_string()))?;

    match outcome {
        ContainerDeleteOutcome::Paused { container_id } => Err((
            "org_sync_paused",
            format!(
                "cannot delete container '{container_id}' while its organization is paused; pass force: true to override"
            ),
        )),
        ContainerDeleteOutcome::PendingIntents {
            container_id,
            count,
        } => Err((
            "pending_local_writes",
            format!(
                "cannot delete container '{container_id}' with {count} pending local intents; pass force: true to discard"
            ),
        )),
        ContainerDeleteOutcome::Deleted { present, all_ids } => {
            if let Some(ref mut sync) = state.sync {
                sync.engine.drop_container_lanes(&all_ids);
            }
            let mut retained_session_ids = Vec::new();
            if !state.editing_sessions.is_empty() {
                let now_iso = format_epoch_ms_iso(host.now_ms());
                let mut rng = HostRng::new(host);
                let failures = state.editing_sessions.reconcile_deleted_containers(
                    &mut storage,
                    &mut rng,
                    &all_ids,
                    &now_iso,
                );
                retained_session_ids = failures.into_iter().map(|(lid, _)| lid).collect();
            }
            if retained_session_ids.is_empty() {
                Ok(json!({ "deletedCount": present }))
            } else {
                Ok(json!({
                    "deletedCount": present,
                    "retainedSessionIds": retained_session_ids,
                }))
            }
        }
    }
}

pub(crate) fn cmd_search_containers<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let query = params.get("query").and_then(Value::as_str).unwrap_or("");
    let limit = opt_limit(params, "limit", 50, 500)?;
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
