//! Stateful Protobuf RPC handlers for oplog-native field history, row history,
//! deleted text tombstones, and deleted row tombstones on `EngineDocumentService`.

use loro::LoroDoc;
use tearleads_engine::editing::{
    DocumentAttributionInterval, DocumentHistoryViewer, EditingError, OpIdAttribution,
    inspect_deleted_regions, inspect_deleted_rows, inspect_field_history, inspect_row_history,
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
use crate::documents::proto_documents_encode::{decode_document_key, decode_opt_stop_index};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{EngineDispatchCtx, EngineProtoError, require_non_empty};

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

/// A document's op log, and the stop of its history a request names.
struct OpenedOplog {
    viewer: DocumentHistoryViewer,
    target_index: isize,
    segments: Vec<DocumentAttributionInterval>,
}

#[inline(never)]
fn open_oplog_doc<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    local_id: &str,
    app_kind: Option<&str>,
    stop_index: Option<i64>,
) -> Result<OpenedOplog, EngineProtoError> {
    let (local_id, app_kind) = decode_document_key(local_id, app_kind)?;
    let stop_index = decode_opt_stop_index(stop_index, "stopIndex")?;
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
    Ok(OpenedOplog {
        viewer,
        target_index: stop_index.unwrap_or(latest),
        segments,
    })
}

/// What `inspect` finds in the log of the document that a request names, as of the stop it
/// names.
fn inspect_oplog<H: EngineHostCallbacks, Found, Encoded>(
    ctx: &EngineDispatchCtx<'_, H>,
    local_id: &str,
    app_kind: Option<&str>,
    stop_index: Option<i64>,
    inspect: impl FnOnce(&LoroDoc, &[DocumentAttributionInterval]) -> Result<Vec<Found>, EditingError>,
    encode: impl FnMut(Found) -> Encoded,
) -> Result<Vec<Encoded>, EngineProtoError> {
    let mut oplog = open_oplog_doc(ctx, local_id, app_kind, stop_index)?;
    let doc = oplog
        .viewer
        .checkout_at(oplog.target_index)
        .map_err(map_editing_proto_err)?;
    let found = inspect(doc, &oplog.segments).map_err(map_editing_proto_err)?;
    Ok(found.into_iter().map(encode).collect())
}

#[inline(never)]
pub(crate) fn handle_inspect_field_history<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    req: &InspectFieldHistoryRequest,
) -> Result<InspectFieldHistoryResponse, EngineProtoError> {
    let field_key = require_non_empty(&req.field_key, "fieldKey")?;
    let entries = inspect_oplog(
        ctx,
        &req.local_id,
        req.app_kind.as_deref(),
        req.stop_index,
        |doc, segments| inspect_field_history(doc, segments, field_key),
        |entry| FieldHistoryEntryProto {
            op_peer_id: entry.op_peer_id,
            op_counter: entry.op_counter,
            lamport: entry.lamport,
            committed_at: entry.committed_at,
            deleted: entry.deleted,
            value: entry.value,
            writer: entry.writer.map(encode_op_attr),
        },
    )?;
    Ok(InspectFieldHistoryResponse {
        local_id: req.local_id.clone(),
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
    let entries = inspect_oplog(
        ctx,
        &req.local_id,
        req.app_kind.as_deref(),
        req.stop_index,
        |doc, segments| inspect_row_history(doc, segments, row_id),
        |entry| RowHistoryEntryProto {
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
        },
    )?;
    Ok(InspectRowHistoryResponse {
        local_id: req.local_id.clone(),
        row_id: row_id.to_owned(),
        entries,
    })
}

#[inline(never)]
pub(crate) fn handle_inspect_deleted_regions<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    req: &InspectDeletedRegionsRequest,
) -> Result<InspectDeletedRegionsResponse, EngineProtoError> {
    let regions = inspect_oplog(
        ctx,
        &req.local_id,
        req.app_kind.as_deref(),
        req.stop_index,
        inspect_deleted_regions,
        |r| DeletedTextRegionProto {
            text: r.text,
            author_peer_id: r.author_peer_id,
            author_start_counter: r.author_start_counter,
            author_end_counter: r.author_end_counter,
            author: r.author.map(encode_op_attr),
            deleter_peer_id: r.deleter_peer_id,
            deleter_counter: r.deleter_counter,
            deleter_committed_at: r.deleter_committed_at,
            deleter: r.deleter.map(encode_op_attr),
        },
    )?;
    Ok(InspectDeletedRegionsResponse {
        local_id: req.local_id.clone(),
        regions,
    })
}

#[inline(never)]
pub(crate) fn handle_inspect_deleted_rows<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    req: &InspectDeletedRowsRequest,
) -> Result<InspectDeletedRowsResponse, EngineProtoError> {
    let rows = inspect_oplog(
        ctx,
        &req.local_id,
        req.app_kind.as_deref(),
        req.stop_index,
        inspect_deleted_rows,
        |r| DeletedRowTombstoneProto {
            row_id: r.row_id,
            fields: r.fields.into_iter().collect(),
            created_by: r.created_by.map(encode_op_attr),
            deleted_by: r.deleted_by.map(encode_op_attr),
            delete_peer_id: r.delete_peer_id,
            delete_counter: r.delete_counter,
            deleted_at: r.deleted_at,
        },
    )?;
    Ok(InspectDeletedRowsResponse {
        local_id: req.local_id.clone(),
        rows,
    })
}
