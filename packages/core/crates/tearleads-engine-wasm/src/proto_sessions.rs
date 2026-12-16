//! Stateful Protobuf handler implementation for `EngineDocumentSessionService`.

use std::collections::BTreeMap;

use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
use tearleads_core::canonical::StringMap;
use tearleads_engine::crdt::document_shape::{DocumentAttachment, DocumentRowAttribution};
use tearleads_engine::editing::{
    DOCUMENTS_APP_KIND, DocumentSessionCommitMode, DocumentSessionEdit, TextSpliceEncoding,
};
use tearleads_proto::engine::v1::{
    ApplyDocumentSessionEditRequest, ApplyDocumentSessionEditResponse, CloseDocumentSessionRequest,
    CloseDocumentSessionResponse, DocumentAttachmentEditInput, DocumentHistoryVersionEntry,
    DocumentSessionAction, DocumentSessionCommitMode as ProtoCommitMode,
    DocumentSessionEdit as ProtoSessionEdit, EngineDocumentSessionServiceHandler,
    InspectDocumentHistoryRequest, InspectDocumentHistoryResponse, OpenDocumentSessionRequest,
    OpenDocumentSessionResponse, TextSpliceEncoding as ProtoSpliceEncoding,
    apply_document_session_edit_request, document_session_edit,
};
use tearleads_viewmodels::slice::SliceId;

use crate::commands_sessions::{
    ApplySessionEditCoreInput, OpenDocumentSessionCoreInput, SessionActionKind,
    apply_session_action_core, apply_session_edit_core, close_document_session_core,
    open_document_session_core,
};
use crate::commands_sessions_history::{InspectHistoryCoreInput, inspect_document_history_core};
use crate::host_bridge::{EngineHostCallbacks, format_epoch_ms_iso};
use crate::proto_containers_recovery::usize_to_u64;
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};
use crate::proto_documents_encode::{
    decode_attribution_intervals, decode_opt_stop_index, encode_blame_report_proto,
    encode_founding_update_proto, encode_history_change_proto, encode_history_stop_proto,
    encode_history_view_proto, encode_session_snapshot_proto, extract_blob_override,
};
use crate::slice_dirty::dirty_slices_for_document_write;

const MAX_EDIT_BATCH_DEPTH: usize = 32;

fn decode_attachment_edit_input(
    local_id: &str,
    att: &DocumentAttachmentEditInput,
    now_iso: &str,
) -> Result<(DocumentAttachment, Option<AttachmentBlobProjectionRecord>), EngineProtoError> {
    let slot_id = require_non_empty(&att.slot_id, "slotId")?.to_owned();
    let name = require_non_empty(&att.name, "name")?.to_owned();
    let content_sha256 = require_non_empty(&att.content_sha256, "contentSha256")?.to_owned();
    let mime_type =
        validate_opt_non_empty(att.mime_type.as_deref(), "mimeType")?.map(str::to_owned);
    let projection = if let Some(storage_key) =
        validate_opt_non_empty(att.storage_key.as_deref(), "storageKey")?
    {
        let blob_id = validate_opt_non_empty(att.blob_id.as_deref(), "blobId")?.map(str::to_owned);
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

fn decode_u64_usize(value: u64, field: &str) -> Result<usize, EngineProtoError> {
    usize::try_from(value)
        .map_err(|_| EngineProtoError::invalid_argument(format!("'{field}' out of range")))
}

fn decode_splice_encoding(raw: i32) -> Result<TextSpliceEncoding, EngineProtoError> {
    match ProtoSpliceEncoding::try_from(raw) {
        Ok(ProtoSpliceEncoding::Unspecified | ProtoSpliceEncoding::Unicode) => {
            Ok(TextSpliceEncoding::Unicode)
        }
        Ok(ProtoSpliceEncoding::Utf16) => Ok(TextSpliceEncoding::Utf16),
        Err(_) => Err(EngineProtoError::invalid_argument(format!(
            "unknown splice encoding '{raw}'"
        ))),
    }
}

fn decode_commit_mode(raw: i32) -> Result<DocumentSessionCommitMode, EngineProtoError> {
    match ProtoCommitMode::try_from(raw) {
        Ok(ProtoCommitMode::Unspecified | ProtoCommitMode::Immediate) => {
            Ok(DocumentSessionCommitMode::Immediate)
        }
        Ok(ProtoCommitMode::DeferRemoteSync) => Ok(DocumentSessionCommitMode::DeferRemoteSync),
        Ok(ProtoCommitMode::StageOnly) => Ok(DocumentSessionCommitMode::StageOnly),
        Err(_) => Err(EngineProtoError::invalid_argument(format!(
            "unknown commitMode '{raw}'"
        ))),
    }
}

fn decode_upsert_row_edit(
    e: &tearleads_proto::engine::v1::UpsertRowSessionEdit,
    default_user_id: &str,
    now_iso: &str,
) -> Result<DocumentSessionEdit, EngineProtoError> {
    let row_id = require_non_empty(&e.row_id, "rowId")?.to_owned();
    let fields: BTreeMap<String, String> = e
        .fields
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let user_id = validate_opt_non_empty(e.user_id.as_deref(), "userId")?
        .unwrap_or(default_user_id)
        .to_owned();
    let at = validate_opt_non_empty(e.at.as_deref(), "at")?
        .unwrap_or(now_iso)
        .to_owned();
    Ok(DocumentSessionEdit::UpsertRow {
        row_id,
        fields,
        replace_all_fields: e.replace_all_fields,
        attribution: DocumentRowAttribution { user_id, at },
    })
}

fn decode_add_attachments_edit(
    local_id: &str,
    e: &tearleads_proto::engine::v1::AddAttachmentsSessionEdit,
    now_iso: &str,
    projections: &mut Vec<AttachmentBlobProjectionRecord>,
) -> Result<DocumentSessionEdit, EngineProtoError> {
    let mut attachments = Vec::with_capacity(e.attachments.len());
    for item in &e.attachments {
        let (att, proj) = decode_attachment_edit_input(local_id, item, now_iso)?;
        if let Some(record) = proj {
            projections.push(record);
        }
        attachments.push(att);
    }
    Ok(DocumentSessionEdit::AddAttachments {
        attachments,
        settle_deferred_initial_update: e.settle_deferred_initial_update,
    })
}

fn decode_session_edit_inner(
    local_id: &str,
    proto: &ProtoSessionEdit,
    default_user_id: &str,
    now_iso: &str,
    projections: &mut Vec<AttachmentBlobProjectionRecord>,
    depth: usize,
) -> Result<DocumentSessionEdit, EngineProtoError> {
    if depth > MAX_EDIT_BATCH_DEPTH {
        return Err(EngineProtoError::invalid_argument(
            "nested session edit batch exceeds maximum depth",
        ));
    }
    let Some(edit) = proto.edit.as_ref() else {
        return Err(EngineProtoError::invalid_argument(
            "missing required 'edit' payload",
        ));
    };
    match edit {
        document_session_edit::Edit::SetText(e) => Ok(DocumentSessionEdit::SetText {
            text: e.text.clone(),
        }),
        document_session_edit::Edit::SpliceText(e) => Ok(DocumentSessionEdit::SpliceText {
            pos: decode_u64_usize(e.pos, "pos")?,
            delete_len: decode_u64_usize(e.delete_len, "deleteLen")?,
            insert: e.insert.clone(),
            encoding: decode_splice_encoding(e.encoding)?,
        }),
        document_session_edit::Edit::SetField(e) => Ok(DocumentSessionEdit::SetField {
            key: require_non_empty(&e.key, "key")?.to_owned(),
            value: e.value.clone(),
        }),
        document_session_edit::Edit::PatchFields(e) => {
            let mut patch = StringMap::new();
            for (k, v) in &e.patch {
                let _ = patch.insert(k.clone(), v.value.clone());
            }
            Ok(DocumentSessionEdit::PatchFields { patch })
        }
        document_session_edit::Edit::SetIcon(e) => Ok(DocumentSessionEdit::SetIcon {
            icon: validate_opt_non_empty(e.icon.as_deref(), "icon")?.map(str::to_owned),
        }),
        document_session_edit::Edit::UpsertRow(e) => {
            decode_upsert_row_edit(e, default_user_id, now_iso)
        }
        document_session_edit::Edit::DeleteRow(e) => Ok(DocumentSessionEdit::DeleteRow {
            row_id: require_non_empty(&e.row_id, "rowId")?.to_owned(),
        }),
        document_session_edit::Edit::AddAttachments(e) => {
            decode_add_attachments_edit(local_id, e, now_iso, projections)
        }
        document_session_edit::Edit::ReplaceAttachment(e) => {
            let raw = e.attachment.as_ref().ok_or_else(|| {
                EngineProtoError::invalid_argument("replaceAttachment requires 'attachment' object")
            })?;
            let (attachment, proj) = decode_attachment_edit_input(local_id, raw, now_iso)?;
            if let Some(record) = proj {
                projections.push(record);
            }
            Ok(DocumentSessionEdit::ReplaceAttachment {
                attachment,
                settle_deferred_initial_update: e.settle_deferred_initial_update,
            })
        }
        document_session_edit::Edit::RemoveAttachments(e) => {
            Ok(DocumentSessionEdit::RemoveAttachments {
                slot_ids: e.slot_ids.clone(),
            })
        }
        document_session_edit::Edit::Batch(e) => {
            let mut edits = Vec::with_capacity(e.edits.len());
            for item in &e.edits {
                edits.push(decode_session_edit_inner(
                    local_id,
                    item,
                    default_user_id,
                    now_iso,
                    projections,
                    depth + 1,
                )?);
            }
            Ok(DocumentSessionEdit::Batch(edits))
        }
    }
}

impl<H: EngineHostCallbacks> EngineDocumentSessionServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn open_document_session(
        &mut self,
        request: OpenDocumentSessionRequest,
    ) -> Result<OpenDocumentSessionResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let runtime_seed = require_non_empty(&request.runtime_peer_seed, "runtimePeerSeed")?;
        let user_id = validate_opt_non_empty(request.user_id.as_deref(), "userId")?;
        let app_kind = validate_opt_non_empty(request.app_kind.as_deref(), "appKind")?
            .unwrap_or(DOCUMENTS_APP_KIND);
        let document_id = validate_opt_non_empty(request.document_id.as_deref(), "documentId")?
            .map(str::to_owned);
        let container_id = validate_opt_non_empty(request.container_id.as_deref(), "containerId")?
            .map(str::to_owned);
        let organization_id =
            validate_opt_non_empty(request.organization_id.as_deref(), "organizationId")?
                .map(str::to_owned);
        let document_kind =
            validate_opt_non_empty(request.document_kind.as_deref(), "documentKind")?;
        let effective_access_level = validate_opt_non_empty(
            request.effective_access_level.as_deref(),
            "effectiveAccessLevel",
        )?;
        let initial_icon = validate_opt_non_empty(request.initial_icon.as_deref(), "initialIcon")?
            .map(str::to_owned);
        let initial_seed_tag =
            validate_opt_non_empty(request.initial_seed_tag.as_deref(), "initialSeedTag")?
                .map(str::to_owned);
        let initial_fields: BTreeMap<String, String> = request
            .initial_fields
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();

        let out = open_document_session_core(
            self.host,
            self.state,
            OpenDocumentSessionCoreInput {
                local_id,
                runtime_seed,
                user_id,
                app_kind,
                document_id,
                container_id,
                organization_id,
                document_kind,
                effective_access_level,
                create_if_missing: request.create_if_missing,
                defer_initial_update: request.defer_initial_update,
                initial_text: request.initial_text.clone(),
                initial_fields,
                initial_icon,
                initial_seed_tag,
            },
        )
        .map_err(EngineProtoError::from_cmd_err)?;

        if out.created {
            let dirty = dirty_slices_for_document_write(
                Some(&out.snapshot.document_kind),
                out.snapshot.slice_changes.calendar,
                out.snapshot.slice_changes.contact,
            );
            self.state.bump_slices(&dirty);
        }

        Ok(OpenDocumentSessionResponse {
            snapshot: Some(encode_session_snapshot_proto(
                out.snapshot,
                &out.storage_keys,
                Some(out.created),
                None,
            )),
        })
    }

    fn apply_document_session_edit(
        &mut self,
        request: ApplyDocumentSessionEditRequest,
    ) -> Result<ApplyDocumentSessionEditResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let out = match request.operation.as_ref() {
            Some(apply_document_session_edit_request::Operation::Action(raw)) => {
                let action = match DocumentSessionAction::try_from(*raw) {
                    Ok(DocumentSessionAction::Flush) => SessionActionKind::Flush,
                    Ok(DocumentSessionAction::SettleDeferredInitialUpdate) => {
                        SessionActionKind::SettleDeferredInitialUpdate
                    }
                    Ok(DocumentSessionAction::MarkRelinkedElsewhere) => {
                        SessionActionKind::MarkRelinkedElsewhere
                    }
                    _ => {
                        return Err(EngineProtoError::invalid_argument(format!(
                            "unknown session action '{raw}'"
                        )));
                    }
                };
                apply_session_action_core(self.host, self.state, local_id, action)
                    .map_err(EngineProtoError::from_cmd_err)?
            }
            Some(apply_document_session_edit_request::Operation::EditOperation(op)) => {
                let now_iso = format_epoch_ms_iso(self.host.now_ms());
                let default_user_id =
                    validate_opt_non_empty(op.user_id.as_deref(), "userId")?.unwrap_or("local");
                let commit_mode = decode_commit_mode(op.commit_mode)?;
                let raw_edit = op.edit.as_ref().ok_or_else(|| {
                    EngineProtoError::invalid_argument("missing required 'edit' object")
                })?;
                let mut projections = Vec::new();
                let edit = decode_session_edit_inner(
                    local_id,
                    raw_edit,
                    default_user_id,
                    &now_iso,
                    &mut projections,
                    0,
                )?;
                apply_session_edit_core(
                    self.host,
                    self.state,
                    &ApplySessionEditCoreInput {
                        local_id,
                        edit: &edit,
                        attachment_projections: &projections,
                        commit_mode,
                        encryption: extract_blob_override(request.encryption.as_ref()),
                        now_iso: &now_iso,
                    },
                )
                .map_err(EngineProtoError::from_cmd_err)?
            }
            None => {
                return Err(EngineProtoError::invalid_argument(
                    "applyDocumentSessionEdit requires either 'action' or 'editOperation'",
                ));
            }
        };

        if out.persisted {
            let dirty = dirty_slices_for_document_write(
                Some(&out.snapshot.document_kind),
                out.snapshot.slice_changes.calendar,
                out.snapshot.slice_changes.contact,
            );
            self.state.bump_slices(&dirty);
        } else {
            self.state.bump_slices(&[SliceId::DocumentSession]);
        }

        Ok(ApplyDocumentSessionEditResponse {
            snapshot: Some(encode_session_snapshot_proto(
                out.snapshot,
                &out.storage_keys,
                None,
                Some(out.persisted),
            )),
        })
    }

    fn close_document_session(
        &mut self,
        request: CloseDocumentSessionRequest,
    ) -> Result<CloseDocumentSessionResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let out = close_document_session_core(self.state, local_id, request.discard_unsaved)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(CloseDocumentSessionResponse {
            local_id: local_id.to_owned(),
            closed: out.closed,
            discarded_unsaved_edits: out.discarded_unsaved_edits,
        })
    }

    fn inspect_document_history(
        &mut self,
        request: InspectDocumentHistoryRequest,
    ) -> Result<InspectDocumentHistoryResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let app_kind = validate_opt_non_empty(request.app_kind.as_deref(), "appKind")?
            .unwrap_or(DOCUMENTS_APP_KIND);
        let stop_index = decode_opt_stop_index(request.stop_index, "stopIndex")?;
        let segments = decode_attribution_intervals(&request.attribution_segments)?;
        let include_blame = request.include_blame.unwrap_or(!segments.is_empty());

        let out = inspect_document_history_core(
            self.host,
            &InspectHistoryCoreInput {
                local_id,
                app_kind,
                snapshot_bytes: request.snapshot_bytes.as_deref(),
                stop_index,
                include_diff: request.include_diff,
                include_founding: request.include_founding_update,
                include_blame,
                segments: (!segments.is_empty()).then_some(segments.as_slice()),
            },
        )
        .map_err(EngineProtoError::from_cmd_err)?;

        Ok(InspectDocumentHistoryResponse {
            local_id: local_id.to_owned(),
            stop_count: usize_to_u64(out.stop_count),
            stops: out.stops.iter().map(encode_history_stop_proto).collect(),
            head_version: out
                .head_version
                .into_iter()
                .map(|entry| DocumentHistoryVersionEntry {
                    peer_id: entry.peer_id.to_string(),
                    counter: entry.counter,
                })
                .collect(),
            view: out.view.map(encode_history_view_proto),
            diff: out.diff.map(encode_history_change_proto),
            founding_update: out.founding_update.map(encode_founding_update_proto),
            blame: out.blame.map(encode_blame_report_proto),
        })
    }
}
