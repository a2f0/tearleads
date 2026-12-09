//! Document CRUD, Loro CRDT mutation, 26-projector materialization, FTS5
//! search, and calendar query command handlers for `tearleads-engine-wasm`.

use std::collections::BTreeMap;

use loro::LoroDoc;
use serde_json::{Map, Value, json};
use tearleads_client::ports::RngPort;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::calendar::query_calendar_items_overlapping;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, list_document_container_links,
    list_document_projections_in_container, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::search::search_documents_hybrid;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::crdt::document_shape::{
    DocumentAttachment, DocumentRowAttribution, RawFieldValue, add_document_attachments,
    initialize_document_kind, list_document_attachments, list_document_rows, read_document_kind,
    read_document_text, read_raw_structured_fields, set_document_text, upsert_document_row,
    write_structured_fields,
};
use tearleads_engine::crdt::{
    create_document_with_peer_id, derive_peer_id, encode_base64, encode_encoded_version_vector,
    encode_version_vector, export_updates_since,
};
use tearleads_engine::materializer::{
    DocumentMaterializationInput, materialize_document_projections,
};
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use zeroize::Zeroize as _;

use crate::commands::{opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};

fn derive_or_init_peer_id<H: EngineHostCallbacks>(
    rng: &mut HostRng<'_, H>,
    local_id: &str,
    existing: Option<&DocumentRecord>,
) -> Result<(u64, String), (&'static str, String)> {
    if let Some(salt_b64) = existing.and_then(|rec| rec.peer_salt.as_deref())
        && !salt_b64.is_empty()
    {
        let mut seed_input =
            decode_canonical_base64(salt_b64).unwrap_or_else(|| salt_b64.as_bytes().to_vec());
        seed_input.extend_from_slice(local_id.as_bytes());
        let mut digest = sha256_bytes(&seed_input);
        seed_input.zeroize();
        let peer_id = derive_peer_id(&digest);
        digest.zeroize();
        return Ok((peer_id, salt_b64.to_owned()));
    }

    let mut raw_salt = [0_u8; 32];
    let fill_res = rng.fill_bytes(&mut raw_salt);
    let salt_b64 = encode_canonical_base64(&raw_salt);
    let mut seed_input = Vec::with_capacity(raw_salt.len() + local_id.len());
    seed_input.extend_from_slice(&raw_salt);
    seed_input.extend_from_slice(local_id.as_bytes());
    raw_salt.zeroize();
    let mut digest = sha256_bytes(&seed_input);
    seed_input.zeroize();
    let peer_id = derive_peer_id(&digest);
    digest.zeroize();
    fill_res.map_err(|e| ("rng_error", e.to_string()))?;
    Ok((peer_id, salt_b64))
}

fn load_or_init_document<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    rng: &mut HostRng<'_, H>,
    local_id: &str,
    document_kind: &str,
    existing: Option<&DocumentRecord>,
) -> Result<(LoroDoc, Option<String>, String), (&'static str, String)> {
    let (peer_id, peer_salt) = derive_or_init_peer_id(rng, local_id, existing)?;

    if existing.is_some() {
        let rec = reconstruct_document_from_storage(storage, "documents", local_id, peer_id)
            .map_err(|e| ("crdt_error", e.to_string()))?;
        let before = encode_encoded_version_vector(&rec.doc.oplog_vv());
        Ok((rec.doc, Some(before), peer_salt))
    } else {
        let fresh =
            create_document_with_peer_id(peer_id).map_err(|e| ("crdt_error", e.to_string()))?;
        initialize_document_kind(&fresh, document_kind)
            .map_err(|e| ("crdt_error", e.to_string()))?;
        Ok((fresh, None, peer_salt))
    }
}

fn build_queued_history_update(
    local_id: &str,
    update_id: &str,
    update_b64: String,
    start_vv_b64: Option<String>,
    end_vv_b64: String,
    now_iso: String,
) -> DocumentHistoryUpdate {
    DocumentHistoryUpdate {
        id: format!("local:{update_id}"),
        app_kind: "documents".to_owned(),
        local_id: local_id.to_owned(),
        update_data: update_b64,
        created_at: now_iso,
        state: HistoryUpdateState::QueuedLocal {
            update_id: update_id.to_owned(),
            partial: Some(PartialVersionRange {
                start_version_vector: start_vv_b64.unwrap_or_default(),
                end_version_vector: end_vv_b64,
            }),
            rekey_count: 0,
        },
    }
}

pub(crate) fn cmd_save_document<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let document_kind = opt_str(params, "documentKind").unwrap_or("note");
    let container_id = opt_str(params, "containerId");
    let organization_id = opt_str(params, "organizationId");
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

    let (doc, start_vv_b64, peer_salt) = load_or_init_document(
        &mut storage,
        &mut rng,
        local_id,
        document_kind,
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

    let doc_record = build_doc_record(
        local_id,
        params,
        existing.as_ref(),
        &peer_salt,
        &end_vv_b64,
        &now_iso,
    );
    let attachments_meta = parse_attachment_projections(local_id, params, &now_iso)?;

    let history_update = build_queued_history_update(
        local_id,
        &update_id,
        update_b64,
        start_vv_b64,
        end_vv_b64,
        now_iso.clone(),
    );

    let summary = run_in_savepoint(&mut storage, "engine_wasm_save_doc", |tx| {
        let _ = upsert_document(tx, &doc_record)?;
        append_history_updates(tx, std::slice::from_ref(&history_update))?;
        let mat = materialize_document_projections(
            tx,
            &doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: doc_record.document_id.as_deref(),
                container_id: effective_primary,
                organization_id,
                icon: opt_str(params, "icon"),
                updated_at: &now_iso,
            },
        )
        .map_err(|e| tearleads_client::repos::RepoError::InvalidInput(e.to_string()))?;
        if let Some(cid) = container_id {
            let mut links = existing_links.clone();
            if !links.iter().any(|existing_cid| existing_cid == cid) {
                links.push(cid.to_owned());
            }
            let link_refs: Vec<&str> = links.iter().map(String::as_str).collect();
            replace_document_container_links(tx, local_id, &link_refs, &now_iso)?;
        }
        for att in &attachments_meta {
            upsert_attachment_blob_projection(tx, att)?;
        }
        Ok(mat)
    })
    .map_err(|e| ("repo_error", e.to_string()))?;

    Ok(json!({
        "localId": local_id,
        "documentKind": summary.document_kind,
        "title": summary.title,
        "snapshotEndVersion": summary.snapshot_end_version,
        "queuedUpdateId": update_id,
        "searchIndexed": summary.search_indexed,
        "calendarItemCount": summary.calendar_item_count,
        "contactProjected": summary.contact_projected,
    }))
}

fn build_doc_record(
    local_id: &str,
    params: &Value,
    existing: Option<&DocumentRecord>,
    peer_salt: &str,
    end_vv: &str,
    now_iso: &str,
) -> DocumentRecord {
    if let Some(prev) = existing {
        let mut next = prev.clone();
        if next.document_id.is_none() {
            next.document_id = opt_str(params, "documentId").map(str::to_owned);
        }
        if next.peer_salt.is_none() {
            next.peer_salt = Some(peer_salt.to_owned());
        }
        end_vv.clone_into(&mut next.snapshot_end_version);
        now_iso.clone_into(&mut next.updated_at);
        return next;
    }
    DocumentRecord {
        app_kind: "documents".to_owned(),
        local_id: local_id.to_owned(),
        document_id: opt_str(params, "documentId").map(str::to_owned),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: opt_str(params, "effectiveAccessLevel")
            .unwrap_or("admin")
            .to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: Some(peer_salt.to_owned()),
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: end_vv.to_owned(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: now_iso.to_owned(),
    }
}

fn parse_byte_length(att: &Value) -> Result<u64, (&'static str, String)> {
    match att.get("byteLength") {
        None => Ok(0),
        Some(v) => v.as_u64().ok_or_else(|| {
            (
                "invalid_params",
                "attachment 'byteLength' must be a non-negative integer".to_owned(),
            )
        }),
    }
}

fn apply_document_mutations(
    doc: &LoroDoc,
    params: &Value,
    now_iso: &str,
) -> Result<(), (&'static str, String)> {
    if let Some(text) = params.get("text").and_then(Value::as_str) {
        set_document_text(doc, text).map_err(|e| ("crdt_error", e.to_string()))?;
    }
    if let Some(fields_obj) = params.get("fields").and_then(Value::as_object) {
        let mut fields = BTreeMap::new();
        for (k, v) in fields_obj {
            let opt = match v {
                Value::Null => None,
                Value::String(s) => Some(s.clone()),
                other => Some(other.to_string()),
            };
            fields.insert(k.clone(), opt);
        }
        write_structured_fields(doc, &fields).map_err(|e| ("crdt_error", e.to_string()))?;
    }
    if let Some(rows_arr) = params.get("rows").and_then(Value::as_array) {
        let attr = DocumentRowAttribution {
            user_id: opt_str(params, "userId").unwrap_or("local").to_owned(),
            at: now_iso.to_owned(),
        };
        for row in rows_arr {
            let row_id = req_str(row, "id")?;
            let Some(cells_obj) = row.get("fields").and_then(Value::as_object) else {
                return Err(("invalid_params", "row missing 'fields' object".to_owned()));
            };
            let mut cells = BTreeMap::new();
            for (k, v) in cells_obj {
                let Some(s) = v.as_str() else {
                    return Err((
                        "invalid_params",
                        format!("row '{row_id}' field '{k}' must be a string"),
                    ));
                };
                cells.insert(k.clone(), s.to_owned());
            }
            upsert_document_row(doc, row_id, &cells, &attr)
                .map_err(|e| ("crdt_error", e.to_string()))?;
        }
    }
    if let Some(att_arr) = params.get("attachments").and_then(Value::as_array) {
        let mut atts = Vec::with_capacity(att_arr.len());
        for a in att_arr {
            atts.push(DocumentAttachment {
                slot_id: req_str(a, "slotId")?.to_owned(),
                name: req_str(a, "name")?.to_owned(),
                mime_type: opt_str(a, "mimeType").map(str::to_owned),
                byte_length: parse_byte_length(a)?,
                content_sha256: req_str(a, "contentSha256")?.to_owned(),
            });
        }
        add_document_attachments(doc, &atts).map_err(|e| ("crdt_error", e.to_string()))?;
    }
    Ok(())
}

fn parse_attachment_projections(
    local_id: &str,
    params: &Value,
    now_iso: &str,
) -> Result<Vec<AttachmentBlobProjectionRecord>, (&'static str, String)> {
    let Some(arr) = params.get("attachments").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for a in arr {
        if let Some(storage_key) = opt_str(a, "storageKey") {
            let byte_length = i64::try_from(parse_byte_length(a)?).unwrap_or(i64::MAX);
            out.push(AttachmentBlobProjectionRecord {
                local_id: local_id.to_owned(),
                slot_id: req_str(a, "slotId")?.to_owned(),
                blob_id: opt_str(a, "blobId").map(str::to_owned),
                storage_key: storage_key.to_owned(),
                mime_type: opt_str(a, "mimeType").map(str::to_owned),
                byte_length,
                content_sha256: req_str(a, "contentSha256")?.to_owned(),
                updated_at: now_iso.to_owned(),
                detached_at: None,
            });
        }
    }
    Ok(out)
}

pub(crate) fn cmd_read_document<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let mut storage = HostStoragePort::new(host);
    let existing = get_document(&mut storage, "documents", local_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    if existing.is_none() {
        return Err(("not_found", format!("document '{local_id}' not found")));
    }
    let rec = reconstruct_document_from_storage(&mut storage, "documents", local_id, 1)
        .map_err(|e| ("crdt_error", e.to_string()))?;
    let doc = &rec.doc;
    let mut fields = Map::new();
    for (k, v) in read_raw_structured_fields(doc) {
        let jv = match v {
            RawFieldValue::Null | RawFieldValue::Other => Value::Null,
            RawFieldValue::String(s) => Value::String(s),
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

pub(crate) fn cmd_list_documents<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    let mut storage = HostStoragePort::new(host);
    let docs = list_document_projections_in_container(&mut storage, container_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let items: Vec<Value> = docs
        .into_iter()
        .map(|d| {
            json!({
                "localId": d.local_id,
                "documentId": d.document_id,
                "documentKind": d.document_kind,
                "title": d.title,
                "updatedAt": d.updated_at,
            })
        })
        .collect();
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
