//! Stateful Protobuf handler tests for `EngineSliceService/GetSliceSnapshot`,
//! `EngineSyncService`, and `EngineRemoteWorkflowService`.

use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_proto::engine::v1::{
    BootstrapLocalRootContainerRequest, BootstrapLocalRootContainerResponse, CalendarSliceParams,
    ClearRemoteSyncStateRequest, ClearRemoteSyncStateResponse, ContactsSliceParams,
    DocumentHistorySliceParams, DocumentSessionSliceParams, ExplorerSliceParams,
    FavoritesSliceParams, GetSliceSnapshotRequest, GetSliceSnapshotResponse, GetSyncStatusRequest,
    GetSyncStatusResponse, InstallBlobKeyRequest, InstallBlobKeyResponse, OrgManagerSliceParams,
    RemoteAuthWorkflowOperation, RemoteAuthWorkflowRequest, RemoteAuthWorkflowResponse,
    RemoteContainerMutationRequest, RemoteOrgWorkflowRequest, RemoteRootAdminRequest,
    RemoteRootAdminResponse, RootAdminOperation, RuntimeSliceParams, SaveDocumentRequest,
    SaveDocumentResponse, SeedLocalSyncRefusalsRequest, SeedLocalSyncRefusalsResponse,
    SyncAuthorCredentials, SyncDeliverHttpErrorRequest, SyncDeliverHttpErrorResponse,
    SyncDeliverHttpResponseRequest, SyncDeliverHttpResponseResponse, SyncFetchPurgeProofRequest,
    SyncFetchPurgeProofResponse, SyncHttpHeader, SyncInitRequest, SyncInitResponse,
    SyncInstallCredentialsRequest, SyncInstallCredentialsResponse, SyncLifecycle,
    SyncListDocumentAttachmentsRequest, SyncListDocumentAttachmentsResponse, SyncLoginWsTicket,
    SyncLogoutRequest, SyncLogoutResponse, SyncOnTimerRequest, SyncOnTimerResponse,
    SyncOnWsCloseRequest, SyncOnWsCloseResponse, SyncOnWsFrameRequest, SyncOnWsFrameResponse,
    SyncOnWsOpenRequest, SyncOnWsOpenResponse, SyncPullDocumentPageRequest,
    SyncPullDocumentPageResponse, SyncQueryContainerProjectionsRequest,
    SyncQueryContainerProjectionsResponse, SyncQueuesSliceParams, SyncRefreshRootLaneRequest,
    SyncRefreshRootLaneResponse, SyncRequestAttachmentSyncRequest,
    SyncRequestAttachmentSyncResponse, SyncRequestCrawlRequest, SyncRequestCrawlResponse,
    SyncRequestDocumentSyncRequest, SyncRequestDocumentSyncResponse, SyncSetOnlineRequest,
    SyncSetOnlineResponse, SyncSetSessionRequest, SyncSetSessionResponse, SyncStatus,
    SyncStepRequest, SyncStepResponse, SystemMonitorSliceParams, TakeRemoteWorkflowResultRequest,
    TakeRemoteWorkflowResultResponse, get_slice_snapshot_request, get_slice_snapshot_response,
    host_effect,
};
use tearleads_proto::v1::ErrorCode;
use tearleads_viewmodels::slice::SliceId;

use crate::tests_proto_containers::TestRes;
use crate::tests_proto_dispatch::ProtoHarness;

fn slice_rpc(name: &str) -> String {
    format!("tearleads.engine.v1.EngineSliceService/{name}")
}

fn sync_rpc(name: &str) -> String {
    format!("tearleads.engine.v1.EngineSyncService/{name}")
}

fn remote_rpc(name: &str) -> String {
    format!("tearleads.engine.v1.EngineRemoteWorkflowService/{name}")
}

pub(crate) fn init_authed_sync(h: &mut ProtoHarness) -> TestRes<()> {
    let init: SyncInitResponse = h.call(
        &sync_rpc("SyncInit"),
        &SyncInitRequest {
            api_origin: "https://api.example".to_owned(),
            app_kind: Some("documents".to_owned()),
            user_id: "alice".to_owned(),
            device_id: "dev-a".to_owned(),
        },
    )?;
    assert_eq!(
        init.status.as_ref().map(|s| s.lifecycle),
        Some(SyncLifecycle::Active as i32)
    );
    let sess: SyncSetSessionResponse = h.call(
        &sync_rpc("SyncSetSession"),
        &SyncSetSessionRequest {
            user_id: "alice".to_owned(),
            token: "tok-1".to_owned(),
            issued_at_ms: 1_775_044_800_000,
            login_ws_ticket: Some(SyncLoginWsTicket {
                ticket: "ws-1".to_owned(),
                issued_at_ms: 1_775_044_800_000,
            }),
        },
    )?;
    assert!(sess.status.as_ref().is_some_and(|s| s.authenticated));
    Ok(())
}

fn slice_snapshot_cases() -> Vec<(get_slice_snapshot_request::Params, &'static str)> {
    use get_slice_snapshot_request::Params as P;
    vec![
        (P::Runtime(RuntimeSliceParams {}), "runtime"),
        (
            P::Explorer(ExplorerSliceParams {
                organization_id: Some("org-sl".to_owned()),
                container_id: Some("root-sl".to_owned()),
                search_query: Some("Hello".to_owned()),
                limit: Some(25),
            }),
            "explorer",
        ),
        (
            P::DocumentSession(DocumentSessionSliceParams {
                local_id: Some("doc-sl".to_owned()),
            }),
            "document-session",
        ),
        (
            P::DocumentHistory(DocumentHistorySliceParams {
                local_id: Some("doc-sl".to_owned()),
                include_payloads: false,
                limit: Some(10),
            }),
            "document-history",
        ),
        (
            P::Calendar(CalendarSliceParams {
                start_date: Some("2026-01-01".to_owned()),
                end_date: Some("2026-12-31".to_owned()),
            }),
            "calendar",
        ),
        (
            P::SyncQueues(SyncQueuesSliceParams::default()),
            "sync-queues",
        ),
        (
            P::OrgManager(OrgManagerSliceParams {
                organization_id: Some("org-sl".to_owned()),
                requester_user_id: None,
            }),
            "org-manager",
        ),
        (
            P::Favorites(FavoritesSliceParams {
                container_ids: vec!["root-sl".to_owned()],
                document_local_ids: vec!["doc-sl".to_owned()],
            }),
            "favorites",
        ),
        (P::Contacts(ContactsSliceParams::default()), "contacts"),
        (
            P::SystemMonitor(SystemMonitorSliceParams::default()),
            "system-monitor",
        ),
    ]
}

#[test]
fn slice_service_get_slice_snapshot_covers_all_ten_slices() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let mut boot_sl = BootstrapLocalRootContainerRequest::default();
    boot_sl.container_id = Some("root-sl".to_owned());
    boot_sl.organization_id = Some("org-sl".to_owned());
    let _: BootstrapLocalRootContainerResponse = h.call(
        "tearleads.engine.v1.EngineContainerService/BootstrapLocalRootContainer",
        &boot_sl,
    )?;
    let mut save_req = SaveDocumentRequest::default();
    save_req.local_id = "doc-sl".to_owned();
    save_req.document_kind = Some("note".to_owned());
    save_req.container_id = Some("root-sl".to_owned());
    save_req.organization_id = Some("org-sl".to_owned());
    save_req.runtime_peer_seed = "seed-sl".to_owned();
    save_req.text = Some("Hello slice".to_owned());
    let _: SaveDocumentResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_req,
    )?;

    for (params, expected_slice) in slice_snapshot_cases() {
        let resp: GetSliceSnapshotResponse = h.call(
            &slice_rpc("GetSliceSnapshot"),
            &GetSliceSnapshotRequest {
                params: Some(params),
            },
        )?;
        assert_eq!(resp.slice, expected_slice);
        assert!(resp.state.is_some());
        if expected_slice == "explorer" {
            let Some(get_slice_snapshot_response::State::Explorer(ex)) = resp.state else {
                return Err("expected Explorer state".into());
            };
            assert_eq!(ex.containers.len(), 1);
            assert_eq!(ex.documents.len(), 1);
            assert_eq!(ex.search_document_ids, vec!["doc-sl".to_owned()]);
        }
    }

    h.expect_err(
        &slice_rpc("GetSliceSnapshot"),
        &GetSliceSnapshotRequest { params: None },
        ErrorCode::InvalidArgument,
    )?;
    Ok(())
}

fn exercise_sync_transport_events(h: &mut ProtoHarness) -> TestRes<()> {
    let _: SyncStepResponse = h.call(&sync_rpc("SyncStep"), &SyncStepRequest {})?;
    let _: SyncDeliverHttpErrorResponse = h.call(
        &sync_rpc("SyncDeliverHttpError"),
        &SyncDeliverHttpErrorRequest {
            request_id: 999,
            message: "net down".to_owned(),
            response_rejected: false,
        },
    )?;
    let _: SyncDeliverHttpResponseResponse = h.call(
        &sync_rpc("SyncDeliverHttpResponse"),
        &SyncDeliverHttpResponseRequest {
            request_id: 999,
            status: 200,
            headers: vec![SyncHttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: b"{}".to_vec(),
        },
    )?;
    let _: SyncOnWsOpenResponse = h.call(&sync_rpc("SyncOnWsOpen"), &SyncOnWsOpenRequest {})?;
    let _: SyncOnWsFrameResponse = h.call(
        &sync_rpc("SyncOnWsFrame"),
        &SyncOnWsFrameRequest {
            text: "{}".to_owned(),
        },
    )?;
    let _: SyncOnWsCloseResponse = h.call(
        &sync_rpc("SyncOnWsClose"),
        &SyncOnWsCloseRequest { code: Some(1000) },
    )?;
    let _: SyncOnTimerResponse = h.call(
        &sync_rpc("SyncOnTimer"),
        &SyncOnTimerRequest { timer_id: 42 },
    )?;
    let _: SyncSetOnlineResponse = h.call(
        &sync_rpc("SyncSetOnline"),
        &SyncSetOnlineRequest { online: false },
    )?;
    let _: SyncSetOnlineResponse = h.call(
        &sync_rpc("SyncSetOnline"),
        &SyncSetOnlineRequest { online: true },
    )?;
    Ok(())
}

#[test]
fn sync_service_lifecycle_credentials_events_and_reset() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    init_authed_sync(&mut h)?;

    let (pk, sk) = ml_dsa87_keygen(&[0x33; 32])?;
    let mut cred_req = SyncInstallCredentialsRequest::default();
    cred_req.author = Some(SyncAuthorCredentials {
        organization_id: "org-1".to_owned(),
        signer_user_id: "alice".to_owned(),
        signer_device_id: Some("dev-a".to_owned()),
        use_enrolled_device_signer: false,
        signer_public_key: Some(pk),
        signer_secret_key: Some(sk),
    });
    cred_req.runtime_peer_seed = "seed-1".to_owned();
    let creds: SyncInstallCredentialsResponse =
        h.call(&sync_rpc("SyncInstallCredentials"), &cred_req)?;
    assert!(
        creds
            .status
            .as_ref()
            .is_some_and(|s| s.credentials_installed)
    );

    let _: SyncRequestCrawlResponse = h.call(
        &sync_rpc("SyncRequestCrawl"),
        &SyncRequestCrawlRequest {
            parent_id: None,
            container_id: None,
            reset_backoff: false,
        },
    )?;
    let _: SyncRefreshRootLaneResponse = h.call(
        &sync_rpc("SyncRefreshRootLane"),
        &SyncRefreshRootLaneRequest {
            confirm_root_child_listing: true,
            include_active_root_child_lane: false,
            organization_id: None,
        },
    )?;
    let _: SyncRequestDocumentSyncResponse = h.call(
        &sync_rpc("SyncRequestDocumentSync"),
        &SyncRequestDocumentSyncRequest {
            local_id: "l-1".to_owned(),
            document_id: "d-1".to_owned(),
            if_needed: false,
        },
    )?;
    let _: SyncRequestAttachmentSyncResponse = h.call(
        &sync_rpc("SyncRequestAttachmentSync"),
        &SyncRequestAttachmentSyncRequest {
            local_id: "l-1".to_owned(),
            document_id: "d-1".to_owned(),
        },
    )?;
    let status: GetSyncStatusResponse =
        h.call(&sync_rpc("GetSyncStatus"), &GetSyncStatusRequest {})?;
    assert!(status.status.is_some());
    exercise_sync_transport_events(&mut h)?;

    let reset: ClearRemoteSyncStateResponse = h.call(
        &sync_rpc("ClearRemoteSyncState"),
        &ClearRemoteSyncStateRequest {
            organization_id: "org-1".to_owned(),
            now_iso: None,
            replacement: None,
        },
    )?;
    assert_eq!(reset.reset_document_count, 0);

    let out: SyncLogoutResponse = h.call(
        &sync_rpc("SyncLogout"),
        &SyncLogoutRequest {
            revoke_session: Some(false),
        },
    )?;
    assert_eq!(
        out.status.as_ref().map(|s| s.lifecycle),
        Some(SyncLifecycle::LoggedOut as i32)
    );
    Ok(())
}

fn cancel_pending_http(
    h: &mut ProtoHarness,
    status: Option<&tearleads_proto::engine::v1::SyncStatus>,
    label: &str,
) -> TestRes<()> {
    let req_id = status
        .and_then(|s| s.pending_http_request_id)
        .ok_or_else(|| format!("expected pending HTTP request for {label}"))?;
    let _: SyncDeliverHttpErrorResponse = h.call(
        &sync_rpc("SyncDeliverHttpError"),
        &SyncDeliverHttpErrorRequest {
            request_id: req_id,
            message: format!("cancel {label}"),
            response_rejected: false,
        },
    )?;
    Ok(())
}

#[test]
fn sync_service_workflow_queries_and_unwrap_validation() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    init_authed_sync(&mut h)?;

    let pull: SyncPullDocumentPageResponse = h.call(
        &sync_rpc("SyncPullDocumentPage"),
        &SyncPullDocumentPageRequest {
            document_id: "doc-p1".to_owned(),
            content_key_epoch: 1,
            expected_link_set_manifest_hash: "a".repeat(64),
            expected_target_hash: "b".repeat(64),
            ..Default::default()
        },
    )?;
    cancel_pending_http(&mut h, pull.status.as_ref(), "pull")?;

    let proof: SyncFetchPurgeProofResponse = h.call(
        &sync_rpc("SyncFetchPurgeProof"),
        &SyncFetchPurgeProofRequest {
            document_id: "doc-p1".to_owned(),
            checkpoint_manifest_hash: None,
        },
    )?;
    cancel_pending_http(&mut h, proof.status.as_ref(), "proof")?;

    let atts: SyncListDocumentAttachmentsResponse = h.call(
        &sync_rpc("SyncListDocumentAttachments"),
        &SyncListDocumentAttachmentsRequest {
            document_id: "doc-p1".to_owned(),
        },
    )?;
    cancel_pending_http(&mut h, atts.status.as_ref(), "attachments")?;

    let proj: SyncQueryContainerProjectionsResponse = h.call(
        &sync_rpc("SyncQueryContainerProjections"),
        &SyncQueryContainerProjectionsRequest {
            container_ids: vec!["ctr-1".to_owned()],
            include_metadata_document: false,
            bypass_cache: true,
        },
    )?;
    cancel_pending_http(&mut h, proj.status.as_ref(), "projections")?;

    h.expect_err(
        &sync_rpc("OpenGroupName"),
        &tearleads_proto::engine::v1::OpenGroupNameRequest {
            organization_id: "org-1".to_owned(),
            group_id: "group-1".to_owned(),
            state_hash: "a".repeat(64),
            projection_json: Some("not-json".to_owned()),
            caller_keys: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    Ok(())
}

pub(crate) fn find_send_http_request_id(status: Option<&SyncStatus>) -> Option<u64> {
    status?.effects.iter().find_map(|e| match &e.effect {
        Some(host_effect::Effect::SendHttp(h_eff)) => Some(h_eff.request_id),
        _ => None,
    })
}

#[test]
fn remote_service_workflows_claim_and_seed_refusals() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    init_authed_sync(&mut h)?;

    let mut auth_req = RemoteAuthWorkflowRequest::default();
    auth_req.operation = RemoteAuthWorkflowOperation::TwoFactorStatus.into();
    let auth: RemoteAuthWorkflowResponse = h.call(&remote_rpc("RemoteAuthWorkflow"), &auth_req)?;
    let http_req = find_send_http_request_id(auth.status.as_ref())
        .ok_or("expected SendHttp effect for twoFactorStatus")?;
    let _: SyncDeliverHttpErrorResponse = h.call(
        &sync_rpc("SyncDeliverHttpError"),
        &SyncDeliverHttpErrorRequest {
            request_id: http_req,
            message: "abort".to_owned(),
            response_rejected: false,
        },
    )?;

    let mut root_req = RemoteRootAdminRequest::default();
    root_req.is_root = true;
    root_req.operation = RootAdminOperation::ListJobs.into();
    let root: RemoteRootAdminResponse = h.call(&remote_rpc("RemoteRootAdmin"), &root_req)?;
    assert!(
        root.status
            .as_ref()
            .and_then(|s| s.pending_http_request_id)
            .is_some()
    );

    h.expect_err(
        &remote_rpc("RemoteContainerMutation"),
        &RemoteContainerMutationRequest::default(),
        ErrorCode::InvalidArgument,
    )?;
    h.expect_err(
        &remote_rpc("RemoteOrgWorkflow"),
        &RemoteOrgWorkflowRequest::default(),
        ErrorCode::InvalidArgument,
    )?;

    let claimed: TakeRemoteWorkflowResultResponse = h.call(
        &remote_rpc("TakeRemoteWorkflowResult"),
        &TakeRemoteWorkflowResultRequest {
            workflow_id: 99,
            claim_token: "abcdefghijklmnop1234".to_owned(),
        },
    )?;
    assert!(!claimed.found);

    // SeedLocalSyncRefusals requires allowLocalSeeding: true via InstallBlobKey.
    let (_, sk) = ml_dsa87_keygen(&[0x77; 32])?;
    let seed_req = SeedLocalSyncRefusalsRequest {
        organization_id: "org-seed".to_owned(),
        root_id: "root-seed".to_owned(),
        target_folder_id: None,
        signing_private_key: sk,
        include_local_sync_notice: Some(true),
    };
    h.expect_err(
        &remote_rpc("SeedLocalSyncRefusals"),
        &seed_req,
        ErrorCode::InvalidArgument,
    )?;

    let _: InstallBlobKeyResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &InstallBlobKeyRequest {
            blob_key: vec![0x22; 32],
            blob_namespace: "ns-seed".to_owned(),
            allow_local_seeding: true,
        },
    )?;
    let mut boot_seed = BootstrapLocalRootContainerRequest::default();
    boot_seed.container_id = Some("root-seed".to_owned());
    boot_seed.organization_id = Some("org-seed".to_owned());
    let _: BootstrapLocalRootContainerResponse = h.call(
        "tearleads.engine.v1.EngineContainerService/BootstrapLocalRootContainer",
        &boot_seed,
    )?;
    let rev_before = h.state.slice_revision(SliceId::SyncQueues).0;
    let seeded: SeedLocalSyncRefusalsResponse =
        h.call(&remote_rpc("SeedLocalSyncRefusals"), &seed_req)?;
    assert!(seeded.fixture_count > 0);
    assert!(seeded.notice_id.is_some());
    assert!(h.state.slice_revision(SliceId::SyncQueues).0 > rev_before);
    Ok(())
}
