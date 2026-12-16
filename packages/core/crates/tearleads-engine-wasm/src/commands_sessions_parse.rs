//! JSON request parsers and error mapping for interactive document session,
//! history, blame, and backfill commands in `tearleads-engine-wasm`.

#[cfg(not(target_arch = "wasm32"))]
use std::collections::BTreeMap;

#[cfg(not(target_arch = "wasm32"))]
use serde_json::Value;
#[cfg(not(target_arch = "wasm32"))]
use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
#[cfg(not(target_arch = "wasm32"))]
use tearleads_engine::crdt::document_shape::{DocumentAttachment, DocumentRowAttribution};
use tearleads_engine::editing::EditingError;
#[cfg(not(target_arch = "wasm32"))]
use tearleads_engine::editing::{
    DocumentAttributionInterval, DocumentSessionCommitMode, DocumentSessionEdit, TextSpliceEncoding,
};

#[cfg(not(target_arch = "wasm32"))]
use crate::commands::{opt_bool, opt_str, req_str};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_doc_mutations::parse_byte_length;

#[inline(never)]
pub(crate) fn map_editing_error(err: &EditingError) -> (&'static str, String) {
    let code = match err {
        EditingError::DocumentNotFound(_) | EditingError::ContainerNotFound(_) => "not_found",
        EditingError::SessionNotOpen(_) => "session_not_open",
        EditingError::ReadOnlyAccess(_) => "read_only",
        EditingError::RelinkedElsewhere(_) => "relinked_elsewhere",
        EditingError::RemotelyPurged(_) => "remotely_purged",
        EditingError::HistoryStopOutOfRange { .. }
        | EditingError::InvalidInput(_)
        | EditingError::PrimaryDocumentUnavailable { .. } => "invalid_params",
        EditingError::Crdt(_) | EditingError::HistoryDependencyCycle => "crdt_error",
        EditingError::Repo(_) => "repo_error",
        EditingError::Sync(_) => "sync_error",
        EditingError::Port(_) => "port_error",
    };
    (code, err.to_string())
}

#[cfg(not(target_arch = "wasm32"))]
mod json_parsers {
    use super::{
        AttachmentBlobProjectionRecord, BTreeMap, DocumentAttachment, DocumentAttributionInterval,
        DocumentRowAttribution, DocumentSessionCommitMode, DocumentSessionEdit, TextSpliceEncoding,
        Value, opt_bool, opt_str, parse_byte_length, req_str,
    };

    #[inline(never)]
    pub(crate) fn parse_string_map(
        raw: Option<&Value>,
        field: &str,
    ) -> Result<BTreeMap<String, String>, (&'static str, String)> {
        let Some(val) = raw else {
            return Ok(BTreeMap::new());
        };
        if val.is_null() {
            return Ok(BTreeMap::new());
        }
        let Some(obj) = val.as_object() else {
            return Err(("invalid_params", format!("'{field}' must be an object")));
        };
        let mut out = BTreeMap::new();
        for (k, v) in obj {
            let Some(s) = v.as_str() else {
                return Err(("invalid_params", format!("'{field}.{k}' must be a string")));
            };
            out.insert(k.clone(), s.to_owned());
        }
        Ok(out)
    }

    fn parse_nullable_string_map(
        raw: Option<&Value>,
        field: &str,
    ) -> Result<tearleads_core::canonical::StringMap<Option<String>>, (&'static str, String)> {
        let Some(obj) = raw.and_then(Value::as_object) else {
            return Err(("invalid_params", format!("'{field}' must be an object")));
        };
        let mut out = tearleads_core::canonical::StringMap::new();
        for (k, v) in obj {
            let opt = match v {
                Value::Null => None,
                Value::String(s) => Some(s.clone()),
                _ => {
                    return Err((
                        "invalid_params",
                        format!("'{field}.{k}' must be a string or null"),
                    ));
                }
            };
            let _ = out.insert(k.clone(), opt);
        }
        Ok(out)
    }

    fn parse_attachment(
        local_id: &str,
        val: &Value,
        now_iso: &str,
    ) -> Result<(DocumentAttachment, Option<AttachmentBlobProjectionRecord>), (&'static str, String)>
    {
        let slot_id = req_str(val, "slotId")?.to_owned();
        let name = req_str(val, "name")?.to_owned();
        let mime_type = opt_str(val, "mimeType")?.map(str::to_owned);
        let byte_length = parse_byte_length(val)?;
        let content_sha256 = req_str(val, "contentSha256")?.to_owned();
        let projection = if let Some(storage_key) = opt_str(val, "storageKey")? {
            Some(AttachmentBlobProjectionRecord {
                local_id: local_id.to_owned(),
                slot_id: slot_id.clone(),
                blob_id: opt_str(val, "blobId")?.map(str::to_owned),
                storage_key: storage_key.to_owned(),
                mime_type: mime_type.clone(),
                byte_length: i64::try_from(byte_length).unwrap_or(i64::MAX),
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
                byte_length,
                content_sha256,
            },
            projection,
        ))
    }

    fn parse_usize_field(val: &Value, field: &str) -> Result<usize, (&'static str, String)> {
        let Some(n) = val.get(field).and_then(Value::as_u64) else {
            return Err((
                "invalid_params",
                format!("'{field}' must be a non-negative integer"),
            ));
        };
        usize::try_from(n).map_err(|_| ("invalid_params", format!("'{field}' out of range")))
    }

    fn parse_string_list(val: &Value, field: &str) -> Result<Vec<String>, (&'static str, String)> {
        let Some(arr) = val.get(field).and_then(Value::as_array) else {
            return Err(("invalid_params", format!("'{field}' must be an array")));
        };
        let mut out = Vec::with_capacity(arr.len());
        for entry in arr {
            let Some(s) = entry.as_str() else {
                return Err((
                    "invalid_params",
                    format!("entries in '{field}' must be strings"),
                ));
            };
            out.push(s.to_owned());
        }
        Ok(out)
    }

    pub(crate) fn parse_commit_mode(
        params: &Value,
    ) -> Result<DocumentSessionCommitMode, (&'static str, String)> {
        match opt_str(params, "commitMode")? {
            None | Some("immediate") => Ok(DocumentSessionCommitMode::Immediate),
            Some("deferRemoteSync") => Ok(DocumentSessionCommitMode::DeferRemoteSync),
            Some("stageOnly") => Ok(DocumentSessionCommitMode::StageOnly),
            Some(other) => Err(("invalid_params", format!("unknown commitMode '{other}'"))),
        }
    }

    fn parse_attachment_edit(
        local_id: &str,
        kind: &str,
        val: &Value,
        now_iso: &str,
        projections: &mut Vec<AttachmentBlobProjectionRecord>,
    ) -> Result<DocumentSessionEdit, (&'static str, String)> {
        match kind {
            "addAttachments" => {
                let arr = val
                    .get("attachments")
                    .and_then(Value::as_array)
                    .ok_or_else(|| {
                        (
                            "invalid_params",
                            "addAttachments requires 'attachments' array".to_owned(),
                        )
                    })?;
                let mut attachments = Vec::with_capacity(arr.len());
                for item in arr {
                    let (att, proj) = parse_attachment(local_id, item, now_iso)?;
                    if let Some(record) = proj {
                        projections.push(record);
                    }
                    attachments.push(att);
                }
                Ok(DocumentSessionEdit::AddAttachments {
                    attachments,
                    settle_deferred_initial_update: opt_bool(
                        val,
                        "settleDeferredInitialUpdate",
                        false,
                    )?,
                })
            }
            "replaceAttachment" => {
                let raw = val.get("attachment").ok_or_else(|| {
                    (
                        "invalid_params",
                        "replaceAttachment requires 'attachment' object".to_owned(),
                    )
                })?;
                let (attachment, proj) = parse_attachment(local_id, raw, now_iso)?;
                if let Some(record) = proj {
                    projections.push(record);
                }
                Ok(DocumentSessionEdit::ReplaceAttachment {
                    attachment,
                    settle_deferred_initial_update: opt_bool(
                        val,
                        "settleDeferredInitialUpdate",
                        false,
                    )?,
                })
            }
            _ => Ok(DocumentSessionEdit::RemoveAttachments {
                slot_ids: parse_string_list(val, "slotIds")?,
            }),
        }
    }

    fn parse_text_or_field_edit(
        kind: &str,
        val: &Value,
    ) -> Result<DocumentSessionEdit, (&'static str, String)> {
        match kind {
            "setText" => Ok(DocumentSessionEdit::SetText {
                text: val
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        (
                            "invalid_params",
                            "setText requires 'text' string".to_owned(),
                        )
                    })?
                    .to_owned(),
            }),
            "spliceText" => {
                let encoding = match opt_str(val, "encoding")? {
                    None | Some("unicode") => TextSpliceEncoding::Unicode,
                    Some("utf16") => TextSpliceEncoding::Utf16,
                    Some(other) => {
                        return Err((
                            "invalid_params",
                            format!("unknown splice encoding '{other}'"),
                        ));
                    }
                };
                Ok(DocumentSessionEdit::SpliceText {
                    pos: parse_usize_field(val, "pos")?,
                    delete_len: parse_usize_field(val, "deleteLen")?,
                    insert: val
                        .get("insert")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    encoding,
                })
            }
            "setField" => {
                let value = match val.get("value") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(s)) => Some(s.clone()),
                    _ => {
                        return Err(crate::cmd_errors::err_msg(
                            "invalid_params",
                            "setField 'value' must be a string or null",
                        ));
                    }
                };
                Ok(DocumentSessionEdit::SetField {
                    key: req_str(val, "key")?.to_owned(),
                    value,
                })
            }
            "patchFields" => Ok(DocumentSessionEdit::PatchFields {
                patch: parse_nullable_string_map(val.get("patch"), "patch")?,
            }),
            _ => Ok(DocumentSessionEdit::SetIcon {
                icon: opt_str(val, "icon")?.map(str::to_owned),
            }),
        }
    }

    fn parse_session_edit_inner(
        local_id: &str,
        val: &Value,
        default_user_id: &str,
        now_iso: &str,
        projections: &mut Vec<AttachmentBlobProjectionRecord>,
    ) -> Result<DocumentSessionEdit, (&'static str, String)> {
        let kind = req_str(val, "kind")?;
        match kind {
            "setText" | "spliceText" | "setField" | "patchFields" | "setIcon" => {
                parse_text_or_field_edit(kind, val)
            }
            "upsertRow" => Ok(DocumentSessionEdit::UpsertRow {
                row_id: req_str(val, "rowId")?.to_owned(),
                fields: parse_string_map(val.get("fields"), "fields")?,
                replace_all_fields: opt_bool(val, "replaceAllFields", false)?,
                attribution: DocumentRowAttribution {
                    user_id: opt_str(val, "userId")?
                        .unwrap_or(default_user_id)
                        .to_owned(),
                    at: opt_str(val, "at")?.unwrap_or(now_iso).to_owned(),
                },
            }),
            "deleteRow" => Ok(DocumentSessionEdit::DeleteRow {
                row_id: req_str(val, "rowId")?.to_owned(),
            }),
            "addAttachments" | "replaceAttachment" | "removeAttachments" => {
                parse_attachment_edit(local_id, kind, val, now_iso, projections)
            }
            "batch" => {
                let arr = val.get("edits").and_then(Value::as_array).ok_or_else(|| {
                    crate::cmd_errors::err_msg("invalid_params", "batch requires 'edits' array")
                })?;
                let mut edits = Vec::with_capacity(arr.len());
                for item in arr {
                    edits.push(parse_session_edit_inner(
                        local_id,
                        item,
                        default_user_id,
                        now_iso,
                        projections,
                    )?);
                }
                Ok(DocumentSessionEdit::Batch(edits))
            }
            other => Err(("invalid_params", format!("unknown edit kind '{other}'"))),
        }
    }

    pub(crate) fn parse_session_edit_with_attachments(
        local_id: &str,
        val: &Value,
        default_user_id: &str,
        now_iso: &str,
    ) -> Result<(DocumentSessionEdit, Vec<AttachmentBlobProjectionRecord>), (&'static str, String)>
    {
        let mut projections = Vec::new();
        let edit =
            parse_session_edit_inner(local_id, val, default_user_id, now_iso, &mut projections)?;
        Ok((edit, projections))
    }

    pub(crate) fn parse_attribution_segments(
        params: &Value,
    ) -> Result<Option<Vec<DocumentAttributionInterval>>, (&'static str, String)> {
        let Some(raw) = params.get("attributionSegments") else {
            return Ok(None);
        };
        if raw.is_null() {
            return Ok(None);
        }
        let Some(arr) = raw.as_array() else {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "'attributionSegments' must be an array",
            ));
        };
        let mut out = Vec::with_capacity(arr.len());
        for seg in arr {
            let start = seg
                .get("startCounter")
                .and_then(Value::as_i64)
                .and_then(|n| i32::try_from(n).ok())
                .ok_or_else(|| {
                    (
                        "invalid_params",
                        "segment missing integer 'startCounter'".to_owned(),
                    )
                })?;
            let end = seg
                .get("endCounter")
                .and_then(Value::as_i64)
                .and_then(|n| i32::try_from(n).ok())
                .ok_or_else(|| {
                    (
                        "invalid_params",
                        "segment missing integer 'endCounter'".to_owned(),
                    )
                })?;
            out.push(DocumentAttributionInterval {
                peer_id: req_str(seg, "peerId")?.to_owned(),
                start_counter: start,
                end_counter: end,
                writer_user_id: req_str(seg, "writerUserId")?.to_owned(),
                writer_key_fingerprint: req_str(seg, "writerKeyFingerprint")?.to_owned(),
                authority_kind: opt_str(seg, "authorityKind")?
                    .unwrap_or("direct")
                    .to_owned(),
            });
        }
        Ok(Some(out))
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use json_parsers::{
    parse_attribution_segments, parse_commit_mode, parse_session_edit_with_attachments,
    parse_string_map,
};
