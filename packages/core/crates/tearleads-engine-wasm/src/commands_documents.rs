//! Document CRUD, Loro CRDT mutation, 26-projector materialization, FTS5
//! search, and calendar query command handlers for `tearleads-engine-wasm`.

use loro::LoroDoc;
use serde_json::{Map, Value, json};
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments, upsert_attachment_blob_projection,
};
use tearleads_client::repos::calendar::query_calendar_items_overlapping;
use tearleads_client::repos::document_runtime::restore_attachment_slots;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, list_document_container_links,
    list_document_projections_in_container, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::append_history_updates;
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::search::search_documents_hybrid;
use tearleads_engine::crdt::document_shape::{
    RawFieldValue, initialize_document_kind, list_document_attachments, list_document_rows,
    read_document_kind, read_document_text, read_raw_structured_fields,
};
use tearleads_engine::crdt::{
    create_document_with_peer_id, encode_base64, encode_encoded_version_vector,
    encode_version_vector, export_updates_since, merge_version_vectors,
};
use tearleads_engine::materializer::{
    DocumentMaterializationInput, materialize_document_projections,
};
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::derive_record_peer_id as engine_derive_record_peer_id;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use zeroize::Zeroize as _;

use crate::commands::{opt_str, req_str};
use crate::commands_doc_mutations::{
    apply_document_mutations, build_doc_record, build_queued_history_update,
    parse_attachment_projections, verify_attachment_blobs,
};
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

/// Derives the CRDT peer ID using the exact `recordPeerSeed` JSON array layout
/// from `packages/client-sdk/src/data/sync/crdtPeerSeed.ts`:
/// `JSON.stringify([runtimeSeed, userId ?? "", recordId, ...optionalPeerSalt])`.
///
/// The `runtimeSeed` never enters SQLite or `.tbu` backups, keeping distinct
/// devices, tabs, and users on non-colliding CRDT peer IDs while honoring any
/// record-scoped `peer_salt` already persisted in `documents.peer_salt`.
pub(crate) fn derive_record_peer_id(
    runtime_seed: &str,
    user_id: Option<&str>,
    local_id: &str,
    peer_salt: Option<&str>,
) -> Result<u64, (&'static str, String)> {
    engine_derive_record_peer_id(runtime_seed, user_id, local_id, peer_salt)
        .map_err(|e| ("crdt_error", e.to_string()))
}

fn load_or_init_document<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    local_id: &str,
    document_kind: &str,
    peer_id: u64,
    existing: Option<&DocumentRecord>,
) -> Result<(LoroDoc, Option<String>), (&'static str, String)> {
    if let Some(prev) = existing {
        let rec = reconstruct_document_from_storage(storage, "documents", local_id, peer_id)
            .map_err(|e| ("crdt_error", e.to_string()))?;
        let pending_base = prev
            .pending_base_version
            .as_deref()
            .filter(|s| !s.is_empty());
        let committed = prev.committed_version.as_deref().filter(|s| !s.is_empty());
        let before = match (pending_base, committed) {
            (Some(pb), Some(cv)) => {
                merge_version_vectors(&[pb, cv]).map_err(|e| ("crdt_error", e.to_string()))?
            }
            (Some(pb), None) => pb.to_owned(),
            (None, _) => encode_encoded_version_vector(&rec.doc.oplog_vv()),
        };
        Ok((rec.doc, Some(before)))
    } else {
        let fresh =
            create_document_with_peer_id(peer_id).map_err(|e| ("crdt_error", e.to_string()))?;
        initialize_document_kind(&fresh, document_kind)
            .map_err(|e| ("crdt_error", e.to_string()))?;
        Ok((fresh, None))
    }
}

pub(crate) fn cmd_save_document<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let runtime_seed = req_str(params, "runtimePeerSeed")?;
    let user_id = opt_str(params, "userId")?.or_else(|| {
        state
            .sync
            .as_ref()
            .map(|r| r.engine.config().user_id.as_str())
    });
    let document_kind = opt_str(params, "documentKind")?.unwrap_or("note");
    let container_id = opt_str(params, "containerId")?;
    let organization_id = opt_str(params, "organizationId")?;
    let icon = opt_str(params, "icon")?;
    let now_iso = format_epoch_ms_iso(host.now_ms());

    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);

    let existing = get_document(&mut storage, "documents", local_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    if let Some(ref prev) = existing
        && matches!(
            prev.sync_failure,
            DocumentSyncFailure::RemotelyPurged { .. }
        )
    {
        return Err((
            "document_remotely_purged",
            format!("cannot modify terminally purged document '{local_id}'"),
        ));
    }

    let peer_salt = existing.as_ref().and_then(|rec| rec.peer_salt.as_deref());
    let peer_id = derive_record_peer_id(runtime_seed, user_id, local_id, peer_salt)?;
    let (doc, start_vv_b64) = load_or_init_document(
        &mut storage,
        local_id,
        document_kind,
        peer_id,
        existing.as_ref(),
    )?;

    apply_document_mutations(&doc, params, &now_iso)?;
    let mut update_bytes = export_updates_since(&doc, start_vv_b64.as_deref())
        .map_err(|e| ("crdt_error", e.to_string()))?;
    let update_b64 = encode_base64(&update_bytes);
    update_bytes.zeroize();
    let end_vv_b64 = encode_version_vector(&doc);
    let update_id = random_uuid_v4(&mut rng).map_err(|e| ("rng_error", e.to_string()))?;

    let existing_links = list_document_container_links(&mut storage, local_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let effective_primary = container_id.or_else(|| existing_links.first().map(String::as_str));

    let doc_record = build_doc_record(local_id, params, existing.as_ref(), &end_vv_b64, &now_iso)?;
    let attachments_meta = parse_attachment_projections(local_id, params, &now_iso)?;
    verify_attachment_blobs(host, state, params, &attachments_meta)?;
    let history_update = build_queued_history_update(
        local_id,
        &update_id,
        update_b64,
        start_vv_b64,
        end_vv_b64,
        now_iso.clone(),
    );

    let summary = persist_saved_document(
        &mut storage,
        &PersistSavedDocumentInput {
            doc: &doc,
            doc_record: &doc_record,
            history_update: &history_update,
            attachments_meta: &attachments_meta,
            effective_primary,
            container_id,
            existing_links: &existing_links,
            organization_id,
            icon,
            now_iso: &now_iso,
        },
    )?;

    let doc_id = doc_record.document_id.as_deref();
    let live_slot_ids: Vec<String> = list_document_attachments(&doc)
        .into_iter()
        .map(|a| a.slot_id)
        .collect();
    auto_enqueue_document_sync(
        state,
        &mut storage,
        local_id,
        doc_id,
        &live_slot_ids,
        !attachments_meta.is_empty(),
    );

    Ok(json!({
        "localId": local_id,
        "documentKind": summary.document_kind,
        "title": summary.title,
        "snapshotEndVersion": summary.snapshot_end_version,
        "queuedUpdateId": update_id,
        "searchIndexed": summary.search_indexed,
        "calendarItemCount": summary.calendar_item_count,
        "calendarChanged": summary.slice_changes.calendar,
        "contactProjected": summary.contact_projected,
        "contactChanged": summary.slice_changes.contact,
    }))
}

struct PersistSavedDocumentInput<'a> {
    doc: &'a loro::LoroDoc,
    doc_record: &'a tearleads_client::repos::documents::DocumentRecord,
    history_update: &'a tearleads_client::repos::history::DocumentHistoryUpdate,
    attachments_meta: &'a [tearleads_client::repos::attachments::AttachmentBlobProjectionRecord],
    effective_primary: Option<&'a str>,
    container_id: Option<&'a str>,
    existing_links: &'a [String],
    organization_id: Option<&'a str>,
    icon: Option<&'a str>,
    now_iso: &'a str,
}

fn persist_saved_document<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    input: &PersistSavedDocumentInput<'_>,
) -> Result<tearleads_engine::materializer::DocumentMaterializationSummary, (&'static str, String)>
{
    let local_id = input.doc_record.local_id.as_str();
    run_in_savepoint(storage, "engine_wasm_save_doc", |tx| {
        let _ = upsert_document(tx, input.doc_record)?;
        append_history_updates(tx, std::slice::from_ref(input.history_update))?;
        let mat = materialize_document_projections(
            tx,
            input.doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: input.doc_record.document_id.as_deref(),
                container_id: input.effective_primary,
                organization_id: input.organization_id,
                icon: input.icon,
                updated_at: input.now_iso,
            },
        )
        .map_err(|e| tearleads_client::repos::RepoError::InvalidInput(e.to_string()))?;
        if let Some(cid) = input.container_id {
            let mut links = input.existing_links.to_vec();
            if !links.iter().any(|existing_cid| existing_cid == cid) {
                links.push(cid.to_owned());
            }
            let link_refs: Vec<&str> = links.iter().map(String::as_str).collect();
            replace_document_container_links(tx, local_id, &link_refs, input.now_iso)?;
        }
        for att in input.attachments_meta {
            upsert_attachment_blob_projection(tx, att)?;
        }
        Ok(mat)
    })
    .map_err(|e| ("repo_error", e.to_string()))
}

/// Derives from durable SQLite + current Loro attachment slots whether
/// `AttachmentSync` has work to do (pending local uploads, recorded server
/// slots removed from Loro, or live Loro slots missing local blob projections).
pub(crate) fn has_durable_attachment_work<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    live_slot_ids: &[String],
) -> bool {
    if list_pending_attachments(storage, local_id).is_ok_and(|rows| !rows.is_empty()) {
        return true;
    }
    if restore_attachment_slots(storage, app_kind, local_id, document_id).is_ok_and(|recorded| {
        recorded
            .iter()
            .any(|s| !live_slot_ids.iter().any(|l| l == s))
    }) {
        return true;
    }
    if !live_slot_ids.is_empty()
        && list_attachment_blob_projections(storage, local_id).is_ok_and(|held| {
            live_slot_ids
                .iter()
                .any(|slot| !held.iter().any(|p| p.slot_id == *slot))
        })
    {
        return true;
    }
    false
}

/// Best-effort post-commit sync enqueue. Never fails an already-committed
/// SQLite write; inspects durable attachment state so removals and staged
/// uploads survive `closeDocumentSession` and worker restarts.
pub(crate) fn auto_enqueue_document_sync<H: EngineHostCallbacks>(
    state: &mut WasmEngineState,
    storage: &mut HostStoragePort<'_, H>,
    local_id: &str,
    document_id: Option<&str>,
    live_slot_ids: &[String],
    attachment_touched: bool,
) {
    let Some(ref mut sync) = state.sync else {
        return;
    };
    if sync.engine.lifecycle() != SyncEngineLifecycle::Active {
        return;
    }
    let Some(doc_id) = document_id else {
        return;
    };
    let app_kind = sync.engine.config().app_kind.clone();
    sync.request_document_sync(local_id.to_owned(), doc_id.to_owned());
    if attachment_touched
        || has_durable_attachment_work(storage, &app_kind, local_id, doc_id, live_slot_ids)
    {
        sync.request_attachment_sync(local_id.to_owned(), doc_id.to_owned());
    }
}

pub(crate) fn cmd_read_document<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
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
            format!("cannot read terminally purged document '{local_id}'"),
        ));
    }
    let rec = reconstruct_document_from_storage(&mut storage, "documents", local_id, 1)
        .map_err(|e| ("crdt_error", e.to_string()))?;
    let doc = &rec.doc;
    let mut fields = Map::new();
    for (k, v) in read_raw_structured_fields(doc) {
        let jv = match v {
            RawFieldValue::Null | RawFieldValue::Other => Value::Null,
            RawFieldValue::String(s) | RawFieldValue::NonString(s) => Value::String(s),
            RawFieldValue::Bool(b) => Value::Bool(b),
            RawFieldValue::Integer(n) => Value::from(n),
            RawFieldValue::Float(f) => Value::from(f),
        };
        fields.insert(k, jv);
    }
    let rows: Vec<Value> = list_document_rows(doc)
        .into_iter()
        .map(|r| json!({ "id": r.id, "fields": r.fields }))
        .collect();
    let attachments: Vec<Value> = list_document_attachments(doc)
        .into_iter()
        .map(|a| {
            json!({
                "slotId": a.slot_id,
                "name": a.name,
                "mimeType": a.mime_type,
                "byteLength": a.byte_length,
                "contentSha256": a.content_sha256,
            })
        })
        .collect();
    Ok(json!({
        "localId": local_id,
        "documentKind": read_document_kind(doc),
        "text": read_document_text(doc),
        "fields": Value::Object(fields),
        "rows": rows,
        "attachments": attachments,
        "versionVector": encode_version_vector(doc),
    }))
}

pub(crate) fn encode_document_summary(
    d: &tearleads_client::repos::documents::DocumentProjectionRecord,
) -> Value {
    json!({
        "localId": d.local_id,
        "documentId": d.document_id,
        "documentKind": d.document_kind,
        "title": d.title,
        "updatedAt": d.updated_at,
    })
}

pub(crate) fn cmd_list_documents<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    let mut storage = HostStoragePort::new(host);
    let docs = list_document_projections_in_container(&mut storage, container_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let items: Vec<Value> = docs.iter().map(encode_document_summary).collect();
    Ok(json!({ "documents": items }))
}

pub(crate) fn cmd_search_documents<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let query = params.get("query").and_then(Value::as_str).unwrap_or("");
    let limit = usize::try_from(params.get("limit").and_then(Value::as_u64).unwrap_or(50))
        .unwrap_or(50)
        .min(500);
    let mut storage = HostStoragePort::new(host);
    let ids = search_documents_hybrid(&mut storage, query, limit)
        .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(json!({ "localIds": ids }))
}

pub(crate) fn cmd_query_calendar<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let start_date = req_str(params, "startDate")?;
    let end_date = req_str(params, "endDate")?;
    let mut storage = HostStoragePort::new(host);
    let items = query_calendar_items_overlapping(&mut storage, start_date, end_date)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let out: Vec<Value> = items
        .into_iter()
        .map(|item| {
            json!({
                "localId": item.local_id,
                "itemKey": item.item_key,
                "category": item.category,
                "title": item.title,
                "allDay": item.all_day,
                "startDate": item.start_date,
                "startTime": item.start_time,
                "endDate": item.end_date,
                "endTime": item.end_time,
                "location": item.location,
            })
        })
        .collect();
    Ok(json!({ "items": out }))
}
