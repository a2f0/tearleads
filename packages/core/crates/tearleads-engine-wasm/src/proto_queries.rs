//! Stateful Protobuf handler implementation for `EngineQueryService`.

use tearleads_client::repos::RepoError;
use tearleads_client::repos::documents::{DocumentProjectionRecord, list_contact_projections};
use tearleads_client::repos::intents::delete_local_sync_notice;
use tearleads_client::repos::verdicts::list_final_void_update_ids;
use tearleads_engine::editing::list_pending_downloads;
use tearleads_engine::sync::document_pull::DOCUMENT_VERDICT_JUDGE;
use tearleads_proto::engine::v1::{
    ClearDownloadHistoryRequest, ClearDownloadHistoryResponse, ConfirmHeldPlaceRequest,
    ConfirmHeldPlaceResponse, ContactSummary, DigestDocumentFoldersRequest,
    DigestDocumentFoldersResponse, DigestDocumentsRequest, DigestDocumentsResponse,
    DismissLocalSyncNoticeRequest, DismissLocalSyncNoticeResponse, DocumentSummary,
    EngineQueryServiceHandler, FindDocumentSummaryRequest, FindDocumentSummaryResponse,
    ListAllDocumentsRequest, ListAllDocumentsResponse, ListCalendarSourcesRequest,
    ListCalendarSourcesResponse, ListContactIdentityCandidatesRequest,
    ListContactIdentityCandidatesResponse, ListContactsRequest, ListContactsResponse,
    ListDocumentFinalVoidUpdateIdsRequest, ListDocumentFinalVoidUpdateIdsResponse,
    ListDownloadHistoryRequest, ListDownloadHistoryResponse, ListPendingDownloadsRequest,
    ListPendingDownloadsResponse, ListPendingWritesRequest, ListPendingWritesResponse,
    LoadDocumentSummaryRequest, LoadDocumentSummaryResponse, QueryCalendarRequest,
    QueryCalendarResponse, QueryScopeKind, SearchDocumentsRequest, SearchDocumentsResponse,
};
use tearleads_viewmodels::slice::SliceId;

use crate::commands_calendar_queries::{
    QueryCalendarCoreInput, QueryCalendarCoreResult, list_calendar_sources_core,
    query_calendar_core,
};
use crate::commands_contacts::{
    ListContactIdentityCandidatesCoreInput, list_contact_identity_candidates_core,
    load_contact_documents,
};
use crate::commands_document_digests::{digest_document_folders, digest_documents};
use crate::commands_document_summaries::with_security;
use crate::commands_held_places::confirm_held_place_proto;
use crate::commands_pending_writes::list_pending_writes_core;
use crate::commands_queries::{
    ListAllDocumentsCoreInput, encode_rich_document_summaries_proto, find_document_summary_core,
    list_all_documents_core, load_document_summary_core,
};
use crate::commands_search::{
    SearchDocumentsCoreInput, SearchResultItemCore, search_documents_core,
};
use crate::commands_sessions_parse::map_editing_error;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_containers_recovery::usize_to_u64;
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_limit,
    validate_opt_non_empty,
};
use crate::proto_org_encode::encode_local_intent_proto;
use crate::proto_queries_encode::{
    decode_list_all_documents_sort, decode_opt_offset, decode_opt_string_list,
    decode_scope_filter_proto, decode_search_item_kinds, decode_search_sort,
    encode_calendar_item_proto, encode_calendar_source_proto, encode_completed_download_proto,
    encode_identity_candidate_proto, encode_pending_attachment_proto,
    encode_pending_download_proto, encode_queued_update_proto, encode_search_documents_response,
};
use crate::read_transaction::ReadTransaction;

impl<H: EngineHostCallbacks> EngineDispatchCtx<'_, H> {
    fn encode_summary(
        &self,
        row: Option<DocumentProjectionRecord>,
    ) -> Result<Option<DocumentSummary>, EngineProtoError> {
        let rows = Vec::from_iter(row);
        let mut storage = HostStoragePort::new(self.host);
        Ok(encode_rich_document_summaries_proto(&mut storage, &rows)
            .map_err(EngineProtoError::from_cmd_err)?
            .into_iter()
            .next())
    }

    fn run_repo_query<T>(
        &self,
        query: impl FnOnce(&mut HostStoragePort<'_, H>) -> Result<T, RepoError>,
    ) -> Result<T, EngineProtoError> {
        let mut storage = HostStoragePort::new(self.host);
        query(&mut storage)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))
    }
}

fn decode_document_filter<'a>(
    container_id: Option<&'a str>,
    document_kind: Option<&'a str>,
) -> Result<ListAllDocumentsCoreInput<'a>, EngineProtoError> {
    Ok(ListAllDocumentsCoreInput {
        container_id: validate_opt_non_empty(container_id, "containerId")?,
        document_kind: validate_opt_non_empty(document_kind, "documentKind")?,
        ..ListAllDocumentsCoreInput::default()
    })
}

impl<H: EngineHostCallbacks> EngineQueryServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn list_all_documents(
        &mut self,
        request: ListAllDocumentsRequest,
    ) -> Result<ListAllDocumentsResponse, Self::Error> {
        let shards = decode_opt_string_list(request.shards.as_ref(), "shards")?;
        let mut input = decode_document_filter(
            request.container_id.as_deref(),
            request.document_kind.as_deref(),
        )?;
        input.organization_id =
            validate_opt_non_empty(request.organization_id.as_deref(), "organizationId")?;
        input.require_hydrated = request.require_hydrated;
        input.shards = shards.as_deref();
        input.sort = decode_list_all_documents_sort(request.sort)?;
        input.offset = decode_opt_offset(request.offset)?;
        input.limit = validate_opt_limit(request.limit, "limit", 200, 2000)?;
        // The fingerprints have to be those of the rows that go with them.
        let _read = ReadTransaction::begin(self.host);
        let (projs, total_count) =
            list_all_documents_core(self.host, &input).map_err(EngineProtoError::from_cmd_err)?;
        let mut storage = HostStoragePort::new(self.host);
        let documents = encode_rich_document_summaries_proto(&mut storage, &projs)
            .map_err(EngineProtoError::from_cmd_err)?;
        let shards = match input.shards {
            Some(_) => {
                digest_documents(&mut storage, &input).map_err(EngineProtoError::from_cmd_err)?
            }
            None => Vec::new(),
        };
        Ok(ListAllDocumentsResponse {
            documents,
            total_count,
            shards,
        })
    }

    fn digest_documents(
        &mut self,
        request: DigestDocumentsRequest,
    ) -> Result<DigestDocumentsResponse, Self::Error> {
        let input = decode_document_filter(
            request.container_id.as_deref(),
            request.document_kind.as_deref(),
        )?;
        let mut storage = HostStoragePort::new(self.host);
        let shards =
            digest_documents(&mut storage, &input).map_err(EngineProtoError::from_cmd_err)?;
        Ok(DigestDocumentsResponse { shards })
    }

    fn digest_document_folders(
        &mut self,
        _request: DigestDocumentFoldersRequest,
    ) -> Result<DigestDocumentFoldersResponse, Self::Error> {
        let mut storage = HostStoragePort::new(self.host);
        let folders =
            digest_document_folders(&mut storage).map_err(EngineProtoError::from_cmd_err)?;
        Ok(DigestDocumentFoldersResponse { folders })
    }

    fn load_document_summary(
        &mut self,
        request: LoadDocumentSummaryRequest,
    ) -> Result<LoadDocumentSummaryResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?;
        let row = load_document_summary_core(self.host, local_id, request.require_hydrated)
            .map_err(EngineProtoError::from_cmd_err)?;
        let document = self.encode_summary(row)?;
        with_security(&mut HostStoragePort::new(self.host), document)
            .map_err(EngineProtoError::from_cmd_err)
    }

    fn find_document_summary(
        &mut self,
        request: FindDocumentSummaryRequest,
    ) -> Result<FindDocumentSummaryResponse, Self::Error> {
        let document_id = require_non_empty(&request.document_id, "documentId")?;
        let container_id = validate_opt_non_empty(request.container_id.as_deref(), "containerId")?;
        let row = find_document_summary_core(
            self.host,
            document_id,
            container_id,
            request.require_hydrated,
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        Ok(FindDocumentSummaryResponse {
            document: self.encode_summary(row)?,
        })
    }

    fn list_document_final_void_update_ids(
        &mut self,
        request: ListDocumentFinalVoidUpdateIdsRequest,
    ) -> Result<ListDocumentFinalVoidUpdateIdsResponse, Self::Error> {
        let document_id = require_non_empty(&request.document_id, "documentId")?;
        let update_ids = self.run_repo_query(|storage| {
            list_final_void_update_ids(storage, document_id, DOCUMENT_VERDICT_JUDGE)
        })?;
        Ok(ListDocumentFinalVoidUpdateIdsResponse { update_ids })
    }

    fn search_documents(
        &mut self,
        request: SearchDocumentsRequest,
    ) -> Result<SearchDocumentsResponse, Self::Error> {
        let limit = validate_opt_limit(request.limit, "limit", 50, 500)?;
        let offset = decode_opt_offset(request.offset)?;
        let document_kinds =
            decode_opt_string_list(request.document_kinds.as_ref(), "documentKinds")?;
        let has_explicit_scope = request
            .scope
            .as_ref()
            .is_some_and(|s| s.kind != QueryScopeKind::Unspecified as i32);
        let (include_docs, include_containers) = decode_search_item_kinds(
            request.item_kinds.as_ref(),
            document_kinds.is_some(),
            has_explicit_scope,
            request.allow_empty_query,
        )?;
        let (sort_key, sort_dir) = decode_search_sort(request.sort.as_ref())?;
        let scope = decode_scope_filter_proto(request.scope.as_ref())?;
        let _read = ReadTransaction::begin(self.host);
        let res = search_documents_core(
            self.host,
            &SearchDocumentsCoreInput {
                query: &request.query,
                limit,
                offset,
                allow_empty_query: request.allow_empty_query,
                document_kinds: document_kinds.as_deref(),
                include_docs,
                include_containers,
                sort_key,
                sort_dir,
                scope,
            },
        )
        .map_err(EngineProtoError::from_cmd_err)?;

        let doc_projs: Vec<DocumentProjectionRecord> = res
            .items
            .iter()
            .filter_map(|item| match item {
                SearchResultItemCore::Document(p) => Some(p.clone()),
                SearchResultItemCore::Container(_) => None,
            })
            .collect();
        let mut storage = HostStoragePort::new(self.host);
        let rich_docs = encode_rich_document_summaries_proto(&mut storage, &doc_projs)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(encode_search_documents_response(
            res.items,
            rich_docs,
            res.total_count,
            res.unhydrated_count,
        ))
    }

    fn query_calendar(
        &mut self,
        request: QueryCalendarRequest,
    ) -> Result<QueryCalendarResponse, Self::Error> {
        let start_date = require_non_empty(&request.start_date, "startDate")?;
        let end_date = require_non_empty(&request.end_date, "endDate")?;
        let document_kinds =
            decode_opt_string_list(request.document_kinds.as_ref(), "documentKinds")?;
        let categories = decode_opt_string_list(request.categories.as_ref(), "categories")?;
        let source_ids =
            decode_opt_string_list(request.source_local_ids.as_ref(), "sourceLocalIds")?;
        let excluded_source_ids = decode_opt_string_list(
            request.excluded_source_local_ids.as_ref(),
            "excludedSourceLocalIds",
        )?;
        let scope = decode_scope_filter_proto(request.scope.as_ref())?;
        let QueryCalendarCoreResult {
            items,
            sources,
            unhydrated,
        } = query_calendar_core(
            self.host,
            &QueryCalendarCoreInput {
                start_date,
                end_date,
                document_kinds: document_kinds.as_deref(),
                categories: categories.as_deref(),
                source_ids: source_ids.as_deref(),
                excluded_source_ids: excluded_source_ids.as_deref(),
                scope,
            },
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        Ok(QueryCalendarResponse {
            items: items.into_iter().map(encode_calendar_item_proto).collect(),
            sources: sources
                .into_iter()
                .map(encode_calendar_source_proto)
                .collect(),
            unhydrated_document_count: unhydrated,
        })
    }

    fn list_calendar_sources(
        &mut self,
        request: ListCalendarSourcesRequest,
    ) -> Result<ListCalendarSourcesResponse, Self::Error> {
        let document_kinds =
            decode_opt_string_list(request.document_kinds.as_ref(), "documentKinds")?;
        let scope = decode_scope_filter_proto(request.scope.as_ref())?;
        let (sources, unhydrated) =
            list_calendar_sources_core(self.host, &scope, document_kinds.as_deref())
                .map_err(EngineProtoError::from_cmd_err)?;
        Ok(ListCalendarSourcesResponse {
            sources: sources
                .into_iter()
                .map(encode_calendar_source_proto)
                .collect(),
            unhydrated_document_count: unhydrated,
        })
    }

    fn list_contacts(
        &mut self,
        request: ListContactsRequest,
    ) -> Result<ListContactsResponse, Self::Error> {
        let container_id = validate_opt_non_empty(request.container_id.as_deref(), "containerId")?;
        let limit = validate_opt_limit(request.limit, "limit", usize::MAX, usize::MAX)?;
        let _read = ReadTransaction::begin(self.host);
        let mut storage = HostStoragePort::new(self.host);
        let contacts = list_contact_projections(&mut storage, container_id, limit)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        let mut documents = load_contact_documents(&mut storage, container_id)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(ListContactsResponse {
            contacts: contacts
                .into_iter()
                .map(|c| (documents.remove(&c.local_id).unwrap_or_default(), c))
                .map(|(document, c)| ContactSummary {
                    local_id: c.local_id,
                    document_id: c.document_id.or(document.document_id),
                    effective_access_level: document.effective_access_level,
                    container_id: c.container_id,
                    first_name: c.first_name,
                    last_name: c.last_name,
                    nickname: c.nickname,
                    birthday: c.birthday,
                    user_id: c.user_id,
                    encapsulation_public_key: c.encapsulation_public_key,
                    is_self: c.is_self,
                    updated_at: c.updated_at,
                })
                .collect(),
        })
    }

    fn list_contact_identity_candidates(
        &mut self,
        request: ListContactIdentityCandidatesRequest,
    ) -> Result<ListContactIdentityCandidatesResponse, Self::Error> {
        let local_ids = decode_opt_string_list(request.local_ids.as_ref(), "localIds")?;
        let rows = list_contact_identity_candidates_core(
            self.host,
            &ListContactIdentityCandidatesCoreInput {
                user_id: validate_opt_non_empty(request.user_id.as_deref(), "userId")?,
                alias: validate_opt_non_empty(request.alias.as_deref(), "alias")?,
                document_id: validate_opt_non_empty(request.document_id.as_deref(), "documentId")?,
                local_ids: local_ids.as_deref(),
                limit: validate_opt_limit(request.limit, "limit", 100, 500)?,
            },
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        Ok(ListContactIdentityCandidatesResponse {
            candidates: rows
                .into_iter()
                .map(encode_identity_candidate_proto)
                .collect(),
        })
    }

    fn list_pending_writes(
        &mut self,
        request: ListPendingWritesRequest,
    ) -> Result<ListPendingWritesResponse, Self::Error> {
        let limit = validate_opt_limit(request.limit, "limit", 500, 2000)?;
        let res =
            list_pending_writes_core(self.host, limit).map_err(EngineProtoError::from_cmd_err)?;
        Ok(ListPendingWritesResponse {
            queued_updates: res
                .queued_updates
                .into_iter()
                .map(encode_queued_update_proto)
                .collect(),
            pending_attachments: res
                .pending_attachments
                .into_iter()
                .map(encode_pending_attachment_proto)
                .collect(),
            local_intents: res
                .local_intents
                .into_iter()
                .map(encode_local_intent_proto)
                .collect(),
            orphaned_document_count: usize_to_u64(res.orphaned_document_count),
            orphaned_document_ids: res.orphaned_document_ids,
            retained_recovery_folder_count: usize_to_u64(res.retained_recovery_folder_count),
            retained_recovery_folder_ids: res.retained_recovery_folder_ids,
            total_count: usize_to_u64(res.total_count),
            held_places: res.held_places,
            intent_organization_ids: res.intent_organization_ids,
        })
    }

    fn list_pending_downloads(
        &mut self,
        _: ListPendingDownloadsRequest,
    ) -> Result<ListPendingDownloadsResponse, Self::Error> {
        let items = list_pending_downloads(&mut HostStoragePort::new(self.host))
            .map_err(|e| EngineProtoError::from_cmd_err(map_editing_error(&e)))?;
        Ok(ListPendingDownloadsResponse {
            items: items
                .into_iter()
                .map(encode_pending_download_proto)
                .collect(),
        })
    }

    fn list_download_history(
        &mut self,
        _: ListDownloadHistoryRequest,
    ) -> Result<ListDownloadHistoryResponse, Self::Error> {
        let items = self.state.sync.as_ref().map_or_else(Vec::new, |sync| {
            sync.download_history
                .items_newest_first()
                .map(encode_completed_download_proto)
                .collect()
        });
        Ok(ListDownloadHistoryResponse { items })
    }

    fn clear_download_history(
        &mut self,
        _: ClearDownloadHistoryRequest,
    ) -> Result<ClearDownloadHistoryResponse, Self::Error> {
        let cleared = self
            .state
            .sync
            .as_mut()
            .is_some_and(|sync| sync.download_history.clear());
        if cleared {
            self.state.bump_slices(&[SliceId::SyncQueues]);
        }
        Ok(ClearDownloadHistoryResponse { cleared })
    }

    fn dismiss_local_sync_notice(
        &mut self,
        req: DismissLocalSyncNoticeRequest,
    ) -> Result<DismissLocalSyncNoticeResponse, Self::Error> {
        let id = require_non_empty(&req.id, "id")?;
        let dismissed = self.run_repo_query(|storage| delete_local_sync_notice(storage, id))?;
        if dismissed {
            self.state
                .bump_slices(&[SliceId::SyncQueues, SliceId::SystemMonitor]);
        }
        Ok(DismissLocalSyncNoticeResponse {
            id: id.to_owned(),
            dismissed,
        })
    }

    fn confirm_held_place(
        &mut self,
        req: ConfirmHeldPlaceRequest,
    ) -> Result<ConfirmHeldPlaceResponse, Self::Error> {
        confirm_held_place_proto(self.host, self.state, &req)
    }
}
