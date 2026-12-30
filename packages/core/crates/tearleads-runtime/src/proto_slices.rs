//! Stateful Protobuf handlers for `EngineSliceService` (`ListSliceRevisions`,
//! `GetSliceSnapshot` across all 10 canonical `ViewModel` slices).

use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::get_document_projection;
use tearleads_client::repos::org_ops::read_org_sync_pause_state;
use tearleads_client::repos::search::search_containers_hybrid;
use tearleads_client::schema::{LOCAL_SCHEMA_LATEST_VERSION, all_tables};
use tearleads_proto::engine::v1::{
    CalendarSliceParams, CalendarSliceState, ContactsSliceParams, ContactsSliceState,
    DocumentHistorySliceParams, DocumentHistorySliceState, DocumentSessionSliceParams,
    DocumentSessionSliceState, EngineContainerServiceHandler as _,
    EngineDocumentServiceHandler as _, EngineOrgServiceHandler as _,
    EngineQueryServiceHandler as _, EngineSliceServiceHandler, ExplorerSliceParams,
    ExplorerSliceState, FavoritesSliceParams, FavoritesSliceState, GetOrgReadModelRequest,
    GetSliceSnapshotRequest, GetSliceSnapshotResponse, GroupKeyRefusalSummary, ListContactsRequest,
    ListContainersRequest, ListDocumentContainerLinksRequest, ListDocumentHistoryRequest,
    ListDocumentsRequest, ListLocalIntentsRequest, ListLocalSyncNoticesRequest,
    ListOrgSyncPausesRequest, ListSecurityIncidentsRequest, ListSliceRevisionsRequest,
    ListSliceRevisionsResponse, OrgManagerSliceParams, OrgManagerSliceState, QueryCalendarRequest,
    ReadDocumentRequest, RuntimeSliceState, SearchDocumentsRequest, SliceRevisionEntry,
    SyncQueuesSliceParams, SyncQueuesSliceState, SystemMonitorSliceParams, SystemMonitorSliceState,
    get_slice_snapshot_request, get_slice_snapshot_response,
};
use tearleads_proto::v1::ErrorCode;
use tearleads_viewmodels::slice::SliceId;

use crate::commands_slices::{resolve_orphaned_document_count, resolve_slice_badge_counts};
use crate::containers::commands_containers::shown_container_ids;
use crate::containers::commands_containers_summary::build_container_summaries;
use crate::containers::proto_containers::encode_container_summary;
use crate::containers::proto_containers_recovery::usize_to_u64;
use crate::documents::proto_documents_attribution::read_document_slice_attribution_proto;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, usize_to_u32, validate_opt_limit, validate_opt_non_empty,
};
use crate::queries::commands_queries::encode_rich_document_summaries_proto;
use crate::sync::proto_sync_status::encode_sync_status_proto;

const MAX_FAVORITE_IDS: usize = 500;

fn validate_favorite_ids<'a>(
    raw: &'a [String],
    field: &str,
) -> Result<Vec<&'a str>, EngineProtoError> {
    if raw.len() > MAX_FAVORITE_IDS {
        return Err(EngineProtoError::invalid_argument(format!(
            "'{field}' exceeds maximum of {MAX_FAVORITE_IDS} items"
        )));
    }
    let mut ids = Vec::with_capacity(raw.len());
    for entry in raw {
        if entry.is_empty() {
            return Err(EngineProtoError::invalid_argument(format!(
                "every entry in '{field}' must be a non-empty string"
            )));
        }
        let s = entry.as_str();
        if !ids.contains(&s) {
            ids.push(s);
        }
    }
    Ok(ids)
}

impl<H: EngineHostCallbacks> EngineDispatchCtx<'_, H> {
    fn build_runtime_slice_proto(&mut self) -> Result<RuntimeSliceState, EngineProtoError> {
        let mut storage = HostStoragePort::new(self.host);
        let pauses = read_org_sync_pause_state(&mut storage)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        let sync_status = self
            .state
            .sync
            .as_ref()
            .map(|rt| encode_sync_status_proto(rt, &[], None));
        Ok(RuntimeSliceState {
            version: tearleads_core::CORE_VERSION.to_owned(),
            schema_version: LOCAL_SCHEMA_LATEST_VERSION,
            table_count: usize_to_u32(all_tables().len()),
            sync_initialized: self.state.sync.is_some(),
            lifecycle: sync_status.as_ref().map(|s| s.lifecycle),
            authenticated: sync_status.as_ref().is_some_and(|s| s.authenticated),
            realtime_state: sync_status.as_ref().map(|s| s.realtime_state),
            tree_ready: sync_status.as_ref().is_some_and(|s| s.tree_ready),
            paused_organization_count: usize_to_u64(pauses.paused.len()),
        })
    }

    fn build_explorer_slice_proto(
        &mut self,
        p: &ExplorerSliceParams,
    ) -> Result<ExplorerSliceState, EngineProtoError> {
        let org_filter = validate_opt_non_empty(p.organization_id.as_deref(), "organizationId")?
            .map(str::to_owned);
        let container_id =
            validate_opt_non_empty(p.container_id.as_deref(), "containerId")?.map(str::to_owned);
        let search_query =
            validate_opt_non_empty(p.search_query.as_deref(), "searchQuery")?.map(str::to_owned);
        let containers = self
            .list_containers(ListContainersRequest {
                organization_id: org_filter.clone(),
            })?
            .containers;
        let documents = match container_id {
            Some(cid) => {
                self.list_documents(ListDocumentsRequest { container_id: cid })?
                    .documents
            }
            None => Vec::new(),
        };
        let (search_document_ids, search_container_ids) = match search_query {
            Some(query) => {
                let limit = validate_opt_limit(p.limit, "limit", 50, 500)?;
                let lim_u32 = Some(usize_to_u32(limit));
                let mut doc_req = SearchDocumentsRequest::default();
                doc_req.query.clone_from(&query);
                doc_req.limit = lim_u32;
                let doc_ids = self.search_documents(doc_req)?.local_ids;
                let mut storage = HostStoragePort::new(self.host);
                let mut ctr_ids =
                    search_containers_hybrid(&mut storage, &query, limit).map_err(|err| {
                        EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err))
                    })?;
                if !ctr_ids.is_empty() {
                    let shown = shown_container_ids(&mut storage)
                        .map_err(EngineProtoError::from_cmd_err)?;
                    ctr_ids.retain(|id| shown.contains(id));
                }
                (doc_ids, ctr_ids)
            }
            None => (Vec::new(), Vec::new()),
        };
        let (pending_download_count, recovery_folder_count) =
            resolve_slice_badge_counts(self.host, self.state, org_filter.as_deref())
                .map_err(EngineProtoError::from_cmd_err)?;
        Ok(ExplorerSliceState {
            containers,
            documents,
            search_document_ids,
            search_container_ids,
            pending_download_count: usize_to_u64(pending_download_count),
            recovery_folder_count: usize_to_u64(recovery_folder_count),
        })
    }

    fn build_document_session_slice_proto(
        &mut self,
        p: &DocumentSessionSliceParams,
    ) -> Result<DocumentSessionSliceState, EngineProtoError> {
        let Some(local_id) =
            validate_opt_non_empty(p.local_id.as_deref(), "localId")?.map(str::to_owned)
        else {
            return Ok(DocumentSessionSliceState {
                local_id: None,
                document: None,
                container_ids: Vec::new(),
                attribution_spans: Vec::new(),
                peer_writers: std::collections::HashMap::new(),
                attribution_baseline_peers: Vec::new(),
            });
        };
        let document = match self.read_document(ReadDocumentRequest {
            local_id: local_id.clone(),
        }) {
            Ok(doc) => Some(doc),
            Err(err) if err.code == ErrorCode::NotFound => None,
            Err(err) => return Err(err),
        };
        let container_ids = self
            .list_document_container_links(ListDocumentContainerLinksRequest {
                local_id: local_id.clone(),
            })?
            .container_ids;
        let attribution = read_document_slice_attribution_proto(self.host, self.state, &local_id)?;
        Ok(DocumentSessionSliceState {
            local_id: Some(local_id),
            document,
            container_ids,
            attribution_spans: attribution.spans,
            peer_writers: attribution.peer_writers,
            attribution_baseline_peers: attribution.baseline_peers,
        })
    }

    fn build_document_history_slice_proto(
        &mut self,
        p: &DocumentHistorySliceParams,
    ) -> Result<DocumentHistorySliceState, EngineProtoError> {
        let Some(local_id) =
            validate_opt_non_empty(p.local_id.as_deref(), "localId")?.map(str::to_owned)
        else {
            return Ok(DocumentHistorySliceState {
                local_id: None,
                updates: Vec::new(),
                attribution_spans: Vec::new(),
            });
        };
        let updates = self
            .list_document_history(ListDocumentHistoryRequest {
                local_id: local_id.clone(),
                include_payloads: p.include_payloads,
                limit: p.limit,
            })?
            .updates;
        let attribution = read_document_slice_attribution_proto(self.host, self.state, &local_id)?;
        Ok(DocumentHistorySliceState {
            local_id: Some(local_id),
            updates,
            attribution_spans: attribution.spans,
        })
    }

    fn build_calendar_slice_proto(
        &mut self,
        p: &CalendarSliceParams,
    ) -> Result<CalendarSliceState, EngineProtoError> {
        let start_date = validate_opt_non_empty(p.start_date.as_deref(), "startDate")?
            .unwrap_or("0000-01-01")
            .to_owned();
        let end_date = validate_opt_non_empty(p.end_date.as_deref(), "endDate")?
            .unwrap_or("9999-12-31")
            .to_owned();
        let items = self
            .query_calendar(QueryCalendarRequest {
                start_date: start_date.clone(),
                end_date: end_date.clone(),
                ..Default::default()
            })?
            .items;
        Ok(CalendarSliceState {
            start_date,
            end_date,
            items,
        })
    }

    fn build_sync_queues_slice_proto(
        &mut self,
        p: SyncQueuesSliceParams,
    ) -> Result<SyncQueuesSliceState, EngineProtoError> {
        let intents = self
            .list_local_intents(ListLocalIntentsRequest {
                lane: p.lane,
                status: p.status,
                limit: p.limit,
            })?
            .intents;
        let notices = self
            .list_local_sync_notices(ListLocalSyncNoticesRequest {})?
            .notices;
        let sync_status = self
            .state
            .sync
            .as_ref()
            .map(|rt| encode_sync_status_proto(rt, &[], None));
        let (pending_download_count, recovery_folder_count) =
            resolve_slice_badge_counts(self.host, self.state, None)
                .map_err(EngineProtoError::from_cmd_err)?;
        let orphaned_document_count = resolve_orphaned_document_count(self.host, self.state)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(SyncQueuesSliceState {
            sync_status,
            intents,
            notices,
            pending_download_count: usize_to_u64(pending_download_count),
            recovery_folder_count: usize_to_u64(recovery_folder_count),
            orphaned_document_count: usize_to_u64(orphaned_document_count),
        })
    }

    fn build_org_manager_slice_proto(
        &mut self,
        p: OrgManagerSliceParams,
    ) -> Result<OrgManagerSliceState, EngineProtoError> {
        let pauses = self.list_org_sync_pauses(ListOrgSyncPausesRequest {})?;
        let read_model =
            match validate_opt_non_empty(p.organization_id.as_deref(), "organizationId")?
                .map(str::to_owned)
            {
                Some(organization_id) => {
                    self.get_org_read_model(GetOrgReadModelRequest {
                        organization_id,
                        requester_user_id: p.requester_user_id,
                    })?
                    .read_model
                }
                None => None,
            };
        Ok(OrgManagerSliceState {
            paused_organization_ids: pauses.paused_organization_ids,
            resume_resets: pauses.resume_resets,
            read_model,
        })
    }

    fn build_favorites_slice_proto(
        &mut self,
        p: &FavoritesSliceParams,
    ) -> Result<FavoritesSliceState, EngineProtoError> {
        let container_ids = validate_favorite_ids(&p.container_ids, "containerIds")?;
        let doc_ids = validate_favorite_ids(&p.document_local_ids, "documentLocalIds")?;
        let mut storage = HostStoragePort::new(self.host);
        let mut found_containers = Vec::new();
        for cid in container_ids {
            if let Some(c) = get_container(&mut storage, cid)
                .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?
            {
                found_containers.push(c);
            }
        }
        if !found_containers.is_empty() {
            let shown =
                shown_container_ids(&mut storage).map_err(EngineProtoError::from_cmd_err)?;
            found_containers.retain(|it| shown.contains(&it.id));
        }
        let containers = build_container_summaries(
            &mut storage,
            &found_containers,
            &mut self.state.primary_doc_cache,
        )
        .map_err(EngineProtoError::from_cmd_err)?
        .into_iter()
        .map(encode_container_summary)
        .collect();
        let mut found_docs = Vec::new();
        for lid in doc_ids {
            if let Some(d) = get_document_projection(&mut storage, lid)
                .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?
            {
                found_docs.push(d);
            }
        }
        let documents = encode_rich_document_summaries_proto(&mut storage, &found_docs)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(FavoritesSliceState {
            containers,
            documents,
        })
    }

    fn build_contacts_slice_proto(
        &mut self,
        p: ContactsSliceParams,
    ) -> Result<ContactsSliceState, EngineProtoError> {
        let contacts = self
            .list_contacts(ListContactsRequest {
                container_id: p.container_id,
                limit: p.limit,
            })?
            .contacts;
        Ok(ContactsSliceState { contacts })
    }

    fn build_system_monitor_slice_proto(
        &mut self,
        p: SystemMonitorSliceParams,
    ) -> Result<SystemMonitorSliceState, EngineProtoError> {
        let incident_limit = validate_opt_limit(p.incident_limit, "incidentLimit", 50, 500)?;
        let intent_limit = validate_opt_limit(p.intent_limit, "intentLimit", 100, 500)?;
        let pauses = self.list_org_sync_pauses(ListOrgSyncPausesRequest {})?;
        let recent_incidents = self
            .list_security_incidents(ListSecurityIncidentsRequest {
                limit: Some(usize_to_u32(incident_limit)),
            })?
            .incidents;
        let recent_intents = self
            .list_local_intents(ListLocalIntentsRequest {
                lane: None,
                status: None,
                limit: Some(usize_to_u32(intent_limit)),
            })?
            .intents;
        let recent_notices = self
            .list_local_sync_notices(ListLocalSyncNoticesRequest {})?
            .notices;
        let sync_status = self
            .state
            .sync
            .as_ref()
            .map(|rt| encode_sync_status_proto(rt, &[], None));
        let group_key_refusals = self
            .state
            .sync
            .as_ref()
            .map(|rt| {
                rt.shared_org_rotation
                    .refusals()
                    .into_iter()
                    .map(|r| GroupKeyRefusalSummary {
                        organization_id: r.organization_id,
                        group_id: r.group_id,
                        user_id: r.user_id,
                        reason: r.reason,
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(SystemMonitorSliceState {
            version: tearleads_core::CORE_VERSION.to_owned(),
            schema_version: LOCAL_SCHEMA_LATEST_VERSION,
            table_count: usize_to_u32(all_tables().len()),
            sync_status,
            paused_organization_ids: pauses.paused_organization_ids,
            recent_incidents,
            recent_intents,
            recent_notices,
            group_key_refusals,
        })
    }
}

impl<H: EngineHostCallbacks> EngineSliceServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn list_slice_revisions(
        &mut self,
        _request: ListSliceRevisionsRequest,
    ) -> Result<ListSliceRevisionsResponse, Self::Error> {
        let revisions = self
            .state
            .all_slice_revisions()
            .into_iter()
            .map(|(slice, rev)| SliceRevisionEntry {
                slice: slice.key().to_owned(),
                revision: rev.0,
            })
            .collect();
        Ok(ListSliceRevisionsResponse { revisions })
    }

    fn get_slice_snapshot(
        &mut self,
        request: GetSliceSnapshotRequest,
    ) -> Result<GetSliceSnapshotResponse, Self::Error> {
        use get_slice_snapshot_request::Params as P;
        use get_slice_snapshot_response::State as S;
        let Some(params) = request.params else {
            return Err(EngineProtoError::invalid_argument(
                "missing required 'params' oneof identifying the viewmodel slice",
            ));
        };
        let (slice, state) = match params {
            P::Runtime(_) => (
                SliceId::Runtime,
                S::Runtime(self.build_runtime_slice_proto()?),
            ),
            P::Explorer(p) => (
                SliceId::Explorer,
                S::Explorer(self.build_explorer_slice_proto(&p)?),
            ),
            P::DocumentSession(p) => (
                SliceId::DocumentSession,
                S::DocumentSession(self.build_document_session_slice_proto(&p)?),
            ),
            P::DocumentHistory(p) => (
                SliceId::DocumentHistory,
                S::DocumentHistory(self.build_document_history_slice_proto(&p)?),
            ),
            P::Calendar(p) => (
                SliceId::Calendar,
                S::Calendar(self.build_calendar_slice_proto(&p)?),
            ),
            P::SyncQueues(p) => (
                SliceId::SyncQueues,
                S::SyncQueues(self.build_sync_queues_slice_proto(p)?),
            ),
            P::OrgManager(p) => (
                SliceId::OrgManager,
                S::OrgManager(self.build_org_manager_slice_proto(p)?),
            ),
            P::Favorites(p) => (
                SliceId::Favorites,
                S::Favorites(self.build_favorites_slice_proto(&p)?),
            ),
            P::Contacts(p) => (
                SliceId::Contacts,
                S::Contacts(self.build_contacts_slice_proto(p)?),
            ),
            P::SystemMonitor(p) => (
                SliceId::SystemMonitor,
                S::SystemMonitor(self.build_system_monitor_slice_proto(p)?),
            ),
        };
        Ok(GetSliceSnapshotResponse {
            slice: slice.key().to_owned(),
            revision: self.state.slice_revision(slice).0,
            state: Some(state),
        })
    }
}
