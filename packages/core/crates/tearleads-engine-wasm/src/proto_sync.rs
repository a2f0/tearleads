//! Stateful Protobuf handlers for `EngineSyncService`.

use tearleads_client::ports::PortError;
use tearleads_engine::sync::coordinator::SyncEngineConfig;
use tearleads_engine::sync::document_sync_wire::DocumentPullFrontier;
use tearleads_engine::sync::http::{LoginWsTicket, SessionContext};
use tearleads_proto::engine::v1::{
    ClearRemoteSyncStateRequest, ClearRemoteSyncStateResponse, EngineSyncServiceHandler,
    GetSyncStatusRequest, GetSyncStatusResponse, OpenGroupNameRequest, OpenGroupNameResponse,
    SyncDeliverHttpErrorRequest, SyncDeliverHttpErrorResponse, SyncDeliverHttpResponseRequest,
    SyncDeliverHttpResponseResponse, SyncFetchPurgeProofRequest, SyncFetchPurgeProofResponse,
    SyncInitRequest, SyncInitResponse, SyncInstallCredentialsRequest,
    SyncInstallCredentialsResponse, SyncListDocumentAttachmentsRequest,
    SyncListDocumentAttachmentsResponse, SyncLogoutRequest, SyncLogoutResponse, SyncOnTimerRequest,
    SyncOnTimerResponse, SyncOnWsCloseRequest, SyncOnWsCloseResponse, SyncOnWsFrameRequest,
    SyncOnWsFrameResponse, SyncOnWsOpenRequest, SyncOnWsOpenResponse, SyncPullDocumentPageRequest,
    SyncPullDocumentPageResponse, SyncQueryContainerProjectionsRequest,
    SyncQueryContainerProjectionsResponse, SyncRefreshRootLaneRequest, SyncRefreshRootLaneResponse,
    SyncRequestAttachmentSyncRequest, SyncRequestAttachmentSyncResponse, SyncRequestCrawlRequest,
    SyncRequestCrawlResponse, SyncRequestDocumentSyncRequest, SyncRequestDocumentSyncResponse,
    SyncSetOnlineRequest, SyncSetOnlineResponse, SyncSetSessionRequest, SyncSetSessionResponse,
    SyncStepRequest, SyncStepResponse,
};

use crate::commands_sync_creds::install_credentials_core;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};
use crate::proto_group_names::handle_open_group_name;
use crate::proto_sync_creds::decode_install_credentials_request;
pub(crate) use crate::proto_sync_helpers::{
    SYNC_LIFECYCLE_SLICES, decode_http_response_proto, encode_current_status,
    finalize_sync_delta_slices, finalize_sync_workflow_slices, handle_clear_remote_sync_state,
    init_sync_runtime_core, request_crawl_core, require_sync, require_sync_started,
    set_sync_session_core, split_sync,
};
use crate::proto_sync_status::encode_sync_status_proto;
use crate::sync_effects::{MAX_SYNC_HTTP_BLOB_BODY_BYTES, MAX_SYNC_HTTP_BODY_BYTES};

impl<H: EngineHostCallbacks> EngineSyncServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn sync_init(&mut self, request: SyncInitRequest) -> Result<SyncInitResponse, Self::Error> {
        let api_origin = require_non_empty(&request.api_origin, "apiOrigin")?.to_owned();
        let app_kind = validate_opt_non_empty(request.app_kind.as_deref(), "appKind")?
            .unwrap_or("documents")
            .to_owned();
        let user_id = require_non_empty(&request.user_id, "userId")?.to_owned();
        let device_id = require_non_empty(&request.device_id, "deviceId")?.to_owned();
        let rt = init_sync_runtime_core(
            self.state,
            SyncEngineConfig {
                api_origin,
                app_kind,
                user_id,
                device_id,
            },
        );
        let status = Some(encode_sync_status_proto(rt, &[], None));
        self.state.bump_slices(SYNC_LIFECYCLE_SLICES);
        Ok(SyncInitResponse { status })
    }

    fn sync_set_session(
        &mut self,
        request: SyncSetSessionRequest,
    ) -> Result<SyncSetSessionResponse, Self::Error> {
        let user_id = require_non_empty(&request.user_id, "userId")?.to_owned();
        let token = require_non_empty(&request.token, "token")?.to_owned();
        let login_ws_ticket = match request.login_ws_ticket.as_ref() {
            None => None,
            Some(t) => Some(LoginWsTicket {
                ticket: require_non_empty(&t.ticket, "ticket")?.to_owned(),
                issued_at_ms: t.issued_at_ms,
            }),
        };
        let rt = set_sync_session_core(
            self.host,
            self.state,
            SessionContext {
                user_id,
                token,
                issued_at_ms: request.issued_at_ms,
                login_ws_ticket,
            },
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        let status = Some(encode_sync_status_proto(rt, &[], None));
        self.state.bump_slices(SYNC_LIFECYCLE_SLICES);
        Ok(SyncSetSessionResponse { status })
    }

    fn sync_install_credentials(
        &mut self,
        request: SyncInstallCredentialsRequest,
    ) -> Result<SyncInstallCredentialsResponse, Self::Error> {
        let is_installed = || {
            self.state
                .sync
                .as_ref()
                .is_some_and(|it| it.executor.is_some())
        };
        if request.only_if_missing && is_installed() {
            let status = encode_current_status(self.state, &[], None)?;
            return Ok(SyncInstallCredentialsResponse { status });
        }
        let input = decode_install_credentials_request(&request)?;
        let effects = install_credentials_core(self.host, self.state, input)
            .map_err(EngineProtoError::from_cmd_err)?;
        let status = encode_current_status(self.state, &effects, None)?;
        self.state.bump_slices(SYNC_LIFECYCLE_SLICES);
        Ok(SyncInstallCredentialsResponse { status })
    }

    fn sync_request_crawl(
        &mut self,
        request: SyncRequestCrawlRequest,
    ) -> Result<SyncRequestCrawlResponse, Self::Error> {
        let parent_id =
            validate_opt_non_empty(request.parent_id.as_deref(), "parentId")?.map(str::to_owned);
        let container_id = validate_opt_non_empty(request.container_id.as_deref(), "containerId")?
            .map(str::to_owned);
        let retry_item_id =
            validate_opt_non_empty(request.retry_item_id.as_deref(), "retryItemId")?;
        let rt = request_crawl_core(
            self.host,
            self.state,
            parent_id,
            container_id,
            request.reset_backoff,
            retry_item_id,
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        let status = Some(encode_sync_status_proto(rt, &[], None));
        self.state.bump_slices(SYNC_LIFECYCLE_SLICES);
        Ok(SyncRequestCrawlResponse { status })
    }

    fn sync_refresh_root_lane(
        &mut self,
        request: SyncRefreshRootLaneRequest,
    ) -> Result<SyncRefreshRootLaneResponse, Self::Error> {
        let org_id = validate_opt_non_empty(request.organization_id.as_deref(), "organizationId")?
            .map(str::to_owned);
        let (rt, mut sync_deps) = split_sync(self.state)?;
        let effects = rt
            .refresh_root_lane(
                self.host,
                &mut sync_deps,
                request.confirm_root_child_listing,
                request.include_active_root_child_lane,
                org_id.as_deref(),
            )
            .map_err(EngineProtoError::from_cmd_err)?;
        let status = encode_current_status(self.state, &effects, None)?;
        finalize_sync_workflow_slices(self, &effects, true);
        Ok(SyncRefreshRootLaneResponse { status })
    }

    fn sync_request_document_sync(
        &mut self,
        request: SyncRequestDocumentSyncRequest,
    ) -> Result<SyncRequestDocumentSyncResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?.to_owned();
        let document_id = require_non_empty(&request.document_id, "documentId")?.to_owned();
        let rt = require_sync(self.state)?;
        if request.if_needed {
            let mut storage = HostStoragePort::new(self.host);
            rt.request_document_sync_if_needed(&mut storage, local_id, document_id);
        } else {
            rt.request_document_sync(local_id, document_id);
        }
        let status = Some(encode_sync_status_proto(rt, &[], None));
        self.state.bump_slices(SYNC_LIFECYCLE_SLICES);
        Ok(SyncRequestDocumentSyncResponse { status })
    }

    fn sync_request_attachment_sync(
        &mut self,
        request: SyncRequestAttachmentSyncRequest,
    ) -> Result<SyncRequestAttachmentSyncResponse, Self::Error> {
        let local_id = require_non_empty(&request.local_id, "localId")?.to_owned();
        let document_id = require_non_empty(&request.document_id, "documentId")?.to_owned();
        let rt = require_sync(self.state)?;
        rt.retry_attachment_sync(local_id, document_id);
        let status = Some(encode_sync_status_proto(rt, &[], None));
        self.state.bump_slices(SYNC_LIFECYCLE_SLICES);
        Ok(SyncRequestAttachmentSyncResponse { status })
    }

    fn sync_pull_document_page(
        &mut self,
        request: SyncPullDocumentPageRequest,
    ) -> Result<SyncPullDocumentPageResponse, Self::Error> {
        let frontier = DocumentPullFrontier {
            document_id: require_non_empty(&request.document_id, "documentId")?.to_owned(),
            content_key_epoch: request.content_key_epoch,
            expected_link_set_manifest_hash: require_non_empty(
                &request.expected_link_set_manifest_hash,
                "expectedLinkSetManifestHash",
            )?
            .to_owned(),
            expected_target_hash: require_non_empty(
                &request.expected_target_hash,
                "expectedTargetHash",
            )?
            .to_owned(),
            local_version_vector: validate_opt_non_empty(
                request.local_version_vector.as_deref(),
                "localVersionVector",
            )?
            .map(str::to_owned),
            max_page_updates: request.max_page_updates,
            min_lsn: validate_opt_non_empty(request.min_lsn.as_deref(), "minLsn")?
                .map(str::to_owned),
            processed_through_update_id: validate_opt_non_empty(
                request.processed_through_update_id.as_deref(),
                "processedThroughUpdateId",
            )?
            .map(str::to_owned),
            pull_cursor: validate_opt_non_empty(request.pull_cursor.as_deref(), "pullCursor")?
                .map(str::to_owned),
        };
        let effects = require_sync(self.state)?
            .start_document_pull_page(self.host, frontier)
            .map_err(EngineProtoError::from_cmd_err)?;
        let status = encode_current_status(self.state, &effects, None)?;
        finalize_sync_workflow_slices(self, &effects, true);
        Ok(SyncPullDocumentPageResponse { status })
    }

    fn sync_fetch_purge_proof(
        &mut self,
        request: SyncFetchPurgeProofRequest,
    ) -> Result<SyncFetchPurgeProofResponse, Self::Error> {
        let document_id = require_non_empty(&request.document_id, "documentId")?.to_owned();
        let checkpoint_hash = validate_opt_non_empty(
            request.checkpoint_manifest_hash.as_deref(),
            "checkpointManifestHash",
        )?
        .map(str::to_owned);
        let effects = require_sync_started(self.state)?
            .start_purge_proof_fetch(self.host, document_id, checkpoint_hash)
            .map_err(EngineProtoError::from_cmd_err)?;
        let status = encode_current_status(self.state, &effects, None)?;
        finalize_sync_workflow_slices(self, &effects, true);
        Ok(SyncFetchPurgeProofResponse { status })
    }

    fn sync_list_document_attachments(
        &mut self,
        request: SyncListDocumentAttachmentsRequest,
    ) -> Result<SyncListDocumentAttachmentsResponse, Self::Error> {
        let document_id = require_non_empty(&request.document_id, "documentId")?.to_owned();
        let effects = require_sync_started(self.state)?
            .start_document_attachments_list(self.host, document_id)
            .map_err(EngineProtoError::from_cmd_err)?;
        let status = encode_current_status(self.state, &effects, None)?;
        finalize_sync_workflow_slices(self, &effects, false);
        Ok(SyncListDocumentAttachmentsResponse { status })
    }

    fn sync_query_container_projections(
        &mut self,
        request: SyncQueryContainerProjectionsRequest,
    ) -> Result<SyncQueryContainerProjectionsResponse, Self::Error> {
        if request.container_ids.is_empty() {
            return Err(EngineProtoError::invalid_argument(
                "'containerIds' must not be empty",
            ));
        }
        if request.container_ids.iter().any(String::is_empty) {
            return Err(EngineProtoError::invalid_argument(
                "every entry in 'containerIds' must be a non-empty string",
            ));
        }
        let (effects, workflow) = require_sync_started(self.state)?
            .start_container_projections_query(
                self.host,
                request.container_ids,
                request.include_metadata_document,
                request.bypass_cache,
            )
            .map_err(EngineProtoError::from_cmd_err)?;
        let status = encode_current_status(self.state, &effects, workflow.as_ref())?;
        finalize_sync_workflow_slices(self, &effects, false);
        Ok(SyncQueryContainerProjectionsResponse { status })
    }

    fn sync_set_online(
        &mut self,
        request: SyncSetOnlineRequest,
    ) -> Result<SyncSetOnlineResponse, Self::Error> {
        let (rt, mut sync_deps) = split_sync(self.state)?;
        let (effects, workflow) = rt.set_online(self.host, &mut sync_deps, request.online);
        let status = encode_current_status(self.state, &effects, workflow.as_ref())?;
        finalize_sync_workflow_slices(self, &effects, true);
        Ok(SyncSetOnlineResponse { status })
    }

    fn get_sync_status(
        &mut self,
        _request: GetSyncStatusRequest,
    ) -> Result<GetSyncStatusResponse, Self::Error> {
        let rt = require_sync(self.state)?;
        Ok(GetSyncStatusResponse {
            status: Some(encode_sync_status_proto(rt, &[], None)),
        })
    }

    fn sync_step(&mut self, _request: SyncStepRequest) -> Result<SyncStepResponse, Self::Error> {
        let prev_fp = self.state.sync_status_proto_fingerprint();
        let (rt, mut sync_deps) = split_sync(self.state)?;
        let effects = rt.step(self.host, &mut sync_deps);
        let status = encode_current_status(self.state, &effects, None)?;
        finalize_sync_delta_slices(self, prev_fp.as_ref(), &effects, true);
        Ok(SyncStepResponse { status })
    }

    fn sync_deliver_http_response(
        &mut self,
        request: SyncDeliverHttpResponseRequest,
    ) -> Result<SyncDeliverHttpResponseResponse, Self::Error> {
        let prev_fp = self.state.sync_status_proto_fingerprint();
        let request_id = request.request_id;
        let (rt, mut sync_deps) = split_sync(self.state)?;
        let max_body = if rt.driver.is_attachment_sync_request(request_id) {
            MAX_SYNC_HTTP_BLOB_BODY_BYTES
        } else {
            MAX_SYNC_HTTP_BODY_BYTES
        };
        let (effects, workflow) = match decode_http_response_proto(request, max_body) {
            Ok(resp) => rt.deliver_http(self.host, &mut sync_deps, request_id, Ok(resp)),
            Err(msg) => rt.deliver_http(
                self.host,
                &mut sync_deps,
                request_id,
                Err(PortError::Io(msg)),
            ),
        };
        let dirty_cache = rt.take_primary_doc_cache_dirty();
        let status = encode_current_status(self.state, &effects, workflow.as_ref())?;
        if dirty_cache {
            self.state.primary_doc_cache.clear();
        }
        finalize_sync_delta_slices(self, prev_fp.as_ref(), &effects, true);
        Ok(SyncDeliverHttpResponseResponse { status })
    }

    fn sync_deliver_http_error(
        &mut self,
        request: SyncDeliverHttpErrorRequest,
    ) -> Result<SyncDeliverHttpErrorResponse, Self::Error> {
        let prev_fp = self.state.sync_status_proto_fingerprint();
        let message = require_non_empty(&request.message, "message")?.to_owned();
        let (rt, mut sync_deps) = split_sync(self.state)?;
        let err = crate::cmd_errors::host_http_error(message, request.response_rejected);
        let (effects, workflow) =
            rt.deliver_http(self.host, &mut sync_deps, request.request_id, Err(err));
        let status = encode_current_status(self.state, &effects, workflow.as_ref())?;
        finalize_sync_delta_slices(self, prev_fp.as_ref(), &effects, true);
        Ok(SyncDeliverHttpErrorResponse { status })
    }

    fn sync_on_ws_open(
        &mut self,
        _request: SyncOnWsOpenRequest,
    ) -> Result<SyncOnWsOpenResponse, Self::Error> {
        let prev_fp = self.state.sync_status_proto_fingerprint();
        let (rt, mut sync_deps) = split_sync(self.state)?;
        let effects = rt
            .on_ws_open(self.host, &mut sync_deps)
            .map_err(EngineProtoError::from_cmd_err)?;
        let status = encode_current_status(self.state, &effects, None)?;
        finalize_sync_delta_slices(self, prev_fp.as_ref(), &effects, true);
        Ok(SyncOnWsOpenResponse { status })
    }

    fn sync_on_ws_frame(
        &mut self,
        request: SyncOnWsFrameRequest,
    ) -> Result<SyncOnWsFrameResponse, Self::Error> {
        let prev_fp = self.state.sync_status_proto_fingerprint();
        let (rt, mut sync_deps) = split_sync(self.state)?;
        let effects = rt
            .on_ws_frame(self.host, &mut sync_deps, &request.text)
            .map_err(EngineProtoError::from_cmd_err)?;
        let status = encode_current_status(self.state, &effects, None)?;
        finalize_sync_delta_slices(self, prev_fp.as_ref(), &effects, true);
        Ok(SyncOnWsFrameResponse { status })
    }

    fn sync_on_ws_close(
        &mut self,
        request: SyncOnWsCloseRequest,
    ) -> Result<SyncOnWsCloseResponse, Self::Error> {
        if request.code.is_some_and(|c| u16::try_from(c).is_err()) {
            return Err(EngineProtoError::invalid_argument(
                "'code' must be a 16-bit integer",
            ));
        }
        let prev_fp = self.state.sync_status_proto_fingerprint();
        let effects = require_sync(self.state)?.on_ws_close(self.host);
        let status = encode_current_status(self.state, &effects, None)?;
        finalize_sync_delta_slices(self, prev_fp.as_ref(), &effects, false);
        Ok(SyncOnWsCloseResponse { status })
    }

    fn sync_on_timer(
        &mut self,
        request: SyncOnTimerRequest,
    ) -> Result<SyncOnTimerResponse, Self::Error> {
        let prev_fp = self.state.sync_status_proto_fingerprint();
        let (rt, mut sync_deps) = split_sync(self.state)?;
        let (effects, workflow) = rt.on_timer(self.host, &mut sync_deps, request.timer_id);
        let status = encode_current_status(self.state, &effects, workflow.as_ref())?;
        finalize_sync_delta_slices(self, prev_fp.as_ref(), &effects, true);
        Ok(SyncOnTimerResponse { status })
    }

    fn sync_logout(
        &mut self,
        request: SyncLogoutRequest,
    ) -> Result<SyncLogoutResponse, Self::Error> {
        let revoke = request.revoke_session.unwrap_or(true);
        let (effects, workflow) = require_sync(self.state)?.logout_with_options(self.host, revoke);
        let status = encode_current_status(self.state, &effects, workflow.as_ref())?;
        self.state.bump_slices(SYNC_LIFECYCLE_SLICES);
        Ok(SyncLogoutResponse { status })
    }

    fn clear_remote_sync_state(
        &mut self,
        request: ClearRemoteSyncStateRequest,
    ) -> Result<ClearRemoteSyncStateResponse, Self::Error> {
        handle_clear_remote_sync_state(self, &request)
    }

    fn open_group_name(
        &mut self,
        request: OpenGroupNameRequest,
    ) -> Result<OpenGroupNameResponse, Self::Error> {
        handle_open_group_name(self, &request)
    }
}
