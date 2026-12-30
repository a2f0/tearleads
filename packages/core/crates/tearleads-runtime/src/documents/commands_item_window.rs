//! One page of what a folder shows (`listItemWindow`): its folders and documents in one order,
//! each with what of it waits to be sent. Also the documents that no folder shows.

use std::cmp::Ordering;

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::containers::{ContainerRecord, list_all_containers};
use tearleads_client::repos::intents::{LocalIntentRecord, LocalIntentSyncStatus};
use tearleads_client::repos::refused_roots::without_refused_roots;
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_core::canonical::{StringMap, sort_stable_by};
use tearleads_engine::editing::{CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND};
use tearleads_proto::engine::v1::window_item::Item as ItemProto;
use tearleads_proto::engine::v1::{
    ContainerSummary, ContainerSyncState, DocumentSummary, ItemSyncState, ItemWindowSort,
    ListItemWindowRequest, ListItemWindowResponse, WindowItem,
};

use crate::cmd_errors::repo_err;
use crate::containers::commands_containers_summary::build_container_summaries;
use crate::containers::proto_containers::encode_container_summary;
use crate::documents::commands_document_summaries::list_summaries;
use crate::documents::document_placements::orphaned_documents_from_where;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{EngineProtoError, validate_opt_non_empty};
use crate::queries::commands_pending_writes::view::leading_refusal;
use crate::queries::commands_pending_writes::{WaitingWrites, list_waiting_writes};
use crate::queries::commands_queries::{
    ListAllDocumentsCoreInput, all_documents_filter, sql_raw_str, sql_str,
};
use crate::read_transaction::ReadTransaction;
use crate::session_state::{ContainerPrimaryDocCache, WasmEngineState};

const MAX_ITEMS: usize = 200;

type CmdError = (&'static str, String);

fn validate_string_list(values: &[String], field: &str) -> Result<(), EngineProtoError> {
    if values.iter().any(String::is_empty) {
        return Err(EngineProtoError::invalid_argument(format!(
            "every entry in '{field}' must be a non-empty string"
        )));
    }
    Ok(())
}

pub(crate) fn validate_item_window(
    request: &ListItemWindowRequest,
) -> Result<(), EngineProtoError> {
    let _ = validate_opt_non_empty(request.container_id.as_deref(), "containerId")?;
    let _ = validate_opt_non_empty(request.document_kind.as_deref(), "documentKind")?;
    let _ = validate_opt_non_empty(
        request.current_organization_id.as_deref(),
        "currentOrganizationId",
    )?;
    validate_string_list(
        &request.accessible_organization_ids,
        "accessibleOrganizationIds",
    )?;
    validate_string_list(&request.visible_system_slots, "visibleSystemSlots")?;
    validate_string_list(&request.visible_foreign_names, "visibleForeignNames")?;
    if ItemWindowSort::try_from(request.sort).is_err() {
        return Err(EngineProtoError::invalid_argument(format!(
            "unsupported item window sort '{}'",
            request.sort
        )));
    }
    Ok(())
}

/// What decides the place of an item in the list.
struct Listed {
    /// Its record, if it is a folder.
    folder: Option<ContainerRecord>,
    id: String,
    name: String,
    kind: String,
    /// When it was created or changed, if the list is sorted by that.
    time: Option<String>,
}

/// Compares two items as `sort` says. Without a time, an item comes last in both directions.
fn compare(a: &Listed, b: &Listed, sort: ItemWindowSort, descending: bool) -> Ordering {
    let turned = |order: Ordering| if descending { order.reverse() } else { order };
    let name = a.name.cmp(&b.name);
    let kind = a.kind.cmp(&b.kind);
    let folders_first = b.folder.is_some().cmp(&a.folder.is_some());
    let order = match sort {
        ItemWindowSort::Type => turned(kind).then(name).then(folders_first),
        ItemWindowSort::Created | ItemWindowSort::Modified => a
            .time
            .is_none()
            .cmp(&b.time.is_none())
            .then_with(|| turned(a.time.cmp(&b.time)))
            .then(name),
        ItemWindowSort::Unspecified | ItemWindowSort::Name => {
            folders_first.then(turned(name)).then(kind)
        }
    };
    order.then_with(|| a.id.cmp(&b.id))
}

fn is_shown(folder: &ContainerRecord, request: &ListItemWindowRequest) -> bool {
    let (Some(name), Some(parent)) = (&folder.display_name, &folder.parent_id) else {
        return false;
    };
    let own = request.current_organization_id.as_deref();
    let organization = &folder.organization_id;
    request.container_id.as_ref() == Some(parent)
        && folder.system_slot.as_ref().is_none_or(|slot| {
            request.visible_system_slots.contains(slot)
                || (own.is_some_and(|own| own != organization)
                    && !organization.is_empty()
                    && request.visible_foreign_names.contains(name))
        })
}

fn list_folders<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    request: &ListItemWindowRequest,
    items: &mut Vec<Listed>,
) -> Result<(), CmdError> {
    let folders = list_all_containers(storage)
        .and_then(|all| without_refused_roots(storage, all))
        .map_err(repo_err)?;
    let shown = folders.into_iter().filter(|it| is_shown(it, request));
    items.extend(shown.map(|it| {
        Listed {
            id: it.id.clone(),
            name: it
                .display_name
                .as_deref()
                .unwrap_or_default()
                .to_lowercase(),
            kind: "folder".to_owned(),
            time: match request.sort() {
                ItemWindowSort::Created => {
                    it.server_created_at.as_ref().or(Some(&it.local_created_at))
                }
                _ => it.server_updated_at.as_ref().or(Some(&it.local_updated_at)),
            }
            .cloned(),
            folder: Some(it),
        }
    }));
    Ok(())
}

fn list_documents<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    request: &ListItemWindowRequest,
    items: &mut Vec<Listed>,
) -> Result<(), CmdError> {
    let (mut which, mut bindings) = all_documents_filter(&ListAllDocumentsCoreInput {
        container_id: request.container_id.as_deref(),
        document_kind: request.document_kind.as_deref(),
        require_hydrated: true,
        ..ListAllDocumentsCoreInput::default()
    });
    if request.container_id.is_none() {
        // Both queries leave out the kind that is bound at `?1`.
        which += " AND p.local_id IN (SELECT d.local_id ";
        which += &orphaned_documents_from_where();
        which += ")";
        let mut organizations = request.accessible_organization_ids.clone();
        if organizations.is_empty() {
            organizations.extend(request.current_organization_id.clone());
        }
        if !organizations.is_empty() {
            bindings.push(SqlValue::Text(json_array(&organizations)));
            let at = bindings.len();
            which = format!(
                "{which} AND (COALESCE(p.organization_id, '') = ''
                       OR p.organization_id IN (SELECT value FROM json_each(?{at})))"
            );
        }
    }
    let time = match request.sort() {
        ItemWindowSort::Created => {
            "COALESCE((SELECT MIN(h.created_at) FROM document_history_updates h
                       WHERE h.app_kind = 'documents' AND h.local_id = d.local_id), p.updated_at)"
        }
        _ => "p.updated_at",
    };
    let sql = format!(
        "SELECT p.local_id, p.title, p.document_kind, {time} AS time
         FROM document_projection p
         LEFT JOIN documents d ON d.app_kind = 'documents' AND d.local_id = p.local_id
         WHERE {which}"
    );
    let found = storage
        .exec(&SqlQuery { sql, bindings })
        .map_err(repo_err)?;
    items.extend(found.rows.iter().map(|row| Listed {
        folder: None,
        id: sql_raw_str(row, "local_id"),
        name: sql_raw_str(row, "title").to_lowercase(),
        kind:
            sql_str(row, "document_kind").map_or_else(|| "note".to_owned(), |it| it.to_lowercase()),
        time: sql_str(row, "time"),
    }));
    Ok(())
}

fn json_array(values: &[String]) -> String {
    serde_json::Value::from(values).to_string()
}

/// What waits of the item that `app_kind` and `local_id` name. `is_about` finds its intents.
fn waiting_state(
    waiting: &WaitingWrites,
    app_kind: &str,
    local_id: &str,
    fallback_refusal: Option<(&str, Option<&str>)>,
    is_about: impl Fn(&LocalIntentRecord) -> bool,
) -> ItemSyncState {
    let mut updates = waiting.queued_updates.iter();
    let update = updates.find(|it| it.app_kind == app_kind && it.local_id == local_id);
    let intent = waiting.local_intents.iter().find(|it| is_about(it));
    let is_document = app_kind == DOCUMENTS_APP_KIND;
    let mut state = ItemSyncState::default();
    let mut file_code = None;
    let files = waiting.pending_attachments.iter();
    for file in files.filter(|it| is_document && it.local_id == local_id) {
        if state.pending_attachment_count == 0 {
            file_code = file.sync_failure_code.as_deref();
        }
        state.pending_attachment_count += 1;
        state.pending_attachment_bytes += file.byte_length;
    }
    let message = update.and_then(|it| it.sync_failure_message.as_deref());
    let (code, last_error) = leading_refusal(&[
        (
            update.and_then(|it| it.sync_failure_code.as_deref()),
            message,
        ),
        (file_code, None),
        (
            intent.and_then(|it| it.failure_code.as_deref()),
            intent.and_then(|it| it.last_error.as_deref()),
        ),
        (
            fallback_refusal.map(|(code, _)| code),
            fallback_refusal.and_then(|(_, msg)| msg),
        ),
    ]);
    let effective_code = code.or_else(|| {
        last_error
            .is_some()
            .then_some(SyncRefusalCode::ServerRejected)
    });
    state.blocked = code.is_some()
        || message.is_some()
        || intent.is_some_and(|it| it.sync_status == LocalIntentSyncStatus::Blocked);
    state.has_pending_intent = intent.is_some();
    state.pending_update_count = update.map_or(0, |it| it.update_count);
    state.refusal_code = code.map(|it| it.as_str().to_owned());
    state.last_error = last_error;
    state.category = effective_code.map(|it| it.category().as_str().to_owned());
    state
}

fn load_missing_blob_document_messages<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    doc_ids_json: &str,
) -> Result<StringMap<Option<String>>, CmdError> {
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT local_id, sync_failure_message
                    FROM "documents"
                    WHERE app_kind = 'documents'
                      AND local_id IN (SELECT value FROM json_each(?1))
                      AND sync_failure_code = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(doc_ids_json.to_owned()),
                SqlValue::Text(SyncRefusalCode::BlobBytesMissing.as_str().to_owned()),
            ],
        })
        .map_err(repo_err)?;
    let mut map = StringMap::new();
    for row in &res.rows {
        let local_id = sql_raw_str(row, "local_id");
        if !local_id.is_empty() {
            let _ = map.insert(local_id, sql_str(row, "sync_failure_message"));
        }
    }
    Ok(map)
}

fn folder_item(folder: ContainerSummary, waiting: &WaitingWrites) -> WindowItem {
    let mut state = waiting_state(
        waiting,
        CONTAINER_METADATA_APP_KIND,
        &folder.id,
        None,
        |it| it.subject_id == folder.id,
    );
    state.blocked |= folder.sync_state() == ContainerSyncState::Blocked;
    state.has_pending_intent |= folder.sync_state() == ContainerSyncState::Pending;
    state.local_only = folder.server_created_at.is_none() || folder.metadata_document_id.is_none();
    WindowItem {
        item: Some(ItemProto::Folder(folder)),
        sync_state: Some(state),
    }
}

fn document_item(
    document: DocumentSummary,
    waiting: &WaitingWrites,
    fallback_refusal: Option<(&str, Option<&str>)>,
) -> WindowItem {
    let remote_id = document.document_id.as_ref();
    let mut state = waiting_state(
        waiting,
        DOCUMENTS_APP_KIND,
        &document.local_id,
        fallback_refusal,
        |it| it.local_id.as_ref() == Some(&document.local_id) || Some(&it.subject_id) == remote_id,
    );
    state.local_only = remote_id.is_none();
    WindowItem {
        item: Some(ItemProto::Document(document)),
        sync_state: Some(state),
    }
}

/// Validates, opens a read transaction, and returns one page of a folder or orphaned documents.
pub(crate) fn list_item_window_proto<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    request: &ListItemWindowRequest,
) -> Result<ListItemWindowResponse, EngineProtoError> {
    validate_item_window(request)?;
    // The folders, the documents and what waits have to fit together.
    let _read = ReadTransaction::begin(host);
    list_item_window(host, &mut state.primary_doc_cache, request)
        .map_err(EngineProtoError::from_cmd_err)
}

/// Lists all items to sort and count them, and reads only those of the page in full.
#[inline(never)]
fn list_item_window<H: EngineHostCallbacks>(
    host: &H,
    cache: &mut ContainerPrimaryDocCache,
    request: &ListItemWindowRequest,
) -> Result<ListItemWindowResponse, CmdError> {
    let storage = &mut HostStoragePort::new(host);
    let mut items = Vec::new();
    if !request.documents_only && request.container_id.is_some() {
        list_folders(storage, request, &mut items)?;
    }
    list_documents(storage, request, &mut items)?;
    sort_stable_by(&mut items, |a, b| {
        compare(a, b, request.sort(), request.descending)
    });

    let total_count = items.len() as u64;
    let offset = usize::try_from(request.offset).unwrap_or(usize::MAX);
    let limit = usize::try_from(request.limit).map_or(MAX_ITEMS, |it| it.min(MAX_ITEMS));
    let page: Vec<Listed> = items.into_iter().skip(offset).take(limit).collect();
    if page.is_empty() {
        return Ok(ListItemWindowResponse {
            items: Vec::new(),
            total_count,
        });
    }

    let doc_ids: Vec<String> = page
        .iter()
        .filter(|it| it.folder.is_none())
        .map(|it| it.id.clone())
        .collect();
    let mut ids: Vec<String> = page.iter().map(|it| it.id.clone()).collect();
    let mut documents = StringMap::new();
    let mut missing_blob_docs = StringMap::new();
    if !doc_ids.is_empty() {
        let doc_ids_json = json_array(&doc_ids);
        let these = "p.local_id IN (SELECT value FROM json_each(?1))";
        for document in list_summaries(storage, these, &doc_ids_json)? {
            ids.extend(document.document_id.clone());
            let _ = documents.insert(document.local_id.clone(), document);
        }
        missing_blob_docs = load_missing_blob_document_messages(storage, &doc_ids_json)?;
    }
    let folders: Vec<_> = page.iter().filter_map(|it| it.folder.clone()).collect();
    let mut folders = build_container_summaries(storage, &folders, cache)?.into_iter();
    let waiting = list_waiting_writes(storage, usize::MAX, Some(&json_array(&ids)))?;
    let items = page.iter().filter_map(|it| {
        if it.folder.is_some() {
            let folder = encode_container_summary(folders.next()?);
            Some(folder_item(folder, &waiting))
        } else {
            let fallback_refusal = missing_blob_docs
                .get(&it.id)
                .map(|msg| (SyncRefusalCode::BlobBytesMissing.as_str(), msg.as_deref()));
            Some(document_item(
                documents.remove(&it.id)?,
                &waiting,
                fallback_refusal,
            ))
        }
    });
    Ok(ListItemWindowResponse {
        items: items.collect(),
        total_count,
    })
}

#[cfg(test)]
#[path = "tests_item_window.rs"]
mod tests;
