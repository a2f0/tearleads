//! Stateful Protobuf handler implementation for `EngineDocumentService`.

use tearleads_client::repos::history::list_history_tail_updates_bounded;
use tearleads_client::repos::tombstone_holds::list_shown_document_container_links;
use tearleads_engine::editing::{DEFAULT_BACKFILL_BATCH_LIMIT, DOCUMENTS_APP_KIND};
use tearleads_proto::engine::v1::{
    CheckDocumentFilesRequest, CheckDocumentFilesResponse, CopyDocumentRequest,
    CopyDocumentResponse, DeleteDocumentRequest, DeleteDocumentResponse, DocumentHistoryItem,
    EngineDocumentServiceHandler, InspectDeletedRegionsRequest, InspectDeletedRegionsResponse,
    InspectDeletedRowsRequest, InspectDeletedRowsResponse, InspectDocumentBlameRequest,
    InspectDocumentBlameResponse, InspectFieldHistoryRequest, InspectFieldHistoryResponse,
    InspectRowHistoryRequest, InspectRowHistoryResponse, ListDocumentAttributionRequest,
    ListDocumentAttributionResponse, ListDocumentContainerLinksRequest,
    ListDocumentContainerLinksResponse, ListDocumentHistoryRequest, ListDocumentHistoryResponse,
    ListDocumentsRequest, ListDocumentsResponse, LocalCopyCondition, PurgeDocumentRequest,
    PurgeDocumentResponse, ReadDocumentRequest, ReadDocumentResponse, RelinkDocumentRequest,
    RelinkDocumentResponse, RestoreDocumentContentRequest, RestoreDocumentContentResponse,
    RunIndexBackfillBatchRequest, RunIndexBackfillBatchResponse, SaveDocumentRequest,
    SaveDocumentResponse, VerifyProvenanceBundleRequest, VerifyProvenanceBundleResponse,
};
use tearleads_viewmodels::slice::SliceId;

use crate::documents::commands_doc_lifecycle::delete_document_core;
use crate::documents::commands_document_summaries::list_container_document_summaries_proto;
use crate::documents::commands_documents::read_document_core;
use crate::documents::commands_projection::inspect_document_blame_core;
use crate::documents::commands_sessions_history::run_index_backfill_batch_core;
use crate::documents::proto_documents_attribution::{
    handle_list_document_attribution, handle_verify_provenance_bundle,
};
use crate::documents::proto_documents_encode::{
    decode_document_key, decode_opt_stop_index, encode_attachment_info, encode_blame_report_proto,
    encode_raw_field_value, encode_row_data, extract_blob_override,
};
use crate::documents::proto_documents_mutations::{
    handle_purge_document, handle_relink_document, handle_restore_document_content,
    handle_save_document,
};
use crate::documents::proto_documents_oplog::{
    handle_inspect_deleted_regions, handle_inspect_deleted_rows, handle_inspect_field_history,
    handle_inspect_row_history,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, forward_engine_rpcs, require_non_empty, usize_to_u64,
    validate_opt_limit, validate_opt_non_empty,
};
use crate::read_transaction::ReadTransaction;
use tearleads_proto::message_from;

#[path = "proto_document_copy.rs"]
mod copy;
#[path = "proto_document_files.rs"]
mod files;

const DELETE_DOCUMENT_SLICES: &[SliceId] = &[
    SliceId::Explorer,
    SliceId::DocumentSession,
    SliceId::DocumentHistory,
    SliceId::Calendar,
    SliceId::Favorites,
    SliceId::Contacts,
    SliceId::SyncQueues,
    SliceId::SystemMonitor,
];

const BACKFILL_SLICES: &[SliceId] = &[SliceId::Explorer, SliceId::Calendar, SliceId::SystemMonitor];

impl<H: EngineHostCallbacks> EngineDocumentServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    forward_engine_rpcs! { ctx, request;
        save_document(SaveDocumentRequest) -> SaveDocumentResponse
            = handle_save_document(ctx, &request);
        copy_document(CopyDocumentRequest) -> CopyDocumentResponse
            = copy::handle_copy_document(ctx, &request);
        check_document_files(CheckDocumentFilesRequest) -> CheckDocumentFilesResponse
            = files::handle_check_document_files(ctx, &request);
    }

    fn read_document(
        &mut self,
        request: ReadDocumentRequest,
    ) -> Result<ReadDocumentResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let read = ReadTransaction::begin(self.host);
        let out = read_document_core(self.host, local_id)?;
        drop(read);
        let fields = out
            .fields
            .into_iter()
            .map(|(k, v)| (k, encode_raw_field_value(v)))
            .collect();
        let rows = out.rows.into_iter().map(encode_row_data).collect();
        let attachments = out
            .attachments
            .into_iter()
            .map(|att| encode_attachment_info(att, None))
            .collect();
        Ok(ReadDocumentResponse {
            local_id: local_id.to_owned(),
            document_kind: out.document_kind,
            text: out.text,
            fields,
            rows,
            attachments,
            version_vector: out.version_vector,
        })
    }

    fn delete_document(
        &mut self,
        request: DeleteDocumentRequest,
    ) -> Result<DeleteDocumentResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let only_if = LocalCopyCondition::try_from(request.only_if)
            .map_err(|_| EngineProtoError::invalid_argument("unsupported 'onlyIf'"))?;
        let out = delete_document_core(
            self.host,
            self.state,
            local_id,
            request.purge_blobs,
            request.force,
            only_if,
            extract_blob_override(request.encryption.as_ref()),
        )?;
        // The editor of a copy that stays goes on.
        if out.deleted || only_if == LocalCopyCondition::Unspecified {
            let _ = self.state.editing_sessions.close_session(local_id);
            self.state.bump_slices(DELETE_DOCUMENT_SLICES);
        }
        Ok(DeleteDocumentResponse {
            local_id: local_id.to_owned(),
            deleted: out.deleted,
            purged_blob_count: out.purged_blob_count,
            failed_blob_keys: out.failed_blob_keys,
        })
    }

    fn list_documents(
        &mut self,
        request: ListDocumentsRequest,
    ) -> Result<ListDocumentsResponse, Self::Error> {
        let container_id = require_non_empty(&request.container_id, "containerId")?;
        let mut storage = HostStoragePort::new(self.host);
        let documents = list_container_document_summaries_proto(&mut storage, container_id)?;
        Ok(ListDocumentsResponse { documents })
    }

    fn list_document_container_links(
        &mut self,
        request: ListDocumentContainerLinksRequest,
    ) -> Result<ListDocumentContainerLinksResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let mut storage = HostStoragePort::new(self.host);
        let container_ids = list_shown_document_container_links(&mut storage, local_id)
            .map_err(crate::cmd_errors::repo_err)?;
        Ok(ListDocumentContainerLinksResponse { container_ids })
    }

    fn list_document_history(
        &mut self,
        request: ListDocumentHistoryRequest,
    ) -> Result<ListDocumentHistoryResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let limit = validate_opt_limit(request.limit, "limit", 500, 5000)?;
        let mut storage = HostStoragePort::new(self.host);
        let rows = list_history_tail_updates_bounded(
            &mut storage,
            DOCUMENTS_APP_KIND,
            local_id,
            request.include_payloads,
            limit,
        )
        .map_err(crate::cmd_errors::repo_err)?;
        let updates = rows
            .into_iter()
            .map(|u| {
                let (status, origin, update_id, rekey_count) =
                    crate::documents::commands_doc_lifecycle::history_update_state_parts(u.state);
                DocumentHistoryItem {
                    id: u.id,
                    status: status.to_owned(),
                    origin: origin.map(str::to_owned),
                    update_id,
                    rekey_count: u32::try_from(rekey_count).unwrap_or(u32::MAX),
                    created_at: u.created_at,
                    update_data: request.include_payloads.then_some(u.update_data),
                }
            })
            .collect();
        Ok(ListDocumentHistoryResponse { updates })
    }

    forward_engine_rpcs! { ctx, request;
        purge_document(PurgeDocumentRequest) -> PurgeDocumentResponse
            = handle_purge_document(ctx, &request);
        relink_document(RelinkDocumentRequest) -> RelinkDocumentResponse
            = handle_relink_document(ctx, &request);
        restore_document_content(RestoreDocumentContentRequest) -> RestoreDocumentContentResponse
            = handle_restore_document_content(ctx, &request);
    }

    fn run_index_backfill_batch(
        &mut self,
        request: RunIndexBackfillBatchRequest,
    ) -> Result<RunIndexBackfillBatchResponse, Self::Error> {
        let after_cursor = validate_opt_non_empty(
            request.after_document_local_id.as_deref(),
            "afterDocumentLocalId",
        )?;
        let batch_limit = if request.read_only {
            0
        } else {
            validate_opt_limit(
                request.batch_limit,
                "batchLimit",
                DEFAULT_BACKFILL_BATCH_LIMIT,
                500,
            )?
        };
        let res = run_index_backfill_batch_core(
            self.host,
            &mut self.state.editing_sessions,
            batch_limit,
            after_cursor,
        )?;
        if res.processed_documents > 0
            || res.processed_containers > 0
            || res.pruned_document_orphans > 0
            || res.pruned_container_orphans > 0
        {
            self.state.bump_slices(BACKFILL_SLICES);
        }
        Ok(message_from!(res => RunIndexBackfillBatchResponse {
            next_document_cursor, done;
            usize_to_u64(
                processed_documents, failed_documents, processed_containers,
                pruned_document_orphans, pruned_container_orphans, remaining_documents,
                remaining_containers,
            )
        }))
    }

    fn inspect_document_blame(
        &mut self,
        request: InspectDocumentBlameRequest,
    ) -> Result<InspectDocumentBlameResponse, Self::Error> {
        let (local_id, app_kind) =
            decode_document_key(&request.local_id, request.app_kind.as_deref())?;
        let max_characters = match request.max_characters {
            None => None,
            Some(0) => {
                return Err(EngineProtoError::invalid_argument(
                    "optional 'maxCharacters' must be >= 1",
                ));
            }
            Some(n) => Some(usize::try_from(n).unwrap_or(usize::MAX)),
        };
        let stop_index = decode_opt_stop_index(request.stop_index, "stopIndex")?;
        let (stop_count, target_index, report) = inspect_document_blame_core(
            self.host,
            self.state,
            local_id,
            app_kind,
            max_characters,
            stop_index,
        )?;
        Ok(InspectDocumentBlameResponse {
            local_id: local_id.to_owned(),
            stop_count: usize_to_u64(stop_count),
            stop_index: i64::try_from(target_index).unwrap_or(i64::MAX),
            blame: Some(encode_blame_report_proto(report)),
        })
    }

    forward_engine_rpcs! { ctx, request;
        list_document_attribution(ListDocumentAttributionRequest) -> ListDocumentAttributionResponse
            = handle_list_document_attribution(ctx, &request);
        inspect_field_history(InspectFieldHistoryRequest) -> InspectFieldHistoryResponse
            = handle_inspect_field_history(ctx, &request);
        inspect_row_history(InspectRowHistoryRequest) -> InspectRowHistoryResponse
            = handle_inspect_row_history(ctx, &request);
        inspect_deleted_regions(InspectDeletedRegionsRequest) -> InspectDeletedRegionsResponse
            = handle_inspect_deleted_regions(ctx, &request);
        inspect_deleted_rows(InspectDeletedRowsRequest) -> InspectDeletedRowsResponse
            = handle_inspect_deleted_rows(ctx, &request);
        verify_provenance_bundle(VerifyProvenanceBundleRequest) -> VerifyProvenanceBundleResponse
            = handle_verify_provenance_bundle(ctx, &request);
    }
}
