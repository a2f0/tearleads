//! Shared Protobuf encoders and request field decoders for
//! `EngineDocumentService` and `EngineDocumentSessionService`.

use std::collections::HashMap;

use tearleads_core::canonical::StringMap;

use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
use tearleads_engine::crdt::document_shape::{DocumentAttachment, DocumentRow, RawFieldValue};
use tearleads_engine::editing::{
    DocumentAttributionInterval, DocumentBlameReport, DocumentFoundingUpdate,
    DocumentHistoryChange, DocumentHistoryStop, DocumentHistoryView, DocumentSessionSnapshot,
    DocumentSessionWriteAccess,
};
use tearleads_engine::projectors::DocumentFieldValidationIssue;
use tearleads_proto::engine::v1::{
    BlobEncryptionOverride, DocumentAttachmentCopy, DocumentAttachmentInfo,
    DocumentAttributionInterval as ProtoDocumentAttributionInterval, DocumentBlameContributor,
    DocumentBlameReport as ProtoDocumentBlameReport, DocumentFieldBlame,
    DocumentFoundingUpdate as ProtoDocumentFoundingUpdate, DocumentHistoryAttachmentsChange,
    DocumentHistoryChange as ProtoDocumentHistoryChange, DocumentHistoryRowFieldChange,
    DocumentHistoryRowsChange, DocumentHistoryStop as ProtoDocumentHistoryStop,
    DocumentHistoryTextChange, DocumentHistoryView as ProtoDocumentHistoryView,
    DocumentRawFieldValue, DocumentRowBlame, DocumentRowData,
    DocumentSessionSnapshot as ProtoDocumentSessionSnapshot,
    DocumentSessionWriteAccess as ProtoWriteAccess, DocumentTextBlame, DocumentValidationIssue,
    PeerWriterAttribution, TextBlameRange, TextBlameWriter, document_raw_field_value,
};

use crate::commands_sessions::RecordedFile;
use crate::proto_containers_recovery::usize_to_u64;
use crate::proto_dispatch::{EngineProtoError, require_non_empty, validate_opt_non_empty};

pub(crate) struct RawAttachmentInput<'a> {
    pub(crate) slot_id: &'a str,
    pub(crate) storage_key: Option<&'a str>,
    pub(crate) blob_id: Option<&'a str>,
    pub(crate) name: &'a str,
    pub(crate) mime_type: Option<&'a str>,
    pub(crate) byte_length: u64,
    pub(crate) content_sha256: &'a str,
}

pub(crate) fn decode_attachment_input_parts(
    local_id: &str,
    att: &RawAttachmentInput<'_>,
    now_iso: &str,
) -> Result<(DocumentAttachment, Option<AttachmentBlobProjectionRecord>), EngineProtoError> {
    let slot_id = require_non_empty(att.slot_id, "slotId")?.to_owned();
    let name = require_non_empty(att.name, "name")?.to_owned();
    let content_sha256 = require_non_empty(att.content_sha256, "contentSha256")?.to_owned();
    let mime_type = validate_opt_non_empty(att.mime_type, "mimeType")?.map(str::to_owned);
    let projection =
        if let Some(storage_key) = validate_opt_non_empty(att.storage_key, "storageKey")? {
            let blob_id = validate_opt_non_empty(att.blob_id, "blobId")?.map(str::to_owned);
            Some(AttachmentBlobProjectionRecord {
                local_id: local_id.to_owned(),
                slot_id: slot_id.clone(),
                blob_id,
                storage_key: storage_key.to_owned(),
                mime_type: mime_type.clone(),
                byte_length: i64::try_from(att.byte_length).unwrap_or(i64::MAX),
                content_sha256: content_sha256.clone(),
                updated_at: now_iso.to_owned(),
                detached_at: None,
            })
        } else {
            None
        };
    Ok((
        DocumentAttachment {
            slot_id,
            name,
            mime_type,
            byte_length: att.byte_length,
            content_sha256,
        },
        projection,
    ))
}

pub(crate) fn extract_blob_override(enc: Option<&BlobEncryptionOverride>) -> Option<(&[u8], &str)> {
    enc.map(|ov| (ov.blob_key.as_slice(), ov.blob_namespace.as_str()))
}

pub(crate) fn decode_opt_stop_index(
    stop_index: Option<i64>,
    field: &str,
) -> Result<Option<isize>, EngineProtoError> {
    stop_index
        .map(|n| {
            isize::try_from(n).map_err(|_| {
                EngineProtoError::invalid_argument(format!("optional '{field}' out of range"))
            })
        })
        .transpose()
}

pub(crate) fn decode_attribution_intervals(
    items: &[ProtoDocumentAttributionInterval],
) -> Result<Vec<DocumentAttributionInterval>, EngineProtoError> {
    let mut out = Vec::with_capacity(items.len());
    for seg in items {
        let peer_id = require_non_empty(&seg.peer_id, "peerId")?.to_owned();
        let writer_user_id = require_non_empty(&seg.writer_user_id, "writerUserId")?.to_owned();
        let writer_key_fingerprint =
            require_non_empty(&seg.writer_key_fingerprint, "writerKeyFingerprint")?.to_owned();
        let authority_kind =
            validate_opt_non_empty(seg.authority_kind.as_deref(), "authorityKind")?
                .unwrap_or("direct")
                .to_owned();
        out.push(DocumentAttributionInterval {
            peer_id,
            start_counter: seg.start_counter,
            end_counter: seg.end_counter,
            writer_user_id,
            writer_key_fingerprint,
            authority_kind,
        });
    }
    Ok(out)
}

pub(crate) fn encode_raw_field_value(value: RawFieldValue) -> DocumentRawFieldValue {
    let oneof = match value {
        RawFieldValue::Null | RawFieldValue::Other => document_raw_field_value::Value::IsNull(true),
        RawFieldValue::String(s) | RawFieldValue::NonString(s) => {
            document_raw_field_value::Value::StringValue(s)
        }
        RawFieldValue::Bool(b) => document_raw_field_value::Value::BoolValue(b),
        RawFieldValue::Integer(n) => document_raw_field_value::Value::IntValue(n),
        RawFieldValue::Float(f) => document_raw_field_value::Value::FloatValue(f),
    };
    DocumentRawFieldValue { value: Some(oneof) }
}

pub(crate) fn encode_row_data(row: DocumentRow) -> DocumentRowData {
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
    DocumentRowData {
        id,
        fields: fields.into_iter().collect::<HashMap<_, _>>(),
        created_by: Some(created_by),
        created_at: Some(created_at),
        updated_by: Some(updated_by),
        updated_at: Some(updated_at),
        created_by_peer: created_by_peer.map(|peer| peer.to_string()),
        updated_by_peer: updated_by_peer.map(|peer| peer.to_string()),
        field_editors: field_editors
            .into_iter()
            .filter_map(|(key, peer)| Some((key, peer?.to_string())))
            .collect(),
    }
}

pub(crate) fn encode_attachment_info(
    att: DocumentAttachment,
    files: Option<&StringMap<RecordedFile>>,
) -> DocumentAttachmentInfo {
    let file = files.and_then(|map| map.get(&att.slot_id));
    let copy = file.map_or(DocumentAttachmentCopy::Unspecified, |file| {
        copy_of(file, &att.content_sha256)
    });
    DocumentAttachmentInfo {
        slot_id: att.slot_id,
        name: att.name,
        mime_type: att.mime_type,
        byte_length: att.byte_length,
        content_sha256: att.content_sha256,
        storage_key: file.map(|file| file.storage_key.clone()),
        copy: copy.into(),
    }
}

/// That it is another file comes first: whoever shows it must not take it for the
/// recorded one, whether it waits or not.
fn copy_of(file: &RecordedFile, content_sha256: &str) -> DocumentAttachmentCopy {
    if file.content_sha256 != content_sha256 {
        DocumentAttachmentCopy::Differs
    } else if file.waits_for_upload {
        DocumentAttachmentCopy::WaitsForUpload
    } else {
        DocumentAttachmentCopy::Unspecified
    }
}

pub(crate) fn encode_validation_issue(
    issue: DocumentFieldValidationIssue,
) -> DocumentValidationIssue {
    DocumentValidationIssue {
        field: issue.field,
        message: issue.message,
        value: issue.value,
        is_non_string_value: issue.is_non_string_value,
    }
}

const fn map_write_access(access: DocumentSessionWriteAccess) -> ProtoWriteAccess {
    match access {
        DocumentSessionWriteAccess::Writable => ProtoWriteAccess::Writable,
        DocumentSessionWriteAccess::ReadOnly => ProtoWriteAccess::ReadOnly,
        DocumentSessionWriteAccess::RelinkedElsewhere => ProtoWriteAccess::RelinkedElsewhere,
        DocumentSessionWriteAccess::RemotelyPurged => ProtoWriteAccess::RemotelyPurged,
    }
}

pub(crate) fn encode_session_snapshot_proto(
    snap: DocumentSessionSnapshot,
    files: &StringMap<RecordedFile>,
    created: Option<bool>,
    persisted: Option<bool>,
) -> ProtoDocumentSessionSnapshot {
    let can_write = snap.can_write();
    let relinked_elsewhere = snap.relinked_elsewhere();
    ProtoDocumentSessionSnapshot {
        local_id: snap.local_id,
        document_id: snap.document_id,
        container_id: snap.container_id,
        document_kind: snap.document_kind,
        title: snap.title,
        icon: snap.icon,
        seed_tag: snap.seed_tag,
        text: snap.text,
        structured_fields: snap.structured_fields.into_iter().collect(),
        rows: snap.rows.into_iter().map(encode_row_data).collect(),
        attachments: snap
            .attachments
            .into_iter()
            .map(|att| encode_attachment_info(att, Some(files)))
            .collect(),
        field_validation_issues: snap
            .field_validation_issues
            .into_iter()
            .map(encode_validation_issue)
            .collect(),
        effective_access_level: snap.effective_access_level,
        write_access: map_write_access(snap.write_access).into(),
        can_write,
        relinked_elsewhere,
        defer_initial_update: snap.defer_initial_update,
        has_pending_local_writes: snap.has_pending_local_writes,
        unsaved_local_edits: snap.unsaved_local_edits,
        version_vector: snap.version_vector,
        pending_base_version: snap.pending_base_version,
        queued_update_id: snap.queued_update_id,
        contact_changed: snap.slice_changes.contact,
        calendar_changed: snap.slice_changes.calendar,
        created,
        persisted,
        overtaken: false,
    }
}

pub(crate) fn encode_history_stop_proto(stop: &DocumentHistoryStop) -> ProtoDocumentHistoryStop {
    ProtoDocumentHistoryStop {
        index: usize_to_u64(stop.index),
        peer_id: stop.peer_id.to_string(),
        start_counter: stop.start_counter,
        end_counter: stop.end_counter,
        lamport: stop.lamport,
        timestamp: stop.timestamp,
        committed_at_ms: stop.committed_at_ms,
    }
}

pub(crate) fn encode_history_view_proto(view: DocumentHistoryView) -> ProtoDocumentHistoryView {
    ProtoDocumentHistoryView {
        document_kind: view.document_kind,
        title: view.title,
        icon: view.icon,
        seed_tag: view.seed_tag,
        text: view.text,
        structured_fields: view.structured_fields.into_iter().collect(),
        rows: view.rows.into_iter().map(encode_row_data).collect(),
        attachments: view
            .attachments
            .into_iter()
            .map(|att| encode_attachment_info(att, None))
            .collect(),
        field_validation_issues: view
            .field_validation_issues
            .into_iter()
            .map(encode_validation_issue)
            .collect(),
    }
}

pub(crate) fn encode_history_change_proto(
    diff: DocumentHistoryChange,
) -> ProtoDocumentHistoryChange {
    ProtoDocumentHistoryChange {
        kind_changed: diff.kind_changed,
        fields: diff.fields,
        text: diff.text.map(|t| DocumentHistoryTextChange {
            start: usize_to_u64(t.start),
            removed_length: usize_to_u64(t.removed_length),
            inserted_length: usize_to_u64(t.inserted_length),
        }),
        rows: Some(DocumentHistoryRowsChange {
            added: diff.rows.added,
            removed: diff.rows.removed,
            changed: diff
                .rows
                .changed
                .into_iter()
                .map(|c| DocumentHistoryRowFieldChange {
                    id: c.id,
                    fields: c.fields,
                })
                .collect(),
        }),
        attachments: Some(DocumentHistoryAttachmentsChange {
            added: diff.attachments.added,
            removed: diff.attachments.removed,
            replaced: diff.attachments.replaced,
        }),
    }
}

pub(crate) fn encode_founding_update_proto(
    founding: DocumentFoundingUpdate,
) -> ProtoDocumentFoundingUpdate {
    ProtoDocumentFoundingUpdate {
        content: Some(encode_history_view_proto(founding.content)),
        seed_tag: founding.seed_tag,
        writer_user_id: founding.writer_user_id,
    }
}

pub(crate) fn encode_blame_report_proto(report: DocumentBlameReport) -> ProtoDocumentBlameReport {
    let contributors = report
        .contributors
        .into_iter()
        .map(|c| DocumentBlameContributor {
            writer_user_id: c.writer_user_id,
            writer_key_fingerprint: c.writer_key_fingerprint,
            op_count: c.op_count,
        })
        .collect();
    let text_blame = report.text_blame.map(|tb| DocumentTextBlame {
        total_character_count: usize_to_u64(tb.character_blame.total_character_count),
        unattributed_character_count: usize_to_u64(tb.character_blame.unattributed_character_count),
        writers: tb
            .character_blame
            .writers
            .into_iter()
            .map(|w| TextBlameWriter {
                writer_user_id: w.writer_user_id,
                writer_key_fingerprint: w.writer_key_fingerprint,
                character_count: usize_to_u64(w.character_count),
            })
            .collect(),
        ranges: tb
            .blame_ranges
            .into_iter()
            .map(|r| TextBlameRange {
                start_index: usize_to_u64(r.start_index),
                end_index: usize_to_u64(r.end_index),
                text: r.text,
                writer_user_id: r.writer_user_id,
                writer_key_fingerprint: r.writer_key_fingerprint,
                authority_kind: r.authority_kind,
            })
            .collect(),
    });
    let field_blame = report
        .field_blame
        .into_iter()
        .map(|f| DocumentFieldBlame {
            field_key: f.field_key,
            writer_user_id: f.writer_user_id,
            writer_key_fingerprint: f.writer_key_fingerprint,
        })
        .collect();
    let row_blame = report
        .row_blame
        .into_iter()
        .map(|r| DocumentRowBlame {
            row_id: r.row_id,
            created_by: r.created_by.map(|w| PeerWriterAttribution {
                writer_user_id: w.writer_user_id,
                writer_key_fingerprint: w.writer_key_fingerprint,
            }),
            updated_by: r.updated_by.map(|w| PeerWriterAttribution {
                writer_user_id: w.writer_user_id,
                writer_key_fingerprint: w.writer_key_fingerprint,
            }),
            field_blame: r
                .field_blame
                .into_iter()
                .map(|f| DocumentFieldBlame {
                    field_key: f.field_key,
                    writer_user_id: f.writer_user_id,
                    writer_key_fingerprint: f.writer_key_fingerprint,
                })
                .collect(),
        })
        .collect();
    ProtoDocumentBlameReport {
        document_kind: report.document_kind,
        contributors,
        text_blame,
        field_blame,
        row_blame,
    }
}
