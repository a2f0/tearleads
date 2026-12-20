//! Container CRUD, tree listing, FTS5 hybrid search, cascade deletion, and
//! hydration tombstone command handlers for `tearleads-engine-wasm`.

use std::collections::BTreeSet;

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::persistence::projections::normalize_document_search_text;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{
    ContainerRecord, count_pending_container_intents, delete_containers_cascade, get_container,
    list_all_containers, list_child_containers, upsert_container,
};
#[cfg(test)]
use tearleads_client::repos::containers::{TombstoneReason, record_container_tombstone};
use tearleads_client::repos::org_ops::read_org_sync_pause_state;
use tearleads_client::repos::refused_roots::without_refused_roots;
use tearleads_client::repos::run_in_savepoint;
#[cfg(test)]
use tearleads_client::repos::search::search_containers_hybrid;
use tearleads_client::repos::search::{
    delete_container_search_entry, upsert_container_search_entry,
};

#[cfg(test)]
use crate::commands::{opt_bool, opt_limit, opt_str, req_str};
#[cfg(test)]
pub(crate) use crate::commands_containers_summary::encode_container_summaries;
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

pub(crate) fn upsert_container_core<H: EngineHostCallbacks>(
    host: &H,
    record: &ContainerRecord,
) -> Result<(), (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    run_in_savepoint(&mut storage, "engine_upsert_container", |tx| {
        upsert_container(tx, record)?;
        if let Some(ref name) = record.display_name {
            let normalized = normalize_document_search_text(name, 512);
            upsert_container_search_entry(tx, &record.id, name, &normalized)?;
        } else {
            let _ = delete_container_search_entry(tx, &record.id)?;
        }
        Ok(())
    })
    .map_err(crate::cmd_errors::repo_err)
}

#[cfg(test)]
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
        display_name,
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
    upsert_container_core(host, &record)?;
    Ok(json!({ "id": id }))
}

#[cfg(test)]
pub(crate) fn cmd_get_container<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let id = req_str(params, "id")?;
    let mut storage = HostStoragePort::new(host);
    let found = get_container(&mut storage, id).map_err(crate::cmd_errors::repo_err)?;
    let encoded = match found {
        Some(c) => Some(
            encode_container_summaries(
                &mut storage,
                std::slice::from_ref(&c),
                &mut state.primary_doc_cache,
            )?
            .into_iter()
            .next()
            .unwrap_or(Value::Null),
        ),
        None => None,
    };
    Ok(json!({
        "container": encoded,
    }))
}

/// The folders that the page may show, see [`without_refused_roots`].
pub(crate) fn shown_container_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<BTreeSet<String>, (&'static str, String)> {
    let all = list_all_containers(storage)
        .and_then(|all| without_refused_roots(storage, all))
        .map_err(crate::cmd_errors::repo_err)?;
    let ids = all.into_iter().map(|it| it.id);
    Ok(tearleads_core::canonical::collect_btree_set(ids))
}

#[cfg(test)]
pub(crate) fn cmd_list_containers<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let org_filter = opt_str(params, "organizationId")?;
    let mut storage = HostStoragePort::new(host);
    let all = list_all_containers(&mut storage)
        .and_then(|all| without_refused_roots(&mut storage, all))
        .map_err(crate::cmd_errors::repo_err)?;
    let filtered: Vec<ContainerRecord> = all
        .into_iter()
        .filter(|c| org_filter.is_none_or(|org| c.organization_id == org))
        .collect();
    let items = encode_container_summaries(&mut storage, &filtered, &mut state.primary_doc_cache)?;
    Ok(json!({ "containers": items }))
}

#[cfg(test)]
pub(crate) fn cmd_list_child_containers<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let parent_id = req_str(params, "parentId")?;
    let mut storage = HostStoragePort::new(host);
    let mut children =
        list_child_containers(&mut storage, parent_id).map_err(crate::cmd_errors::repo_err)?;
    let shown = shown_container_ids(&mut storage)?;
    children.retain(|it| shown.contains(&it.id));
    let items = encode_container_summaries(&mut storage, &children, &mut state.primary_doc_cache)?;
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

/// Core local-only cascade container cleanup shared by Protobuf and JSON handlers.
pub(crate) fn delete_containers_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    seed_ids: BTreeSet<String>,
    force: bool,
) -> Result<(usize, Vec<String>), (&'static str, String)> {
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
    .map_err(crate::cmd_errors::repo_err)?;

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
            Ok((present, retained_session_ids))
        }
    }
}

/// Local-only cascade container cleanup (recursively deletes the requested
/// containers, all descendant child containers, their FTS5 search entries, and
/// dangling document container links; does not queue a server-side delete
/// intent). Refuses containers belonging to a paused org or carrying pending
/// local intents unless `force: true` is passed. `deletedCount` counts every
/// existing container removed across the deleted subtree(s).
#[cfg(test)]
pub(crate) fn cmd_delete_containers<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let Some(arr) = params.get("ids").and_then(Value::as_array) else {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "missing required 'ids' array",
        ));
    };
    let force = opt_bool(params, "force", false)?;
    let mut seed_ids = BTreeSet::new();
    for raw in arr {
        let Some(id) = raw.as_str().filter(|s| !s.is_empty()) else {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "every entry in 'ids' must be a non-empty string",
            ));
        };
        seed_ids.insert(id.to_owned());
    }
    let (present, retained_session_ids) = delete_containers_core(host, state, seed_ids, force)?;
    if retained_session_ids.is_empty() {
        Ok(json!({ "deletedCount": present }))
    } else {
        Ok(json!({
            "deletedCount": present,
            "retainedSessionIds": retained_session_ids,
        }))
    }
}

#[cfg(test)]
pub(crate) fn cmd_search_containers<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let query = params.get("query").and_then(Value::as_str).unwrap_or("");
    let limit = opt_limit(params, "limit", 50, 500)?;
    let mut storage = HostStoragePort::new(host);
    let mut ids = search_containers_hybrid(&mut storage, query, limit)
        .map_err(crate::cmd_errors::repo_err)?;
    let shown = shown_container_ids(&mut storage)?;
    ids.retain(|id| shown.contains(id));
    Ok(json!({ "containerIds": ids }))
}

#[cfg(test)]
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
        .map_err(crate::cmd_errors::repo_err)?;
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
