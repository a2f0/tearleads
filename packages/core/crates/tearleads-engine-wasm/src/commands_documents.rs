//! Document CRUD, Loro CRDT mutation, 26-projector materialization, FTS5
//! search, and calendar query command handlers for `tearleads-engine-wasm`.

use tearleads_core::canonical::StringMap;

use loro::LoroDoc;
#[cfg(test)]
use serde_json::{Map, Value, json};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_pending_attachments,
};
use tearleads_client::repos::document_runtime::restore_attachment_slots;
#[cfg(test)]
use tearleads_client::repos::documents::list_document_projections_in_container;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, list_document_container_links,
};
use tearleads_engine::crdt::document_shape::{
    DocumentAttachment, DocumentRow, RawFieldValue, initialize_document_kind,
    list_document_attachments, list_document_rows, read_document_kind, read_document_text,
    read_raw_structured_fields,
};
use tearleads_engine::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
};
use tearleads_engine::editing::{DOCUMENTS_APP_KIND, resolve_export_base_version};
use tearleads_engine::materializer::DocumentMaterializationSummary;
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_engine::sync::{self, derive_record_peer_id as engine_derive_record_peer_id};
use zeroize::Zeroize as _;

#[cfg(test)]
use crate::commands::{opt_str, req_str};
#[cfg(test)]
use crate::commands_doc_mutations::parse_json_save_mutations;
use crate::commands_doc_mutations::{
    PersistSavedDocumentInput, SaveDocumentMutations, apply_document_mutations_core,
    build_doc_record_core, build_queued_history_update, persist_saved_document,
    verify_attachment_blobs_raw,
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
        .map_err(crate::cmd_errors::crdt_err)
}

/// The writer number for an edit that may create the record's row.
pub(crate) fn resolve_record_writer<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    rng: &mut HostRng<'_, H>,
    app_kind: &str,
    local_id: &str,
    runtime_seed: &str,
    user_id: Option<&str>,
) -> Result<sync::RecordWriter, (&'static str, String)> {
    sync::resolve_record_writer(storage, rng, app_kind, local_id, runtime_seed, user_id)
        .map_err(crate::cmd_errors::sync_err)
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
            .map_err(crate::cmd_errors::crdt_err)?;
        let before =
            resolve_export_base_version(prev, &rec.doc).map_err(crate::cmd_errors::crdt_err)?;
        Ok((rec.doc, Some(before)))
    } else {
        let fresh = create_document_with_peer_id(peer_id).map_err(crate::cmd_errors::crdt_err)?;
        initialize_document_kind(&fresh, document_kind).map_err(crate::cmd_errors::crdt_err)?;
        Ok((fresh, None))
    }
}

fn load_existing_editable_document<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    local_id: &str,
) -> Result<Option<DocumentRecord>, (&'static str, String)> {
    let existing =
        get_document(storage, "documents", local_id).map_err(crate::cmd_errors::repo_err)?;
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
    Ok(existing)
}

type ContainerLinksAndOrg = (Vec<String>, Option<String>);

fn resolve_container_links_and_org<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    local_id: &str,
    container_id: Option<&str>,
    fallback_org_id: Option<&str>,
) -> Result<ContainerLinksAndOrg, (&'static str, String)> {
    let existing_links =
        list_document_container_links(storage, local_id).map_err(crate::cmd_errors::repo_err)?;
    let effective_primary = container_id.or_else(|| existing_links.first().map(String::as_str));
    let container_org_id = effective_primary
        .and_then(|cid| {
            tearleads_client::repos::containers::get_container(storage, cid)
                .ok()
                .flatten()
        })
        .map(|c| c.organization_id)
        .filter(|org| !org.is_empty());
    let effective_org_id = container_org_id.or_else(|| fallback_org_id.map(str::to_owned));
    Ok((existing_links, effective_org_id))
}

#[cfg(test)]
fn encode_save_document_response(
    local_id: &str,
    update_id: &str,
    summary: &DocumentMaterializationSummary,
) -> Value {
    json!({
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
    })
}

pub(crate) struct SaveDocumentCoreInput<'a> {
    pub(crate) local_id: &'a str,
    pub(crate) runtime_seed: &'a str,
    pub(crate) user_id: Option<&'a str>,
    pub(crate) document_id: Option<&'a str>,
    pub(crate) container_id: Option<&'a str>,
    pub(crate) organization_id: Option<&'a str>,
    pub(crate) document_kind: &'a str,
    pub(crate) icon: Option<&'a str>,
    pub(crate) effective_access_level: Option<&'a str>,
    pub(crate) text: Option<&'a str>,
    pub(crate) fields: Option<&'a tearleads_core::canonical::StringMap<Option<String>>>,
    pub(crate) rows: &'a [(String, StringMap<String>)],
    pub(crate) attachments: &'a [DocumentAttachment],
    pub(crate) attachments_meta: &'a [AttachmentBlobProjectionRecord],
    pub(crate) encryption: Option<(&'a [u8], &'a str)>,
}

fn ensure_no_unsaved_session_edits(
    state: &WasmEngineState,
    local_id: &str,
) -> Result<(), (&'static str, String)> {
    if state
        .editing_sessions
        .get(local_id)
        .is_some_and(tearleads_engine::editing::DocumentSession::unsaved_local_edits)
    {
        return Err((
            "unsaved_session_edits",
            format!(
                "document session '{local_id}' has unflushed stageOnly edits; flush or close it before calling saveDocument"
            ),
        ));
    }
    Ok(())
}

pub(crate) fn save_document_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    input: &SaveDocumentCoreInput<'_>,
) -> Result<(String, DocumentMaterializationSummary), (&'static str, String)> {
    ensure_no_unsaved_session_edits(state, input.local_id)?;
    let user_id = input.user_id.or_else(|| {
        state
            .sync
            .as_ref()
            .map(|r| r.engine.config().user_id.as_str())
    });
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let mut rng = HostRng::new(host);
    let existing = load_existing_editable_document(&mut storage, input.local_id)?;
    let writer = resolve_record_writer(
        &mut storage,
        &mut rng,
        DOCUMENTS_APP_KIND,
        input.local_id,
        input.runtime_seed,
        user_id,
    )?;
    let (doc, start_vv_b64) = load_or_init_document(
        &mut storage,
        input.local_id,
        input.document_kind,
        writer.peer_id,
        existing.as_ref(),
    )?;
    apply_document_mutations_core(
        &doc,
        &SaveDocumentMutations {
            text: input.text,
            fields: input.fields,
            rows: input.rows,
            attachments: input.attachments,
            user_id: input.user_id.unwrap_or("local"),
        },
        &now_iso,
    )?;
    let mut update_bytes =
        export_updates_since(&doc, start_vv_b64.as_deref()).map_err(crate::cmd_errors::crdt_err)?;
    let update_b64 = encode_base64(&update_bytes);
    update_bytes.zeroize();
    let end_vv_b64 = encode_version_vector(&doc);
    let update_id = random_uuid_v4(&mut rng).map_err(crate::cmd_errors::rng_err)?;
    let (existing_links, effective_org_id) = resolve_container_links_and_org(
        &mut storage,
        input.local_id,
        input.container_id,
        input.organization_id,
    )?;
    let effective_primary = input
        .container_id
        .or_else(|| existing_links.first().map(String::as_str));
    let doc_record = build_doc_record_core(
        input.local_id,
        input.document_id.map(str::to_owned),
        input.effective_access_level,
        existing.as_ref(),
        writer.new_row_salt,
        &end_vv_b64,
        &now_iso,
    );
    verify_attachment_blobs_raw(host, state, input.encryption, input.attachments_meta)?;
    let history_update = build_queued_history_update(
        input.local_id,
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
            attachments_meta: input.attachments_meta,
            effective_primary,
            container_id: input.container_id,
            existing_links: &existing_links,
            organization_id: effective_org_id.as_deref(),
            icon: input.icon,
            now_iso: &now_iso,
        },
    )?;
    let live_slot_ids: Vec<String> = list_document_attachments(&doc)
        .into_iter()
        .map(|a| a.slot_id)
        .collect();
    auto_enqueue_document_sync(
        state,
        &mut storage,
        input.local_id,
        doc_record.document_id.as_deref(),
        &live_slot_ids,
        !input.attachments_meta.is_empty(),
    );
    Ok((update_id, summary))
}

#[cfg(test)]
pub(crate) fn cmd_save_document<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    ensure_no_unsaved_session_edits(state, local_id)?;
    let runtime_seed = req_str(params, "runtimePeerSeed")?;
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let parsed = parse_json_save_mutations(local_id, params, &now_iso)?;
    let enc = if !parsed.attachments_meta.is_empty() && state.blob_encryption.is_none() {
        let resolved = state.resolve_blob_encryption(params)?;
        Some((
            zeroize::Zeroizing::new(*resolved.key_bytes()),
            resolved.namespace().to_owned(),
        ))
    } else {
        None
    };
    let enc_ref = enc.as_ref().map(|(k, ns)| (k.as_slice(), ns.as_str()));
    let (update_id, summary) = save_document_core(
        host,
        state,
        &SaveDocumentCoreInput {
            local_id,
            runtime_seed,
            user_id: opt_str(params, "userId")?,
            document_id: opt_str(params, "documentId")?,
            container_id: opt_str(params, "containerId")?,
            organization_id: opt_str(params, "organizationId")?,
            document_kind: opt_str(params, "documentKind")?.unwrap_or("note"),
            icon: opt_str(params, "icon")?,
            effective_access_level: opt_str(params, "effectiveAccessLevel")?,
            text: parsed.text.as_deref(),
            fields: parsed.fields.as_ref(),
            rows: &parsed.rows,
            attachments: &parsed.attachments,
            attachments_meta: &parsed.attachments_meta,
            encryption: enc_ref,
        },
    )?;
    Ok(encode_save_document_response(
        local_id, &update_id, &summary,
    ))
}

/// Derives from durable SQLite + current Loro attachment slots whether
/// `AttachmentSync` has outbound work to do (pending local uploads or recorded
/// server slots removed from Loro). Deliberately skipped/unhydrated remote
/// slots are excluded so later text saves do not re-trigger no-op syncs.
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
    restore_attachment_slots(storage, app_kind, local_id, document_id).is_ok_and(|recorded| {
        recorded
            .iter()
            .any(|s| !live_slot_ids.iter().any(|l| l == s))
    })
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
        sync.request_local_intents_replay();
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

pub(crate) struct ReadDocumentCoreOutput {
    pub(crate) document_kind: String,
    pub(crate) text: String,
    pub(crate) fields: Vec<(String, RawFieldValue)>,
    pub(crate) rows: Vec<DocumentRow>,
    pub(crate) attachments: Vec<DocumentAttachment>,
    pub(crate) version_vector: String,
}

pub(crate) fn read_document_core<H: EngineHostCallbacks>(
    host: &H,
    local_id: &str,
) -> Result<ReadDocumentCoreOutput, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let Some(existing) =
        get_document(&mut storage, "documents", local_id).map_err(crate::cmd_errors::repo_err)?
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
        .map_err(crate::cmd_errors::crdt_err)?;
    let doc = &rec.doc;
    Ok(ReadDocumentCoreOutput {
        document_kind: read_document_kind(doc),
        text: read_document_text(doc),
        fields: read_raw_structured_fields(doc).into_sorted_vec(),
        rows: list_document_rows(doc),
        attachments: list_document_attachments(doc),
        version_vector: encode_version_vector(doc),
    })
}

#[cfg(test)]
pub(crate) fn cmd_read_document<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let out = read_document_core(host, local_id)?;
    let mut fields = Map::new();
    for (k, v) in out.fields {
        let jv = match v {
            RawFieldValue::Null | RawFieldValue::Other => Value::Null,
            RawFieldValue::String(s) | RawFieldValue::NonString(s) => Value::String(s),
            RawFieldValue::Bool(b) => Value::Bool(b),
            RawFieldValue::Integer(n) => Value::from(n),
            RawFieldValue::Float(f) => Value::from(f),
        };
        fields.insert(k, jv);
    }
    let rows: Vec<Value> = out
        .rows
        .into_iter()
        .map(|r| json!({ "id": r.id, "fields": Value::Object(r.fields.into_iter().map(|(k, v)| (k, Value::String(v))).collect()) }))
        .collect();
    let attachments: Vec<Value> = out
        .attachments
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
        "documentKind": out.document_kind,
        "text": out.text,
        "fields": Value::Object(fields),
        "rows": rows,
        "attachments": attachments,
        "versionVector": out.version_vector,
    }))
}

#[cfg(test)]
pub(crate) fn cmd_list_documents<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = req_str(params, "containerId")?;
    let mut storage = HostStoragePort::new(host);
    let docs = list_document_projections_in_container(&mut storage, container_id)
        .map_err(crate::cmd_errors::repo_err)?;
    let items = crate::commands_queries::encode_rich_document_summaries(&mut storage, &docs)?;
    Ok(json!({ "documents": items }))
}
