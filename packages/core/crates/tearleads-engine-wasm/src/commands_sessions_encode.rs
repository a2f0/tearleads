//! JSON response encoders for interactive document session, history, blame,
//! and index backfill commands in `tearleads-engine-wasm`.

use tearleads_core::canonical::StringMap;

use serde_json::{Map, Value};
use tearleads_engine::crdt::document_shape::{DocumentAttachment, DocumentRow};
use tearleads_engine::editing::{
    DocumentBlameReport, DocumentFoundingUpdate, DocumentHistoryChange, DocumentHistoryStop,
    DocumentHistoryView, DocumentSessionSnapshot, DocumentSessionWriteAccess,
    IndexBackfillBatchResult,
};
use tearleads_engine::json_obj;
use tearleads_engine::projectors::DocumentFieldValidationIssue;

use crate::commands_sessions::RecordedFile;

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
            json_obj! {
                "id": id,
                "fields": rf,
                "createdBy": created_by,
                "createdAt": created_at,
                "createdByPeer": created_by_peer.map(|peer| peer.to_string()),
                "updatedBy": updated_by,
                "updatedAt": updated_at,
                "updatedByPeer": updated_by_peer.map(|peer| peer.to_string()),
                "fieldEditors": editors,
            }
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
            let mut val = json_obj! {
                "slotId": &a.slot_id,
                "name": &a.name,
                "mimeType": &a.mime_type,
                "byteLength": a.byte_length,
                "contentSha256": &a.content_sha256,
            };
            if let Some(file) = files.and_then(|map| map.get(&a.slot_id))
                && let Some(obj) = val.as_object_mut()
            {
                obj.insert(
                    "storageKey".to_owned(),
                    Value::String(file.storage_key.clone()),
                );
            }
            val
        })
        .collect()
}

fn encode_validation_issues(issues: &[DocumentFieldValidationIssue]) -> Vec<Value> {
    issues
        .iter()
        .map(|i| {
            json_obj! {
                "field": &i.field,
                "message": &i.message,
                "value": &i.value,
                "isNonStringValue": i.is_non_string_value,
            }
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
    json_obj! {
        "localId": &snap.local_id,
        "documentId": &snap.document_id,
        "containerId": &snap.container_id,
        "documentKind": &snap.document_kind,
        "title": &snap.title,
        "icon": &snap.icon,
        "seedTag": &snap.seed_tag,
        "text": &snap.text,
        "structuredFields": fields,
        "rows": encode_rows(&snap.rows),
        "attachments": encode_attachments(&snap.attachments, Some(files)),
        "fieldValidationIssues": encode_validation_issues(&snap.field_validation_issues),
        "effectiveAccessLevel": &snap.effective_access_level,
        "writeAccess": write_access_str(snap.write_access),
        "canWrite": snap.can_write(),
        "relinkedElsewhere": snap.relinked_elsewhere(),
        "deferInitialUpdate": snap.defer_initial_update,
        "hasPendingLocalWrites": snap.has_pending_local_writes,
        "unsavedLocalEdits": snap.unsaved_local_edits,
        "versionVector": &snap.version_vector,
        "pendingBaseVersion": &snap.pending_base_version,
        "queuedUpdateId": &snap.queued_update_id,
        "contactChanged": snap.slice_changes.contact,
        "calendarChanged": snap.slice_changes.calendar,
    }
}

pub(crate) fn encode_history_stop(stop: &DocumentHistoryStop) -> Value {
    json_obj! {
        "index": stop.index,
        "peerId": stop.peer_id.to_string(),
        "startCounter": stop.start_counter,
        "endCounter": stop.end_counter,
        "lamport": stop.lamport,
        "timestamp": stop.timestamp,
        "committedAtMs": stop.committed_at_ms,
    }
}

pub(crate) fn encode_history_view(view: &DocumentHistoryView) -> Value {
    let fields: Map<String, Value> = view
        .structured_fields
        .iter()
        .map(|(k, v)| (k.clone(), Value::String(v.clone())))
        .collect();
    json_obj! {
        "documentKind": &view.document_kind,
        "title": &view.title,
        "icon": &view.icon,
        "seedTag": &view.seed_tag,
        "text": &view.text,
        "structuredFields": fields,
        "rows": encode_rows(&view.rows),
        "attachments": encode_attachments(&view.attachments, None),
        "fieldValidationIssues": encode_validation_issues(&view.field_validation_issues),
    }
}

pub(crate) fn encode_history_change(diff: &DocumentHistoryChange) -> Value {
    let text = diff.text.as_ref().map(|t| {
        json_obj! {
            "start": t.start,
            "removedLength": t.removed_length,
            "insertedLength": t.inserted_length,
        }
    });
    let changed_rows: Vec<Value> = diff
        .rows
        .changed
        .iter()
        .map(|c| json_obj! { "id": &c.id, "fields": &c.fields })
        .collect();
    json_obj! {
        "kindChanged": diff.kind_changed,
        "fields": &diff.fields,
        "text": text,
        "rows": json_obj! {
            "added": &diff.rows.added,
            "removed": &diff.rows.removed,
            "changed": changed_rows,
        },
        "attachments": json_obj! {
            "added": &diff.attachments.added,
            "removed": &diff.attachments.removed,
            "replaced": &diff.attachments.replaced,
        },
    }
}

pub(crate) fn encode_founding_update(founding: &DocumentFoundingUpdate) -> Value {
    json_obj! {
        "content": encode_history_view(&founding.content),
        "seedTag": &founding.seed_tag,
        "writerUserId": &founding.writer_user_id,
    }
}

pub(crate) fn encode_blame_report(report: &DocumentBlameReport) -> Value {
    let contributors: Vec<Value> = report
        .contributors
        .iter()
        .map(|c| {
            json_obj! {
                "writerUserId": &c.writer_user_id,
                "writerKeyFingerprint": &c.writer_key_fingerprint,
                "opCount": c.op_count,
            }
        })
        .collect();
    let text_blame = report.text_blame.as_ref().map(|tb| {
        let writers: Vec<Value> = tb
            .character_blame
            .writers
            .iter()
            .map(|w| {
                json_obj! {
                    "writerUserId": &w.writer_user_id,
                    "writerKeyFingerprint": &w.writer_key_fingerprint,
                    "characterCount": w.character_count,
                }
            })
            .collect();
        let ranges: Vec<Value> = tb
            .blame_ranges
            .iter()
            .map(|r| {
                json_obj! {
                    "startIndex": r.start_index,
                    "endIndex": r.end_index,
                    "text": &r.text,
                    "writerUserId": &r.writer_user_id,
                    "writerKeyFingerprint": &r.writer_key_fingerprint,
                    "authorityKind": &r.authority_kind,
                }
            })
            .collect();
        json_obj! {
            "totalCharacterCount": tb.character_blame.total_character_count,
            "unattributedCharacterCount": tb.character_blame.unattributed_character_count,
            "writers": writers,
            "ranges": ranges,
        }
    });
    let field_blame: Vec<Value> = report
        .field_blame
        .iter()
        .map(|f| {
            json_obj! {
                "fieldKey": &f.field_key,
                "writerUserId": &f.writer_user_id,
                "writerKeyFingerprint": &f.writer_key_fingerprint,
            }
        })
        .collect();
    let row_blame: Vec<Value> = report
        .row_blame
        .iter()
        .map(|r| {
            let created_by = r.created_by.as_ref().map(|w| {
                json_obj! {
                    "writerUserId": &w.writer_user_id,
                    "writerKeyFingerprint": &w.writer_key_fingerprint,
                }
            });
            let updated_by = r.updated_by.as_ref().map(|w| {
                json_obj! {
                    "writerUserId": &w.writer_user_id,
                    "writerKeyFingerprint": &w.writer_key_fingerprint,
                }
            });
            let r_fields: Vec<Value> = r
                .field_blame
                .iter()
                .map(|f| {
                    json_obj! {
                        "fieldKey": &f.field_key,
                        "writerUserId": &f.writer_user_id,
                        "writerKeyFingerprint": &f.writer_key_fingerprint,
                    }
                })
                .collect();
            json_obj! {
                "rowId": &r.row_id,
                "createdBy": created_by,
                "updatedBy": updated_by,
                "fieldBlame": r_fields,
            }
        })
        .collect();
    json_obj! {
        "documentKind": &report.document_kind,
        "contributors": contributors,
        "textBlame": text_blame,
        "fieldBlame": field_blame,
        "rowBlame": row_blame,
    }
}

pub(crate) fn encode_backfill_result(res: &IndexBackfillBatchResult) -> Value {
    json_obj! {
        "processedDocuments": res.processed_documents,
        "failedDocuments": res.failed_documents,
        "processedContainers": res.processed_containers,
        "prunedDocumentOrphans": res.pruned_document_orphans,
        "prunedContainerOrphans": res.pruned_container_orphans,
        "remainingDocuments": res.remaining_documents,
        "remainingContainers": res.remaining_containers,
        "nextDocumentCursor": &res.next_document_cursor,
        "done": res.done,
    }
}
