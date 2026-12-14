//! Document mutation, record construction, and attachment-projection parsing
//! helpers for `tearleads-engine-wasm`.

use std::collections::BTreeMap;

use loro::LoroDoc;
use serde_json::Value;
use tearleads_client::ports::BulkCryptoPort as _;
use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
};
use tearleads_engine::blobs::{BlobStorePort as _, PureRustBulkCrypto};
use tearleads_engine::crdt::document_shape::{
    DocumentAttachment, DocumentRowAttribution, add_document_attachments, set_document_text,
    upsert_document_row, write_structured_fields,
};
use tearleads_engine::sync::hex_lower;
use zeroize::Zeroize as _;

use crate::commands::{opt_str, req_str};
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;

pub(crate) fn build_queued_history_update(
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

pub(crate) fn build_doc_record(
    local_id: &str,
    params: &Value,
    existing: Option<&DocumentRecord>,
    end_vv: &str,
    now_iso: &str,
) -> Result<DocumentRecord, (&'static str, String)> {
    let document_id = opt_str(params, "documentId")?.map(str::to_owned);
    if let Some(prev) = existing {
        let mut next = prev.clone();
        if next.document_id.is_none() {
            next.document_id = document_id;
        }
        if next.pending_base_version.is_some() {
            next.pending_base_version = Some(end_vv.to_owned());
        }
        end_vv.clone_into(&mut next.snapshot_end_version);
        now_iso.clone_into(&mut next.updated_at);
        return Ok(next);
    }
    Ok(DocumentRecord {
        app_kind: "documents".to_owned(),
        local_id: local_id.to_owned(),
        document_id,
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: opt_str(params, "effectiveAccessLevel")?
            .unwrap_or("admin")
            .to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: end_vv.to_owned(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: now_iso.to_owned(),
    })
}

pub(crate) fn parse_byte_length(att: &Value) -> Result<u64, (&'static str, String)> {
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

pub(crate) fn apply_document_mutations(
    doc: &LoroDoc,
    params: &Value,
    now_iso: &str,
) -> Result<(), (&'static str, String)> {
    if let Some(text) = params.get("text").and_then(Value::as_str) {
        set_document_text(doc, text).map_err(crate::cmd_errors::crdt_err)?;
    }
    if let Some(fields_obj) = params.get("fields").and_then(Value::as_object) {
        let mut fields = tearleads_core::canonical::StringMap::new();
        for (k, v) in fields_obj {
            let opt = match v {
                Value::Null => None,
                Value::String(s) => Some(s.clone()),
                _ => {
                    return Err((
                        "invalid_params",
                        format!("document field '{k}' must be a string or null"),
                    ));
                }
            };
            let _ = fields.insert(k.clone(), opt);
        }
        write_structured_fields(doc, &fields).map_err(crate::cmd_errors::crdt_err)?;
    }
    if let Some(rows_arr) = params.get("rows").and_then(Value::as_array) {
        let attr = DocumentRowAttribution {
            user_id: opt_str(params, "userId")?.unwrap_or("local").to_owned(),
            at: now_iso.to_owned(),
        };
        for row in rows_arr {
            let row_id = req_str(row, "id")?;
            let Some(cells_obj) = row.get("fields").and_then(Value::as_object) else {
                return Err(crate::cmd_errors::err_msg(
                    "invalid_params",
                    "row missing 'fields' object",
                ));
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
            upsert_document_row(doc, row_id, &cells, &attr).map_err(crate::cmd_errors::crdt_err)?;
        }
    }
    if let Some(att_arr) = params.get("attachments").and_then(Value::as_array) {
        let mut atts = Vec::with_capacity(att_arr.len());
        for a in att_arr {
            atts.push(DocumentAttachment {
                slot_id: req_str(a, "slotId")?.to_owned(),
                name: req_str(a, "name")?.to_owned(),
                mime_type: opt_str(a, "mimeType")?.map(str::to_owned),
                byte_length: parse_byte_length(a)?,
                content_sha256: req_str(a, "contentSha256")?.to_owned(),
            });
        }
        add_document_attachments(doc, &atts).map_err(crate::cmd_errors::crdt_err)?;
    }
    Ok(())
}

pub(crate) fn parse_attachment_projections(
    local_id: &str,
    params: &Value,
    now_iso: &str,
) -> Result<Vec<AttachmentBlobProjectionRecord>, (&'static str, String)> {
    let Some(arr) = params.get("attachments").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for a in arr {
        if let Some(storage_key) = opt_str(a, "storageKey")? {
            let byte_length = i64::try_from(parse_byte_length(a)?).unwrap_or(i64::MAX);
            out.push(AttachmentBlobProjectionRecord {
                local_id: local_id.to_owned(),
                slot_id: req_str(a, "slotId")?.to_owned(),
                blob_id: opt_str(a, "blobId")?.map(str::to_owned),
                storage_key: storage_key.to_owned(),
                mime_type: opt_str(a, "mimeType")?.map(str::to_owned),
                byte_length,
                content_sha256: req_str(a, "contentSha256")?.to_owned(),
                updated_at: now_iso.to_owned(),
                detached_at: None,
            });
        }
    }
    Ok(out)
}

/// Verifies every locally-stored attachment projection (`storageKey` present)
/// against the decrypted blob in the encrypted blob store so callers cannot
/// record mismatched `byteLength` or `contentSha256` metadata.
pub(crate) fn verify_attachment_blobs<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    params: &Value,
    projections: &[AttachmentBlobProjectionRecord],
) -> Result<(), (&'static str, String)> {
    if projections.is_empty() {
        return Ok(());
    }
    let mut blobs = state.open_encrypted_blob_store(host, params)?;
    for att in projections {
        let Some(mut plain) = blobs
            .read_blob(&att.storage_key)
            .map_err(crate::cmd_errors::blob_err)?
        else {
            return Err((
                "not_found",
                format!(
                    "attachment blob '{}' must be stored via writeBlob before linking",
                    att.storage_key
                ),
            ));
        };
        let actual_len = i64::try_from(plain.len()).unwrap_or(i64::MAX);
        let actual_sha = hex_lower(&PureRustBulkCrypto.sha256(&plain));
        plain.zeroize();
        if actual_len != att.byte_length {
            return Err((
                "integrity_error",
                format!(
                    "attachment '{}' byteLength {} does not match stored blob length {}",
                    att.storage_key, att.byte_length, actual_len
                ),
            ));
        }
        if actual_sha != att.content_sha256 {
            return Err((
                "integrity_error",
                format!(
                    "attachment '{}' contentSha256 does not match stored blob digest",
                    att.storage_key
                ),
            ));
        }
    }
    Ok(())
}
