//! Stateful Protobuf handler implementation for `EngineDocumentService`.

use tearleads_client::repos::documents::{
    list_document_container_links, list_document_projections_in_container,
};
use tearleads_client::repos::history::{HistoryUpdateState, list_history_tail_updates_bounded};
use tearleads_engine::editing::{
    DEFAULT_BACKFILL_BATCH_LIMIT, DOCUMENTS_APP_KIND, MAX_BLAME_CHARACTER_COUNT,
};
use tearleads_proto::engine::v1::{
    DeleteDocumentRequest, DeleteDocumentResponse, DocumentHistoryItem,
    EngineDocumentServiceHandler, InspectDocumentBlameRequest, InspectDocumentBlameResponse,
    ListDocumentContainerLinksRequest, ListDocumentContainerLinksResponse,
    ListDocumentHistoryRequest, ListDocumentHistoryResponse, ListDocumentsRequest,
    ListDocumentsResponse, PurgeDocumentRequest, PurgeDocumentResponse, ReadDocumentRequest,
    ReadDocumentResponse, RelinkDocumentRequest, RelinkDocumentResponse,
    RestoreDocumentContentRequest, RestoreDocumentContentResponse, RunIndexBackfillBatchRequest,
    RunIndexBackfillBatchResponse, SaveDocumentRequest, SaveDocumentResponse,
    SetDocumentContainerLinksRequest, SetDocumentContainerLinksResponse,
};
use tearleads_viewmodels::slice::SliceId;

use crate::commands_doc_lifecycle::{delete_document_core, set_document_container_links_core};
use crate::commands_documents::read_document_core;
use crate::commands_projection::inspect_document_blame_core;
use crate::commands_queries::encode_rich_document_summaries_proto;
use crate::commands_sessions_history::run_index_backfill_batch_core;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_containers_recovery::{reconcile_editing_sessions_refresh, usize_to_u64};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_limit,
    validate_opt_non_empty,
};
use crate::proto_documents_encode::{
    decode_attribution_intervals, decode_opt_stop_index, encode_attachment_info,
    encode_blame_report_proto, encode_raw_field_value, encode_row_data, extract_blob_override,
};
use crate::proto_documents_mutations::{
    handle_purge_document, handle_relink_document, handle_restore_document_content,
    handle_save_document,
};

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

const SET_LINKS_SLICES: &[SliceId] = &[
    SliceId::Explorer,
    SliceId::DocumentSession,
    SliceId::Favorites,
    SliceId::Contacts,
];

const BACKFILL_SLICES: &[SliceId] = &[SliceId::Explorer, SliceId::Calendar, SliceId::SystemMonitor];

impl<H: EngineHostCallbacks> EngineDocumentServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn save_document(
        &mut self,
        request: SaveDocumentRequest,
    ) -> Result<SaveDocumentResponse, Self::Error> {
        handle_save_document(self, &request)
    }

    fn read_document(
        &mut self,
        request: ReadDocumentRequest,
    ) -> Result<ReadDocumentResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let out =
            read_document_core(self.host, local_id).map_err(EngineProtoError::from_cmd_err)?;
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
        let out = delete_document_core(
            self.host,
            self.state,
            local_id,
            request.purge_blobs,
            request.force,
            extract_blob_override(request.encryption.as_ref()),
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        let _ = self.state.editing_sessions.close_session(local_id);
        self.state.bump_slices(DELETE_DOCUMENT_SLICES);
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
        let docs = list_document_projections_in_container(&mut storage, container_id)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        let documents = encode_rich_document_summaries_proto(&mut storage, &docs)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(ListDocumentsResponse { documents })
    }

    fn set_document_container_links(
        &mut self,
        request: SetDocumentContainerLinksRequest,
    ) -> Result<SetDocumentContainerLinksResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let container_ids =
            set_document_container_links_core(self.host, local_id, &request.container_ids)
                .map_err(EngineProtoError::from_cmd_err)?;
        let _ = reconcile_editing_sessions_refresh(self);
        self.state.bump_slices(SET_LINKS_SLICES);
        Ok(SetDocumentContainerLinksResponse {
            local_id: local_id.to_owned(),
            container_ids,
        })
    }

    fn list_document_container_links(
        &mut self,
        request: ListDocumentContainerLinksRequest,
    ) -> Result<ListDocumentContainerLinksResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let mut storage = HostStoragePort::new(self.host);
        let container_ids = list_document_container_links(&mut storage, local_id)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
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
        .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        let updates = rows
            .into_iter()
            .map(|u| {
                let (status, origin, update_id, rekey_count) = match u.state {
                    HistoryUpdateState::QueuedLocal {
                        update_id,
                        rekey_count,
                        ..
                    } => ("queued_local", Some("local"), Some(update_id), rekey_count),
                    HistoryUpdateState::Outbox {
                        update_id,
                        rekey_count,
                        ..
                    } => ("outbox", Some("outbox"), Some(update_id), rekey_count),
                    HistoryUpdateState::SettledTail {
                        origin,
                        rekey_count,
                    } => ("settled", Some(origin.as_str()), None, rekey_count),
                };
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

    fn purge_document(
        &mut self,
        request: PurgeDocumentRequest,
    ) -> Result<PurgeDocumentResponse, Self::Error> {
        handle_purge_document(self, &request)
    }

    fn relink_document(
        &mut self,
        request: RelinkDocumentRequest,
    ) -> Result<RelinkDocumentResponse, Self::Error> {
        handle_relink_document(self, &request)
    }

    fn restore_document_content(
        &mut self,
        request: RestoreDocumentContentRequest,
    ) -> Result<RestoreDocumentContentResponse, Self::Error> {
        handle_restore_document_content(self, &request)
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
        let res = run_index_backfill_batch_core(self.host, batch_limit, after_cursor)
            .map_err(EngineProtoError::from_cmd_err)?;
        if res.processed_documents > 0
            || res.processed_containers > 0
            || res.pruned_document_orphans > 0
            || res.pruned_container_orphans > 0
        {
            self.state.bump_slices(BACKFILL_SLICES);
        }
        Ok(RunIndexBackfillBatchResponse {
            processed_documents: usize_to_u64(res.processed_documents),
            failed_documents: usize_to_u64(res.failed_documents),
            processed_containers: usize_to_u64(res.processed_containers),
            pruned_document_orphans: usize_to_u64(res.pruned_document_orphans),
            pruned_container_orphans: usize_to_u64(res.pruned_container_orphans),
            remaining_documents: usize_to_u64(res.remaining_documents),
            remaining_containers: usize_to_u64(res.remaining_containers),
            next_document_cursor: res.next_document_cursor,
            done: res.done,
        })
    }

    fn inspect_document_blame(
        &mut self,
        request: InspectDocumentBlameRequest,
    ) -> Result<InspectDocumentBlameResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let app_kind = validate_opt_non_empty(request.app_kind.as_deref(), "appKind")?
            .unwrap_or(DOCUMENTS_APP_KIND);
        let max_characters = validate_opt_limit(
            request.max_characters,
            "maxCharacters",
            MAX_BLAME_CHARACTER_COUNT,
            MAX_BLAME_CHARACTER_COUNT,
        )?;
        let stop_index = decode_opt_stop_index(request.stop_index, "stopIndex")?;
        let segments = decode_attribution_intervals(&request.attribution_segments)?;
        let (stop_count, target_index, report) = inspect_document_blame_core(
            self.host,
            local_id,
            app_kind,
            max_characters,
            stop_index,
            &segments,
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        Ok(InspectDocumentBlameResponse {
            local_id: local_id.to_owned(),
            stop_count: usize_to_u64(stop_count),
            stop_index: i64::try_from(target_index).unwrap_or(i64::MAX),
            blame: Some(encode_blame_report_proto(report)),
        })
    }
}
