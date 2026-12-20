//! Container upsert for `tearleads-engine-wasm`, and the read and search commands
//! that its tests share.

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::persistence::projections::normalize_document_search_text;
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
#[cfg(test)]
use tearleads_client::repos::containers::{get_container, list_all_containers};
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
#[cfg(test)]
use crate::host_bridge::format_epoch_ms_iso;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
#[cfg(test)]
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

#[cfg(test)]
pub(crate) fn cmd_list_containers<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let org_filter = opt_str(params, "organizationId")?;
    let mut storage = HostStoragePort::new(host);
    let all = list_all_containers(&mut storage).map_err(crate::cmd_errors::repo_err)?;
    let filtered: Vec<ContainerRecord> = all
        .into_iter()
        .filter(|c| org_filter.is_none_or(|org| c.organization_id == org))
        .collect();
    let items = encode_container_summaries(&mut storage, &filtered, &mut state.primary_doc_cache)?;
    Ok(json!({ "containers": items }))
}

#[cfg(test)]
pub(crate) fn cmd_search_containers<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let query = params.get("query").and_then(Value::as_str).unwrap_or("");
    let limit = opt_limit(params, "limit", 50, 500)?;
    let mut storage = HostStoragePort::new(host);
    let ids = search_containers_hybrid(&mut storage, query, limit)
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(json!({ "containerIds": ids }))
}
