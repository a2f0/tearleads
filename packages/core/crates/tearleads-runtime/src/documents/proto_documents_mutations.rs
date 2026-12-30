//! Mutation handlers (`SaveDocument`, `PurgeDocument`, `RelinkDocument`,
//! `RestoreDocumentContent`) for `EngineDocumentService`.

use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
use tearleads_core::canonical::StringMap;
use tearleads_engine::crdt::document_shape::DocumentAttachment;
use tearleads_engine::editing::{
    RestoreDocumentPayload, RestoreDocumentRow, RestoreDocumentSource,
};
use tearleads_engine::materializer::DocumentMaterializationSummary;
use tearleads_proto::engine::v1::{
    LocalPurgeDocumentResult, PurgeDocumentRequest, PurgeDocumentResponse, RelinkDocumentRequest,
    RelinkDocumentResponse, RestoreDocumentContentRequest, RestoreDocumentContentResponse,
    RestoreDocumentPayload as ProtoRestoreDocumentPayload, SaveDocumentRequest,
    SaveDocumentResponse, purge_document_response, restore_document_content_request,
};
use tearleads_viewmodels::slice::SliceId;

use crate::containers::commands_document_purge::{PurgeDocumentOutcome, purge_document_core};
use crate::containers::proto_containers_mutations::{
    DELETE_PURGE_SLICES, bump_delete_purge_slices,
};
use crate::containers::proto_containers_recovery::{
    reconcile_editing_sessions_refresh, usize_to_u64,
};
use crate::documents::commands_doc_relink_restore::{
    RelinkDocumentCoreInput, relink_document_core, restore_document_content_core,
};
use crate::documents::commands_documents::{SaveDocumentCoreInput, save_document_core};
use crate::documents::proto_documents_encode::{
    RawAttachmentInput, decode_attachment_input_parts, extract_blob_override,
};
use crate::host_bridge::{EngineHostCallbacks, format_epoch_ms_iso};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};
use crate::slice_dirty::dirty_slices_for_document_write;
use crate::sync::proto_sync_status::encode_sync_status_proto;

const RELINK_DOCUMENT_SLICES: &[SliceId] = &[
    SliceId::Explorer,
    SliceId::DocumentSession,
    SliceId::Calendar,
    SliceId::Favorites,
    SliceId::Contacts,
    SliceId::SyncQueues,
    SliceId::SystemMonitor,
];

fn validate_non_empty_list(list: &[String], field: &str) -> Result<(), EngineProtoError> {
    for item in list {
        if item.is_empty() {
            return Err(EngineProtoError::invalid_argument(format!(
                "every entry in '{field}' must be a non-empty string"
            )));
        }
    }
    Ok(())
}

type DecodedSaveAttachments = (Vec<DocumentAttachment>, Vec<AttachmentBlobProjectionRecord>);

fn decode_save_attachments(
    local_id: &str,
    items: &[tearleads_proto::engine::v1::DocumentAttachmentInput],
    now_iso: &str,
) -> Result<DecodedSaveAttachments, EngineProtoError> {
    let mut attachments = Vec::with_capacity(items.len());
    let mut attachments_meta = Vec::new();
    for att in items {
        let (doc_att, proj) = decode_attachment_input_parts(
            local_id,
            &RawAttachmentInput {
                slot_id: &att.slot_id,
                storage_key: att.storage_key.as_deref(),
                blob_id: att.blob_id.as_deref(),
                name: &att.name,
                mime_type: att.mime_type.as_deref(),
                byte_length: att.byte_length,
                content_sha256: &att.content_sha256,
            },
            now_iso,
        )?;
        if let Some(record) = proj {
            attachments_meta.push(record);
        }
        attachments.push(doc_att);
    }
    Ok((attachments, attachments_meta))
}

pub(crate) fn handle_save_document<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &SaveDocumentRequest,
) -> Result<SaveDocumentResponse, EngineProtoError> {
    let local_id = require_non_empty(&request.local_id, "localId")?;
    let runtime_seed = require_non_empty(&request.runtime_peer_seed, "runtimePeerSeed")?;
    let user_id = validate_opt_non_empty(request.user_id.as_deref(), "userId")?;
    let document_id = validate_opt_non_empty(request.document_id.as_deref(), "documentId")?;
    let container_id = validate_opt_non_empty(request.container_id.as_deref(), "containerId")?;
    let organization_id =
        validate_opt_non_empty(request.organization_id.as_deref(), "organizationId")?;
    let document_kind =
        validate_opt_non_empty(request.document_kind.as_deref(), "documentKind")?.unwrap_or("note");
    let icon = validate_opt_non_empty(request.icon.as_deref(), "icon")?;
    let effective_access_level = validate_opt_non_empty(
        request.effective_access_level.as_deref(),
        "effectiveAccessLevel",
    )?;
    let now_iso = format_epoch_ms_iso(ctx.host.now_ms());

    let mut fields = StringMap::new();
    for (k, v) in &request.fields {
        let _ = fields.insert(k.clone(), v.value.clone());
    }
    let mut rows = Vec::with_capacity(request.rows.len());
    for row in &request.rows {
        let row_id = require_non_empty(&row.id, "id")?.to_owned();
        let cells: StringMap<String> =
            StringMap::from_pairs(row.fields.iter().map(|(k, v)| (k.clone(), v.clone())));
        rows.push((row_id, cells));
    }
    let (attachments, attachments_meta) =
        decode_save_attachments(local_id, &request.attachments, &now_iso)?;

    let (update_id, summary) = save_document_core(
        ctx.host,
        ctx.state,
        &SaveDocumentCoreInput {
            local_id,
            runtime_seed,
            user_id,
            document_id,
            container_id,
            organization_id,
            document_kind,
            icon,
            effective_access_level,
            text: request.text.as_deref(),
            fields: (!fields.is_empty()).then_some(&fields),
            rows: &rows,
            attachments: &attachments,
            attachments_meta: &attachments_meta,
            encryption: extract_blob_override(request.encryption.as_ref()),
        },
    )
    .map_err(EngineProtoError::from_cmd_err)?;

    Ok(finish_save(ctx, local_id, update_id, summary))
}

/// Tells the views of a saved document, and the caller what was saved.
pub(crate) fn finish_save<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    local_id: &str,
    update_id: String,
    summary: DocumentMaterializationSummary,
) -> SaveDocumentResponse {
    let _ = ctx.state.editing_sessions.close_session(local_id);
    let dirty = dirty_slices_for_document_write(
        Some(&summary.document_kind),
        summary.slice_changes.calendar || summary.calendar_item_count > 0,
        summary.slice_changes.contact || summary.contact_projected,
    );
    ctx.state.bump_slices(&dirty);

    SaveDocumentResponse {
        local_id: local_id.to_owned(),
        document_kind: summary.document_kind,
        title: summary.title,
        snapshot_end_version: summary.snapshot_end_version,
        queued_update_id: update_id,
        search_indexed: summary.search_indexed,
        calendar_item_count: usize_to_u64(summary.calendar_item_count),
        calendar_changed: summary.slice_changes.calendar,
        contact_projected: summary.contact_projected,
        contact_changed: summary.slice_changes.contact,
    }
}

pub(crate) fn handle_purge_document<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &PurgeDocumentRequest,
) -> Result<PurgeDocumentResponse, EngineProtoError> {
    let local_id = require_non_empty(&request.local_id, "localId")?;
    let document_id = validate_opt_non_empty(request.document_id.as_deref(), "documentId")?;
    let expected_container_id = validate_opt_non_empty(
        request.expected_container_id.as_deref(),
        "expectedContainerId",
    )?;
    let expected_trash_id =
        validate_opt_non_empty(request.expected_trash_id.as_deref(), "expectedTrashId")?;
    let outcome = purge_document_core(
        ctx.host,
        ctx.state,
        local_id,
        document_id,
        expected_container_id,
        expected_trash_id,
    )
    .map_err(EngineProtoError::from_cmd_err)?;
    let _ = reconcile_editing_sessions_refresh(ctx);
    match outcome {
        PurgeDocumentOutcome::Local {
            deleted,
            document_id,
            purged_at,
        } => {
            ctx.state.bump_slices(DELETE_PURGE_SLICES);
            Ok(PurgeDocumentResponse {
                outcome: Some(purge_document_response::Outcome::Local(
                    LocalPurgeDocumentResult {
                        deleted,
                        document_id,
                        purged_at,
                        reclaimed_blob_storage_keys: Vec::new(),
                    },
                )),
            })
        }
        PurgeDocumentOutcome::Remote { effects, workflow } => {
            bump_delete_purge_slices(ctx.state, &effects);
            let sync_status = ctx
                .state
                .sync
                .as_ref()
                .map(|rt| encode_sync_status_proto(rt, &effects, workflow.as_ref()))
                .ok_or_else(|| {
                    EngineProtoError::from_cmd_err((
                        "sync_not_initialized",
                        "sync runtime missing after starting remote purgeDocument".to_owned(),
                    ))
                })?;
            Ok(PurgeDocumentResponse {
                outcome: Some(purge_document_response::Outcome::RemoteSyncStatus(
                    sync_status,
                )),
            })
        }
    }
}

pub(crate) fn handle_relink_document<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &RelinkDocumentRequest,
) -> Result<RelinkDocumentResponse, EngineProtoError> {
    let local_id = validate_opt_non_empty(request.local_id.as_deref(), "localId")?;
    let document_id = validate_opt_non_empty(request.document_id.as_deref(), "documentId")?;
    let target_container_id =
        validate_opt_non_empty(request.target_container_id.as_deref(), "targetContainerId")?;
    let source_container_id =
        validate_opt_non_empty(request.source_container_id.as_deref(), "sourceContainerId")?;
    validate_non_empty_list(&request.add_container_ids, "addContainerIds")?;
    validate_non_empty_list(&request.remove_container_ids, "removeContainerIds")?;

    let res = relink_document_core(
        ctx.host,
        ctx.state,
        &RelinkDocumentCoreInput {
            local_id,
            document_id,
            target_container_id,
            source_container_id,
            add_container_ids: &request.add_container_ids,
            remove_container_ids: &request.remove_container_ids,
            replace_linked_containers: request.replace_linked_containers,
        },
    )
    .map_err(EngineProtoError::from_cmd_err)?;

    let _ = reconcile_editing_sessions_refresh(ctx);
    ctx.state.bump_slices(RELINK_DOCUMENT_SLICES);

    Ok(RelinkDocumentResponse {
        local_id: res.local_id,
        document_id: res.document_id,
        primary_container_id: res.primary_container_id,
        linked_container_ids: res.linked_container_ids,
        changed: res.changed,
        intent_enqueued: res.intent_enqueued,
    })
}

fn decode_restore_payload(
    payload: &ProtoRestoreDocumentPayload,
) -> Result<RestoreDocumentPayload, EngineProtoError> {
    let structured_fields: StringMap<String> = StringMap::from_pairs(
        payload
            .structured_fields
            .iter()
            .map(|(k, v)| (k.clone(), v.clone())),
    );
    let mut rows = Vec::with_capacity(payload.rows.len());
    for row in &payload.rows {
        let id = require_non_empty(&row.id, "id")?.to_owned();
        let fields = StringMap::from_pairs(row.fields.iter().map(|(k, v)| (k.clone(), v.clone())));
        rows.push(RestoreDocumentRow { id, fields });
    }
    let icon = payload.icon_update.as_ref().map(|upd| {
        upd.icon
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
    });
    let attachments = if let Some(ref list) = payload.attachments_list {
        let mut parsed = Vec::with_capacity(list.attachments.len());
        for att in &list.attachments {
            let slot_id = require_non_empty(&att.slot_id, "slotId")?.to_owned();
            let content_sha256 =
                require_non_empty(&att.content_sha256, "contentSha256")?.to_owned();
            let name = require_non_empty(&att.name, "name")?.to_owned();
            let mime_type =
                validate_opt_non_empty(att.mime_type.as_deref(), "mimeType")?.map(str::to_owned);
            parsed.push(DocumentAttachment {
                slot_id,
                content_sha256,
                name,
                byte_length: att.byte_length,
                mime_type,
            });
        }
        Some(parsed)
    } else {
        None
    };
    Ok(RestoreDocumentPayload {
        text: payload.text.clone(),
        structured_fields,
        rows,
        icon,
        attachments,
    })
}

pub(crate) fn handle_restore_document_content<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &RestoreDocumentContentRequest,
) -> Result<RestoreDocumentContentResponse, EngineProtoError> {
    let local_id = require_non_empty(&request.local_id, "localId")?;
    let runtime_seed = require_non_empty(&request.runtime_peer_seed, "runtimePeerSeed")?;
    let user_id = validate_opt_non_empty(request.user_id.as_deref(), "userId")?;
    let author_user_id = validate_opt_non_empty(request.author_user_id.as_deref(), "authorUserId")?;
    let source = match request.source.as_ref() {
        Some(restore_document_content_request::Source::StopIndex(idx)) => {
            let stop_index = isize::try_from(*idx)
                .map_err(|_| EngineProtoError::invalid_argument("'stopIndex' out of range"))?;
            RestoreDocumentSource::HistoryStop { stop_index }
        }
        Some(restore_document_content_request::Source::Content(payload)) => {
            RestoreDocumentSource::Explicit(decode_restore_payload(payload)?)
        }
        None => {
            return Err(EngineProtoError::invalid_argument(
                "restoreDocumentContent requires exactly one of 'stopIndex' or 'content'",
            ));
        }
    };

    let res = restore_document_content_core(
        ctx.host,
        ctx.state,
        local_id,
        runtime_seed,
        user_id,
        author_user_id,
        source,
    )
    .map_err(EngineProtoError::from_cmd_err)?;

    let session_closed = ctx.state.editing_sessions.close_session(local_id);
    if res.changed {
        let dirty = dirty_slices_for_document_write(
            None,
            res.slice_changes.calendar,
            res.slice_changes.contact,
        );
        ctx.state.bump_slices(&dirty);
    } else if session_closed {
        ctx.state.bump_slices(&[SliceId::DocumentSession]);
    }

    Ok(RestoreDocumentContentResponse {
        local_id: res.local_id,
        document_id: res.document_id,
        changed: res.changed,
        queued_update_id: res.queued_update_id,
        version_vector: res.version_vector,
        contact_changed: res.slice_changes.contact,
        calendar_changed: res.slice_changes.calendar,
    })
}
