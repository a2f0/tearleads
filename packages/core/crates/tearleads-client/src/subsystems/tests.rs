use tearleads_proto::Message as _;
use tearleads_proto::client::v1::{
    ConnectAttemptReleaseSource, ConnectAttemptWaitEventKind, ConnectAttemptWaitStatus,
    DeferredEnrollmentRetryEventKind, DeferredEnrollmentRetryStatus, EncryptionKeyScopeMessage,
    HeldCopyCheckEventKind, HeldCopyCheckStatus, HeldCopyFinishResult, HeldHeadEventKind,
    HeldHeadStatus, JudgeLoroOrphanWindowRequest, JudgeLoroOrphanWindowResponse,
    LoroIsolationEventKind, LoroIsolationStatus, LoroOrphanVerdictKind, LoroRuntimeHealthEventKind,
    LoroRuntimeHealthStatus, LoroWindowDrainEventKind, LoroWindowDrainStatus, LoroWindowKind,
    OrganizationCreationStatus, OwedListingReadEventKind, OwedListingReadStatus,
    PairingSessionEventKind, PairingSessionStatus, ReconnectRefreshEventKind,
    ReconnectRefreshOutcome, ReconnectRefreshStatus, RemovedSlotDetachEventKind,
    RemovedSlotDetachStatus, RemovedSlotSightingWrite, TransitionConnectAttemptWaitRequest,
    TransitionConnectAttemptWaitResponse, TransitionDeferredEnrollmentRetryRequest,
    TransitionDeferredEnrollmentRetryResponse, TransitionHeldCopyCheckRequest,
    TransitionHeldCopyCheckResponse, TransitionHeldHeadRequest, TransitionHeldHeadResponse,
    TransitionLoroIsolationRequest, TransitionLoroIsolationResponse,
    TransitionLoroRuntimeHealthRequest, TransitionLoroRuntimeHealthResponse,
    TransitionLoroWindowDrainRequest, TransitionLoroWindowDrainResponse,
    TransitionOrganizationCreationRequest, TransitionOrganizationCreationResponse,
    TransitionOwedListingReadRequest, TransitionOwedListingReadResponse,
    TransitionPairingSessionRequest, TransitionPairingSessionResponse,
    TransitionReconnectRefreshRequest, TransitionReconnectRefreshResponse,
    TransitionRemovedSlotDetachRequest, TransitionRemovedSlotDetachResponse,
    TransitionTreeCatchUpRequest, TransitionTreeCatchUpResponse,
    TransitionUserEncryptionKeysRequest, TransitionUserEncryptionKeysResponse,
    TreeCatchUpEventKind, TreeCatchUpStatus, UserEncryptionKeysEventKind, UserEncryptionKeysStatus,
};
use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse, rpc_response};

use crate::dispatch_bytes;

fn call_rpc<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
    method: &str,
    request: &Req,
) -> Resp {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    };
    let raw = dispatch_bytes(&envelope.encode_to_vec());
    let response = RpcResponse::decode(raw.as_slice()).unwrap();
    match &response.result {
        Some(rpc_response::Result::Payload(bytes)) => Resp::decode(bytes.as_slice()).unwrap(),
        other => panic!("expected payload response, got {other:?}"),
    }
}

fn call_rpc_err<Req: tearleads_proto::Message>(method: &str, request: &Req) -> i32 {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    };
    let raw = dispatch_bytes(&envelope.encode_to_vec());
    let response = RpcResponse::decode(raw.as_slice()).unwrap();
    match &response.result {
        Some(rpc_response::Result::Error(err)) => err.code,
        other => panic!("expected error response, got {other:?}"),
    }
}

#[test]
fn loro_health_drain_orphan_and_isolation_round_trip() {
    let failed: TransitionLoroRuntimeHealthResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionLoroRuntimeHealth",
        &TransitionLoroRuntimeHealthRequest {
            status: LoroRuntimeHealthStatus::Healthy.into(),
            current_drain: 0.0,
            event_kind: LoroRuntimeHealthEventKind::RuntimeFailed.into(),
            event_drain: 0.0,
        },
    );
    assert_eq!(
        failed.status,
        i32::from(LoroRuntimeHealthStatus::RestartRequired)
    );
    assert!(failed.changed);

    let drain: TransitionLoroWindowDrainResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionLoroWindowDrain",
        &TransitionLoroWindowDrainRequest {
            status: LoroWindowDrainStatus::Open.into(),
            current_drain: 0.0,
            current_drained: false,
            event_kind: LoroWindowDrainEventKind::DrainRequested.into(),
            event_drain: 7.0,
            open_windows: 2,
        },
    );
    assert_eq!(drain.status, i32::from(LoroWindowDrainStatus::Draining));

    let verdict: JudgeLoroOrphanWindowResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/JudgeLoroOrphanWindow",
        &JudgeLoroOrphanWindowRequest {
            window_counts: true,
            window_document_id: "doc-1".to_owned(),
            window_judge: "judge-a".to_owned(),
            window_kind: LoroWindowKind::Read.into(),
            window_update_ids: vec!["u1".to_owned()],
            context_document_id: "doc-1".to_owned(),
            context_ended_failed: false,
            context_ended_hidden: false,
            context_judge: "judge-a".to_owned(),
        },
    );
    assert_eq!(
        verdict.verdict_kind,
        i32::from(LoroOrphanVerdictKind::Count)
    );
    assert_eq!(verdict.update_id, "u1");

    let iso: TransitionLoroIsolationResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionLoroIsolation",
        &TransitionLoroIsolationRequest {
            status: LoroIsolationStatus::Free.into(),
            current_document_id: String::new(),
            current_suspects: Vec::new(),
            event_kind: LoroIsolationEventKind::OrphanIsolated.into(),
            event_document_id: "doc-1".to_owned(),
            event_update_ids: vec!["u1".to_owned(), "u2".to_owned(), "u1".to_owned()],
            pull_completed: false,
        },
    );
    assert_eq!(iso.status, i32::from(LoroIsolationStatus::Isolating));
    assert_eq!(iso.suspects, vec!["u1", "u2"]);
}

#[test]
fn attachment_and_container_machines_enforce_guards() {
    let check: TransitionHeldCopyCheckResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionHeldCopyCheck",
        &TransitionHeldCopyCheckRequest {
            status: HeldCopyCheckStatus::Checking.into(),
            current_attempt: 1.0,
            current_reason: HeldCopyFinishResult::Unspecified.into(),
            event_kind: HeldCopyCheckEventKind::CheckFinished.into(),
            event_attempt: 1.0,
            same_copy: true,
            finish_result: HeldCopyFinishResult::Damaged.into(),
        },
    );
    assert_eq!(check.status, i32::from(HeldCopyCheckStatus::Unavailable));
    assert_eq!(check.reason, i32::from(HeldCopyFinishResult::Damaged));

    let owed: TransitionOwedListingReadResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionOwedListingRead",
        &TransitionOwedListingReadRequest {
            status: OwedListingReadStatus::Owed.into(),
            current_revision: Some("rev-5".to_owned()),
            event_kind: OwedListingReadEventKind::Paid.into(),
            event_revision: Some("rev-5".to_owned()),
            cursor_withheld: false,
        },
    );
    assert_eq!(owed.status, i32::from(OwedListingReadStatus::None));

    let detach: TransitionRemovedSlotDetachResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionRemovedSlotDetach",
        &TransitionRemovedSlotDetachRequest {
            status: RemovedSlotDetachStatus::None.into(),
            current_binding_id: String::new(),
            current_version_vector: String::new(),
            event_kind: RemovedSlotDetachEventKind::Recorded.into(),
            event_binding_id: String::new(),
            event_version_vector: String::new(),
        },
    );
    assert_eq!(detach.status, i32::from(RemovedSlotDetachStatus::Seen));
    assert_eq!(
        detach.sighting_write,
        i32::from(RemovedSlotSightingWrite::Record)
    );

    let wait: TransitionConnectAttemptWaitResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionConnectAttemptWait",
        &TransitionConnectAttemptWaitRequest {
            status: ConnectAttemptWaitStatus::Waiting.into(),
            current_attempt: 3.0,
            event_kind: ConnectAttemptWaitEventKind::Observe.into(),
            pending_connect_attempt: Some(4.0),
            acknowledged: false,
        },
    );
    assert_eq!(wait.status, i32::from(ConnectAttemptWaitStatus::None));
    assert_eq!(
        wait.release_source,
        i32::from(ConnectAttemptReleaseSource::StateRequest)
    );

    let refresh: TransitionReconnectRefreshResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionReconnectRefresh",
        &TransitionReconnectRefreshRequest {
            status: ReconnectRefreshStatus::Crawling.into(),
            delay_ms: 1000.0,
            refusals: 2,
            event_kind: ReconnectRefreshEventKind::Finish.into(),
            same_crawl: true,
            outcome: ReconnectRefreshOutcome::Refused.into(),
        },
    );
    assert_eq!(refresh.status, i32::from(ReconnectRefreshStatus::Deferred));

    let tree: TransitionTreeCatchUpResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionTreeCatchUp",
        &TransitionTreeCatchUpRequest {
            status: TreeCatchUpStatus::Owed.into(),
            event_kind: TreeCatchUpEventKind::Settled.into(),
            complete: true,
        },
    );
    assert_eq!(tree.status, i32::from(TreeCatchUpStatus::Complete));
}

#[test]
fn identity_org_pairing_and_keyring_machines_round_trip_and_reject_unspecified() {
    let head: TransitionHeldHeadResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionHeldHead",
        &TransitionHeldHeadRequest {
            status: HeldHeadStatus::Eligible.into(),
            event_kind: HeldHeadEventKind::HeldLoaded.into(),
        },
    );
    assert_eq!(head.status, i32::from(HeldHeadStatus::HeldSent));

    let org: TransitionOrganizationCreationResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionOrganizationCreation",
        &TransitionOrganizationCreationRequest {
            status: OrganizationCreationStatus::Pending.into(),
            same_request: true,
            has_result: true,
            result_ok: false,
            result_is_http: true,
            http_status: 409,
            error_code: "user_key_epoch_stale".to_owned(),
            replaces_organization: false,
            native_subscription_restore: false,
        },
    );
    assert_eq!(
        org.status,
        i32::from(OrganizationCreationStatus::StaleUserKeyEpoch)
    );

    let retry: TransitionDeferredEnrollmentRetryResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionDeferredEnrollmentRetry",
        &TransitionDeferredEnrollmentRetryRequest {
            status: DeferredEnrollmentRetryStatus::Idle.into(),
            current_attempt: 0,
            current_request_id: 0.0,
            current_scope_key: String::new(),
            event_kind: DeferredEnrollmentRetryEventKind::Schedule.into(),
            max_attempts: 3,
            next_request_id: 10.0,
            event_request_id: 0.0,
            event_scope_key: "scope-a".to_owned(),
            retry_again: false,
        },
    );
    assert_eq!(
        retry.status,
        i32::from(DeferredEnrollmentRetryStatus::Waiting)
    );
    assert_eq!(retry.attempt, 1);

    let pair: TransitionPairingSessionResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionPairingSession",
        &TransitionPairingSessionRequest {
            status: PairingSessionStatus::Pending.into(),
            cancel_requested: false,
            event_kind: PairingSessionEventKind::Approve.into(),
        },
    );
    assert_eq!(pair.status, i32::from(PairingSessionStatus::Approved));
    assert!(pair.use_event_approved);

    let scope = EncryptionKeyScopeMessage {
        database_id: Some("db-1".to_owned()),
        root_fingerprint: Some("fp-1".to_owned()),
        user_id: Some("u-1".to_owned()),
    };
    let keys: TransitionUserEncryptionKeysResponse = call_rpc(
        "tearleads.client.v1.ClientSubsystemsService/TransitionUserEncryptionKeys",
        &TransitionUserEncryptionKeysRequest {
            status: UserEncryptionKeysStatus::Unhydrated.into(),
            current_scope: Some(scope.clone()),
            current_key_count: 0,
            event_kind: UserEncryptionKeysEventKind::AdoptEnrolled.into(),
            event_scope: Some(scope),
            event_key_count: 2,
            keys_equal: false,
        },
    );
    assert_eq!(keys.status, i32::from(UserEncryptionKeysStatus::Enrolled));
    assert!(keys.use_event_keys);

    let err_code = call_rpc_err(
        "tearleads.client.v1.ClientSubsystemsService/TransitionHeldHead",
        &TransitionHeldHeadRequest {
            status: HeldHeadStatus::Unspecified.into(),
            event_kind: HeldHeadEventKind::HeldLoaded.into(),
        },
    );
    assert_eq!(err_code, i32::from(ErrorCode::InvalidArgument));
}

#[cfg(not(feature = "billing"))]
#[test]
fn org_creation_rejects_native_subscription_restore_in_oss_build() {
    let restore_err = call_rpc_err(
        "tearleads.client.v1.ClientSubsystemsService/TransitionOrganizationCreation",
        &TransitionOrganizationCreationRequest {
            status: OrganizationCreationStatus::Pending.into(),
            native_subscription_restore: true,
            ..TransitionOrganizationCreationRequest::default()
        },
    );
    assert_eq!(restore_err, i32::from(ErrorCode::InvalidArgument));
}
