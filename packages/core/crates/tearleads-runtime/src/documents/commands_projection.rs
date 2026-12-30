//! Device-first local projection, container primary document, dormant recovery
//! folder, pending download queue, and focused document blame command handlers
//! for `tearleads-engine-wasm`.

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
#[cfg(test)]
use tearleads_engine::editing::ProjectionContainerNode;
use tearleads_engine::editing::{
    DocumentBlameReport, DocumentHistoryViewer, compute_document_blame_report,
    count_pending_downloads as count_engine_pending_downloads,
};
#[cfg(test)]
use tearleads_viewmodels::slice::SliceId;

#[cfg(test)]
use crate::commands::opt_str;
#[cfg(test)]
use crate::containers::commands_container_mutations::{
    ContainerMetadataEdit, cmd_edit_container_metadata,
};
use crate::documents::commands_sessions_parse::map_editing_error;
use crate::documents::proto_documents_attribution::{
    read_runtime_document_attribution_context, spans_to_attribution_intervals,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::WasmEngineState;

#[cfg(test)]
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

#[cfg(test)]
pub(crate) fn cmd_set_container_primary_document<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let document_id = opt_str(params, "documentId")?;
    cmd_edit_container_metadata(
        host,
        state,
        params,
        ContainerMetadataEdit::SetPrimaryDocument(document_id),
    )
}

pub(crate) fn inspect_document_blame_core<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    local_id: &str,
    app_kind: &str,
    max_characters: Option<usize>,
    stop_index: Option<isize>,
) -> Result<(usize, isize, DocumentBlameReport), (&'static str, String)> {
    let attr = read_runtime_document_attribution_context(host, state, app_kind, local_id)?;
    let segments = spans_to_attribution_intervals(&attr.spans);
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
    let report =
        compute_document_blame_report(doc, &segments, &attr.baseline_peers, max_characters)
            .map_err(|err| map_editing_error(&err))?;
    Ok((stop_count, target_index, report))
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

#[cfg(test)]
pub(crate) fn dirty_slices_for_projection_command(method: &str) -> Vec<SliceId> {
    match method {
        "setContainerPrimaryDocument" => vec![
            SliceId::Explorer,
            SliceId::Favorites,
            SliceId::SyncQueues,
            SliceId::SystemMonitor,
        ],
        _ => Vec::new(),
    }
}
