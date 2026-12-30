//! Stateful Protobuf RPC handlers for oplog-native field history, row history,
//! deleted text tombstones, and deleted row tombstones on `EngineDocumentService`.

use tearleads_engine::editing::{
    DOCUMENTS_APP_KIND, DocumentAttributionInterval, DocumentHistoryViewer, EditingError,
    OpIdAttribution, inspect_deleted_regions, inspect_deleted_rows, inspect_field_history,
    inspect_row_history,
};
use tearleads_proto::engine::v1::{
    DeletedRowTombstoneProto, DeletedTextRegionProto, DocumentOpAttribution,
    FieldHistoryEntryProto, InspectDeletedRegionsRequest, InspectDeletedRegionsResponse,
    InspectDeletedRowsRequest, InspectDeletedRowsResponse, InspectFieldHistoryRequest,
    InspectFieldHistoryResponse, InspectRowHistoryRequest, InspectRowHistoryResponse,
    RowCellChangeProto, RowHistoryEntryProto,
};

use crate::documents::commands_sessions_parse::map_editing_error;
use crate::documents::proto_documents_attribution::{
    read_runtime_document_attribution_spans, spans_to_attribution_intervals,
};
use crate::documents::proto_documents_encode::decode_opt_stop_index;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};

#[inline(never)]
#[allow(
    clippy::needless_pass_by_value,
    reason = "used as fn(EditingError) -> EngineProtoError across map_err sites for WASM size"
)]
fn map_editing_proto_err(err: EditingError) -> EngineProtoError {
    EngineProtoError::from_cmd_err(map_editing_error(&err))
}

#[inline(never)]
fn encode_op_attr(attr: OpIdAttribution) -> DocumentOpAttribution {
    DocumentOpAttribution {
        writer_user_id: attr.writer_user_id,
        writer_key_fingerprint: attr.writer_key_fingerprint,
        authority_kind: attr.authority_kind,
    }
}

#[derive(Clone, Copy)]
struct OplogTarget<'a> {
    local_id: &'a str,
    app_kind: Option<&'a str>,
    stop_index: Option<i64>,
}

struct CheckedOutOplogDoc {
    local_id: String,
    viewer: DocumentHistoryViewer,
    target_index: isize,
    segments: Vec<DocumentAttributionInterval>,
}

#[inline(never)]
fn open_oplog_doc<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    target: OplogTarget<'_>,
) -> Result<CheckedOutOplogDoc, EngineProtoError> {
    let local_id = require_non_empty(target.local_id, "localId")?;
    let app_kind =
        validate_opt_non_empty(target.app_kind, "appKind")?.unwrap_or(DOCUMENTS_APP_KIND);
    let stop_index = decode_opt_stop_index(target.stop_index, "stopIndex")?;
    let spans = read_runtime_document_attribution_spans(ctx.host, ctx.state, app_kind, local_id)
        .map_err(EngineProtoError::from_cmd_err)?;
    let segments = spans_to_attribution_intervals(&spans);
    let mut storage = HostStoragePort::new(ctx.host);
    let Some(viewer) = DocumentHistoryViewer::open_from_storage(&mut storage, app_kind, local_id)
        .map_err(map_editing_proto_err)?
    else {
        return Err(EngineProtoError::from_cmd_err((
            "not_found",
            format!("no persisted history found for document '{local_id}'"),
        )));
    };
    let latest = isize::try_from(viewer.stops().len()).unwrap_or(0) - 1;
    Ok(CheckedOutOplogDoc {
        local_id: local_id.to_owned(),
        viewer,
        target_index: stop_index.unwrap_or(latest),
        segments,
    })
}

#[inline(never)]
pub(crate) fn handle_inspect_field_history<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    req: &InspectFieldHistoryRequest,
) -> Result<InspectFieldHistoryResponse, EngineProtoError> {
    let field_key = require_non_empty(&req.field_key, "fieldKey")?;
    let mut ctx_doc = open_oplog_doc(
        ctx,
        OplogTarget {
            local_id: &req.local_id,
            app_kind: req.app_kind.as_deref(),
            stop_index: req.stop_index,
        },
    )?;
    let doc = ctx_doc
        .viewer
        .checkout_at(ctx_doc.target_index)
        .map_err(map_editing_proto_err)?;
    let entries = inspect_field_history(doc, &ctx_doc.segments, field_key)
        .map_err(map_editing_proto_err)?
        .into_iter()
        .map(|entry| FieldHistoryEntryProto {
            op_peer_id: entry.op_peer_id,
            op_counter: entry.op_counter,
            lamport: entry.lamport,
            committed_at: entry.committed_at,
            deleted: entry.deleted,
            value: entry.value,
            writer: entry.writer.map(encode_op_attr),
        })
        .collect();
    Ok(InspectFieldHistoryResponse {
        local_id: ctx_doc.local_id,
        field_key: field_key.to_owned(),
        entries,
    })
}

#[inline(never)]
pub(crate) fn handle_inspect_row_history<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    req: &InspectRowHistoryRequest,
) -> Result<InspectRowHistoryResponse, EngineProtoError> {
    let row_id = require_non_empty(&req.row_id, "rowId")?;
    let mut ctx_doc = open_oplog_doc(
        ctx,
        OplogTarget {
            local_id: &req.local_id,
            app_kind: req.app_kind.as_deref(),
            stop_index: req.stop_index,
        },
    )?;
    let doc = ctx_doc
        .viewer
        .checkout_at(ctx_doc.target_index)
        .map_err(map_editing_proto_err)?;
    let entries = inspect_row_history(doc, &ctx_doc.segments, row_id)
        .map_err(map_editing_proto_err)?
        .into_iter()
        .map(|entry| RowHistoryEntryProto {
            op_peer_id: entry.op_peer_id,
            op_counter: entry.op_counter,
            lamport: entry.lamport,
            committed_at: entry.committed_at,
            action: entry.action,
            cell_changes: entry
                .cell_changes
                .into_iter()
                .map(|c| RowCellChangeProto {
                    field_key: c.field_key,
                    deleted: c.deleted,
                    value: c.value,
                })
                .collect(),
            writer: entry.writer.map(encode_op_attr),
        })
        .collect();
    Ok(InspectRowHistoryResponse {
        local_id: ctx_doc.local_id,
        row_id: row_id.to_owned(),
        entries,
    })
}

#[inline(never)]
pub(crate) fn handle_inspect_deleted_regions<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    req: &InspectDeletedRegionsRequest,
) -> Result<InspectDeletedRegionsResponse, EngineProtoError> {
    let mut ctx_doc = open_oplog_doc(
        ctx,
        OplogTarget {
            local_id: &req.local_id,
            app_kind: req.app_kind.as_deref(),
            stop_index: req.stop_index,
        },
    )?;
    let doc = ctx_doc
        .viewer
        .checkout_at(ctx_doc.target_index)
        .map_err(map_editing_proto_err)?;
    let regions = inspect_deleted_regions(doc, &ctx_doc.segments)
        .map_err(map_editing_proto_err)?
        .into_iter()
        .map(|r| DeletedTextRegionProto {
            text: r.text,
            author_peer_id: r.author_peer_id,
            author_start_counter: r.author_start_counter,
            author_end_counter: r.author_end_counter,
            author: r.author.map(encode_op_attr),
            deleter_peer_id: r.deleter_peer_id,
            deleter_counter: r.deleter_counter,
            deleter_committed_at: r.deleter_committed_at,
            deleter: r.deleter.map(encode_op_attr),
        })
        .collect();
    Ok(InspectDeletedRegionsResponse {
        local_id: ctx_doc.local_id,
        regions,
    })
}

#[inline(never)]
pub(crate) fn handle_inspect_deleted_rows<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    req: &InspectDeletedRowsRequest,
) -> Result<InspectDeletedRowsResponse, EngineProtoError> {
    let mut ctx_doc = open_oplog_doc(
        ctx,
        OplogTarget {
            local_id: &req.local_id,
            app_kind: req.app_kind.as_deref(),
            stop_index: req.stop_index,
        },
    )?;
    let doc = ctx_doc
        .viewer
        .checkout_at(ctx_doc.target_index)
        .map_err(map_editing_proto_err)?;
    let rows = inspect_deleted_rows(doc, &ctx_doc.segments)
        .map_err(map_editing_proto_err)?
        .into_iter()
        .map(|r| DeletedRowTombstoneProto {
            row_id: r.row_id,
            fields: r.fields.into_iter().collect(),
            created_by: r.created_by.map(encode_op_attr),
            deleted_by: r.deleted_by.map(encode_op_attr),
            delete_peer_id: r.delete_peer_id,
            delete_counter: r.delete_counter,
            deleted_at: r.deleted_at,
        })
        .collect();
    Ok(InspectDeletedRowsResponse {
        local_id: ctx_doc.local_id,
        rows,
    })
}
