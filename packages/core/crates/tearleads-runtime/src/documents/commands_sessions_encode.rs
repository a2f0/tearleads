//! JSON response encoders for interactive document session, history, blame,
//! and index backfill commands in `tearleads-engine-wasm`.

use tearleads_core::canonical::StringMap;

use serde_json::{Map, Value, json};
use tearleads_engine::crdt::document_shape::{DocumentAttachment, DocumentRow};
use tearleads_engine::editing::{DocumentSessionSnapshot, DocumentSessionWriteAccess};
use tearleads_engine::projectors::DocumentFieldValidationIssue;

use crate::documents::commands_sessions::RecordedFile;

const fn write_access_str(access: DocumentSessionWriteAccess) -> &'static str {
    match access {
        DocumentSessionWriteAccess::Writable => "writable",
        DocumentSessionWriteAccess::ReadOnly => "read_only",
        DocumentSessionWriteAccess::RelinkedElsewhere => "relinked_elsewhere",
        DocumentSessionWriteAccess::RemotelyPurged => "remotely_purged",
    }
}

pub(crate) fn encode_rows(rows: &[DocumentRow]) -> Vec<Value> {
    rows.iter()
        .map(|row| {
            // Without `..`, so that a new field does not compile until it is sent.
            let DocumentRow {
                id,
                fields,
                created_by,
                created_at,
                updated_by,
                updated_at,
                updated_by_peer,
                created_by_peer,
                field_editors,
            } = row;
            let mut rf = Map::new();
            for (k, v) in fields {
                rf.insert(k.clone(), Value::String(v.clone()));
            }
            let mut editors = Map::new();
            for (key, peer) in field_editors {
                if let Some(peer) = peer {
                    editors.insert(key.clone(), Value::String(peer.to_string()));
                }
            }
            json!({
                "id": id,
                "fields": rf,
                "createdBy": created_by,
                "createdAt": created_at,
                "createdByPeer": created_by_peer.map(|peer| peer.to_string()),
                "updatedBy": updated_by,
                "updatedAt": updated_at,
                "updatedByPeer": updated_by_peer.map(|peer| peer.to_string()),
                "fieldEditors": editors,
            })
        })
        .collect()
}

fn encode_attachments(
    attachments: &[DocumentAttachment],
    files: Option<&StringMap<RecordedFile>>,
) -> Vec<Value> {
    attachments
        .iter()
        .map(|a| {
            let mut obj = Map::new();
            obj.insert("slotId".to_owned(), Value::String(a.slot_id.clone()));
            obj.insert("name".to_owned(), Value::String(a.name.clone()));
            obj.insert("mimeType".to_owned(), json!(a.mime_type));
            obj.insert("byteLength".to_owned(), json!(a.byte_length));
            obj.insert(
                "contentSha256".to_owned(),
                Value::String(a.content_sha256.clone()),
            );
            if let Some(file) = files.and_then(|map| map.get(&a.slot_id)) {
                obj.insert(
                    "storageKey".to_owned(),
                    Value::String(file.storage_key.clone()),
                );
            }
            Value::Object(obj)
        })
        .collect()
}

fn encode_validation_issues(issues: &[DocumentFieldValidationIssue]) -> Vec<Value> {
    issues
        .iter()
        .map(|i| {
            json!({
                "field": i.field,
                "message": i.message,
                "value": i.value,
                "isNonStringValue": i.is_non_string_value,
            })
        })
        .collect()
}

pub(crate) fn encode_session_snapshot(
    snap: &DocumentSessionSnapshot,
    files: &StringMap<RecordedFile>,
) -> Value {
    let mut fields = Map::new();
    for (k, v) in &snap.structured_fields {
        fields.insert(k.clone(), Value::String(v.clone()));
    }
    json!({
        "localId": snap.local_id,
        "documentId": snap.document_id,
        "containerId": snap.container_id,
        "documentKind": snap.document_kind,
        "title": snap.title,
        "icon": snap.icon,
        "seedTag": snap.seed_tag,
        "text": snap.text,
        "structuredFields": fields,
        "rows": encode_rows(&snap.rows),
        "attachments": encode_attachments(&snap.attachments, Some(files)),
        "fieldValidationIssues": encode_validation_issues(&snap.field_validation_issues),
        "effectiveAccessLevel": snap.effective_access_level,
        "writeAccess": write_access_str(snap.write_access),
        "canWrite": snap.can_write(),
        "relinkedElsewhere": snap.relinked_elsewhere(),
        "deferInitialUpdate": snap.defer_initial_update,
        "hasPendingLocalWrites": snap.has_pending_local_writes,
        "unsavedLocalEdits": snap.unsaved_local_edits,
        "versionVector": snap.version_vector,
        "pendingBaseVersion": snap.pending_base_version,
        "queuedUpdateId": snap.queued_update_id,
        "contactChanged": snap.slice_changes.contact,
        "calendarChanged": snap.slice_changes.calendar,
    })
}
