use tearleads_proto::Message as _;
use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse, rpc_response};
use tearleads_proto::viewmodels::v1::{
    AttributionPreviousSource, AttributionReadEventKind, AttributionReadStatus,
    ContactAddressEventKind, ContactAddressStatus, DocHistoryCopyEventKind, DocHistoryCopyStatus,
    DocHistoryEventKind, DocHistoryRestoreEventKind, DocHistoryRestoreStatus, DocHistorySource,
    DocHistoryStatus, DocHistoryVerificationEffectKind, DocHistoryVerificationEventKind,
    DocHistoryVerificationResultKind, DocHistoryVerificationStatus, DocHistoryVersionEntry,
    DocSummaryDirEventKind, DocSummaryDirStatus, DocSummaryLoadEventKind, DocSummaryLoadStatus,
    ExplorerUploadEventKind, ExplorerUploadStatus, OrgRosterNamesEventKind, OrgRosterNamesStatus,
    QueueItemsSource, QueueReadEventKind, QueueReadLoopEventKind, QueueReadLoopRerun,
    QueueReadLoopStatus, QueueReadStatus, RosterBindingsSource, RosterHydrationEventKind,
    RosterHydrationStatus, SelfContactEventKind, SelfContactStatus, StringFieldEntry,
    TransitionAttributionReadRequest, TransitionAttributionReadResponse,
    TransitionContactAddressCreationRequest, TransitionContactAddressCreationResponse,
    TransitionDocumentHistoryCopyRequest, TransitionDocumentHistoryCopyResponse,
    TransitionDocumentHistoryRequest, TransitionDocumentHistoryResponse,
    TransitionDocumentHistoryRestoreRequest, TransitionDocumentHistoryRestoreResponse,
    TransitionDocumentHistoryVerificationRequest, TransitionDocumentHistoryVerificationResponse,
    TransitionDocumentSummaryDirectoryRequest, TransitionDocumentSummaryDirectoryResponse,
    TransitionDocumentSummaryLoadRequest, TransitionDocumentSummaryLoadResponse,
    TransitionExplorerUploadItemRequest, TransitionExplorerUploadItemResponse,
    TransitionOrganizationRosterNamesRequest, TransitionOrganizationRosterNamesResponse,
    TransitionQueueReadLoopRequest, TransitionQueueReadLoopResponse, TransitionQueueReadRequest,
    TransitionQueueReadResponse, TransitionRosterProfileHydrationRequest,
    TransitionRosterProfileHydrationResponse, TransitionSelfContactIdentityRequest,
    TransitionSelfContactIdentityResponse,
};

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
        other => panic!("expected payload response for {method}, got {other:?}"),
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
        other => panic!("expected error response for {method}, got {other:?}"),
    }
}

#[test]
fn document_history_slice_machines_round_trip() {
    let hist: TransitionDocumentHistoryResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionDocumentHistory",
        &TransitionDocumentHistoryRequest {
            status: DocHistoryStatus::Loading.into(),
            current_run: 2.0,
            current_message: String::new(),
            current_source: DocHistorySource::Unspecified.into(),
            current_newer_available: false,
            current_playing: false,
            current_selected_index: 0.0,
            current_shown_index: None,
            current_stops_len: 0,
            current_local_stops_len: 0,
            event_kind: DocHistoryEventKind::Opened.into(),
            event_run: 2.0,
            event_has_history: true,
            event_stops_len: 4,
            event_message: String::new(),
            event_index: 0.0,
            event_delta: 0,
            event_same_history: false,
            event_shown_index: 0.0,
        },
    );
    assert!(hist.changed);
    assert_eq!(hist.status, i32::from(DocHistoryStatus::Ready));
    assert!((hist.selected_index - 3.0).abs() < f64::EPSILON);
    assert!(hist.use_event_history);

    let copy: TransitionDocumentHistoryCopyResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionDocumentHistoryCopy",
        &TransitionDocumentHistoryCopyRequest {
            status: DocHistoryCopyStatus::Saving.into(),
            current_index: None,
            current_version_time: None,
            current_run: 5.0,
            event_kind: DocHistoryCopyEventKind::Finished.into(),
            event_index: None,
            event_version_time: None,
            event_run: 5.0,
            event_has_copy: true,
        },
    );
    assert!(copy.changed);
    assert_eq!(copy.status, i32::from(DocHistoryCopyStatus::Saved));
    assert!(copy.use_event_copy);
}

#[test]
fn document_history_restore_and_verification_round_trip() {
    let restore: TransitionDocumentHistoryRestoreResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionDocumentHistoryRestore",
        &TransitionDocumentHistoryRestoreRequest {
            status: DocHistoryRestoreStatus::Restoring.into(),
            current_index: 1.0,
            current_version_time: None,
            current_run: 3.0,
            current_failed_count: 0.0,
            event_kind: DocHistoryRestoreEventKind::Finished.into(),
            event_index: 0.0,
            event_version_time: None,
            event_run: 3.0,
            event_restored: true,
            event_failed_attachments: Some(2.0),
        },
    );
    assert_eq!(
        restore.status,
        i32::from(DocHistoryRestoreStatus::AttachmentsPartial)
    );
    assert!((restore.failed_count - 2.0).abs() < f64::EPSILON);

    let ver: TransitionDocumentHistoryVerificationResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionDocumentHistoryVerification",
        &TransitionDocumentHistoryVerificationRequest {
            status: DocHistoryVerificationStatus::Checking.into(),
            current_run: 1.0,
            current_capture_version: vec![DocHistoryVersionEntry {
                peer_id: "p1".to_owned(),
                counter: 5.0,
            }],
            current_reason: String::new(),
            current_content_key_epoch: None,
            current_message: String::new(),
            event_kind: DocHistoryVerificationEventKind::Settled.into(),
            event_run: 1.0,
            event_result_kind: DocHistoryVerificationResultKind::Mismatch.into(),
            event_local_version: vec![DocHistoryVersionEntry {
                peer_id: "p1".to_owned(),
                counter: 6.0,
            }],
            event_unavailable_reason: String::new(),
            event_content_key_epoch: None,
            event_message: String::new(),
        },
    );
    assert_eq!(
        ver.status,
        i32::from(DocHistoryVerificationStatus::Unavailable)
    );
    assert_eq!(ver.reason, "capture_outdated");
    assert_eq!(
        ver.effects,
        vec![i32::from(
            DocHistoryVerificationEffectKind::CloseEventSigned
        )]
    );
}

#[test]
fn queues_and_explorer_slice_machines_round_trip() {
    let q: TransitionQueueReadResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionQueueRead",
        &TransitionQueueReadRequest {
            status: QueueReadStatus::Loading.into(),
            current_read: 1.0,
            current_message: String::new(),
            event_kind: QueueReadEventKind::ReadFinished.into(),
            event_read: 1.0,
            event_message: String::new(),
        },
    );
    assert_eq!(q.status, i32::from(QueueReadStatus::Ready));
    assert_eq!(q.items_source, i32::from(QueueItemsSource::UseEvent));

    let qloop: TransitionQueueReadLoopResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionQueueReadLoop",
        &TransitionQueueReadLoopRequest {
            status: QueueReadLoopStatus::Reading.into(),
            current_reads: 2.0,
            current_rerun: QueueReadLoopRerun::Now.into(),
            event_kind: QueueReadLoopEventKind::ReadSettled.into(),
            event_immediate: false,
            event_watched: true,
        },
    );
    assert_eq!(qloop.status, i32::from(QueueReadLoopStatus::Reading));
    assert!((qloop.reads - 3.0).abs() < f64::EPSILON);

    let upload: TransitionExplorerUploadItemResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionExplorerUploadItem",
        &TransitionExplorerUploadItemRequest {
            status: ExplorerUploadStatus::Importing.into(),
            current_error: None,
            current_local_id: None,
            current_storage_keys: Vec::new(),
            event_kind: ExplorerUploadEventKind::Imported.into(),
            event_local_id: "doc-1".to_owned(),
            event_storage_keys: vec!["k1".to_owned()],
            event_error: String::new(),
        },
    );
    assert_eq!(upload.status, i32::from(ExplorerUploadStatus::Imported));
    assert_eq!(upload.local_id.as_deref(), Some("doc-1"));

    let load: TransitionDocumentSummaryLoadResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionDocumentSummaryLoad",
        &TransitionDocumentSummaryLoadRequest {
            status: DocSummaryLoadStatus::Missing.into(),
            current_request: 1.0,
            current_message: String::new(),
            event_kind: DocSummaryLoadEventKind::LoadStarted.into(),
            event_request: 2.0,
            event_has_summary: false,
            event_same_summary: false,
            event_message: String::new(),
        },
    );
    assert_eq!(load.status, i32::from(DocSummaryLoadStatus::Missing));
    assert!((load.request - 2.0).abs() < f64::EPSILON);

    let dir: TransitionDocumentSummaryDirectoryResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionDocumentSummaryDirectory",
        &TransitionDocumentSummaryDirectoryRequest {
            status: DocSummaryDirStatus::Loading.into(),
            event_kind: DocSummaryDirEventKind::Persisted.into(),
        },
    );
    assert_eq!(
        dir.status,
        i32::from(DocSummaryDirStatus::LoadingWithReload)
    );
}

#[test]
fn documents_contacts_and_org_slice_machines_round_trip_and_validate() {
    let attr: TransitionAttributionReadResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionAttributionRead",
        &TransitionAttributionReadRequest {
            status: AttributionReadStatus::Ready.into(),
            current_prior_settled: false,
            event_kind: AttributionReadEventKind::Request.into(),
            event_has_request: true,
            event_same_request: false,
            event_same_scope: true,
        },
    );
    assert_eq!(attr.status, i32::from(AttributionReadStatus::Loading));
    assert!(attr.next_prior_settled);
    assert_eq!(
        attr.previous_source,
        i32::from(AttributionPreviousSource::StateResult)
    );

    let addr: TransitionContactAddressCreationResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionContactAddressCreation",
        &TransitionContactAddressCreationRequest {
            status: ContactAddressStatus::Identified.into(),
            current_id: "row-1".to_owned(),
            current_fields: vec![
                StringFieldEntry {
                    key: "city".to_owned(),
                    value: "Boston".to_owned(),
                },
                StringFieldEntry {
                    key: "zip".to_owned(),
                    value: "02101".to_owned(),
                },
            ],
            current_patch: Vec::new(),
            event_kind: ContactAddressEventKind::Edit.into(),
            event_id: String::new(),
            event_fields: vec![
                StringFieldEntry {
                    key: "city".to_owned(),
                    value: "Cambridge".to_owned(),
                },
                StringFieldEntry {
                    key: "zip".to_owned(),
                    value: "02101".to_owned(),
                },
            ],
            event_exists: false,
        },
    );
    assert_eq!(addr.status, i32::from(ContactAddressStatus::Updating));
    assert_eq!(addr.patch.len(), 1);
    assert_eq!(addr.patch[0].key, "city");
    assert_eq!(addr.patch[0].value, "Cambridge");

    let self_id: TransitionSelfContactIdentityResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionSelfContactIdentity",
        &TransitionSelfContactIdentityRequest {
            status: SelfContactStatus::Ready.into(),
            event_kind: SelfContactEventKind::Started.into(),
            same_request: false,
            same_source: true,
            preserve: true,
        },
    );
    assert_eq!(self_id.status, i32::from(SelfContactStatus::Refreshing));
    assert!(self_id.preserve_state_authority);

    let roster: TransitionOrganizationRosterNamesResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionOrganizationRosterNames",
        &TransitionOrganizationRosterNamesRequest {
            status: OrgRosterNamesStatus::Ready.into(),
            current_scope_key: "org-1".to_owned(),
            event_kind: OrgRosterNamesEventKind::Failed.into(),
            event_scope_key: Some("org-1".to_owned()),
            event_has_directory: false,
        },
    );
    assert!(!roster.changed);

    let hydr: TransitionRosterProfileHydrationResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionRosterProfileHydration",
        &TransitionRosterProfileHydrationRequest {
            status: RosterHydrationStatus::Running.into(),
            current_attempt: 1.0,
            current_containers_changed: true,
            event_kind: RosterHydrationEventKind::ContainerMissing.into(),
            event_has_bindings: false,
        },
    );
    assert_eq!(hydr.status, i32::from(RosterHydrationStatus::Running));
    assert!((hydr.attempt - 2.0).abs() < f64::EPSILON);
    assert_eq!(
        hydr.bindings_source,
        i32::from(RosterBindingsSource::KeepState)
    );

    let err = call_rpc_err(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionDocumentSummaryDirectory",
        &TransitionDocumentSummaryDirectoryRequest {
            status: DocSummaryDirStatus::Unspecified.into(),
            event_kind: DocSummaryDirEventKind::Disposed.into(),
        },
    );
    assert_eq!(err, i32::from(ErrorCode::InvalidArgument));
}

#[test]
fn slice_proto_handlers_preserve_optional_some_and_none_boundaries() {
    let copy_confirm: TransitionDocumentHistoryCopyResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionDocumentHistoryCopy",
        &TransitionDocumentHistoryCopyRequest {
            status: DocHistoryCopyStatus::Idle.into(),
            current_index: None,
            current_version_time: None,
            current_run: 0.0,
            event_kind: DocHistoryCopyEventKind::Requested.into(),
            event_index: Some(2.0),
            event_version_time: Some("12:00".to_owned()),
            event_run: 0.0,
            event_has_copy: false,
        },
    );
    assert!(
        copy_confirm
            .index
            .is_some_and(|v| (v - 2.0).abs() < f64::EPSILON)
    );
    assert_eq!(copy_confirm.version_time.as_deref(), Some("12:00"));

    let restore_done: TransitionDocumentHistoryRestoreResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionDocumentHistoryRestore",
        &TransitionDocumentHistoryRestoreRequest {
            status: DocHistoryRestoreStatus::Restoring.into(),
            current_index: 1.0,
            current_version_time: Some("12:00".to_owned()),
            current_run: 4.0,
            current_failed_count: 0.0,
            event_kind: DocHistoryRestoreEventKind::Finished.into(),
            event_index: 0.0,
            event_version_time: None,
            event_run: 4.0,
            event_restored: true,
            event_failed_attachments: None,
        },
    );
    assert_eq!(
        restore_done.status,
        i32::from(DocHistoryRestoreStatus::Idle)
    );

    let ver_epoch: TransitionDocumentHistoryVerificationResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionDocumentHistoryVerification",
        &TransitionDocumentHistoryVerificationRequest {
            status: DocHistoryVerificationStatus::Checking.into(),
            current_run: 2.0,
            current_capture_version: vec![],
            current_reason: String::new(),
            current_content_key_epoch: None,
            current_message: String::new(),
            event_kind: DocHistoryVerificationEventKind::Settled.into(),
            event_run: 2.0,
            event_result_kind: DocHistoryVerificationResultKind::UnavailableEpochUnreachable.into(),
            event_local_version: vec![],
            event_unavailable_reason: "epoch_key_unreachable".to_owned(),
            event_content_key_epoch: Some(7.0),
            event_message: String::new(),
        },
    );
    assert_eq!(ver_epoch.reason, "epoch_key_unreachable");
    assert!(
        ver_epoch
            .content_key_epoch
            .is_some_and(|v| (v - 7.0).abs() < f64::EPSILON)
    );

    let roster_inactive: TransitionOrganizationRosterNamesResponse = call_rpc(
        "tearleads.viewmodels.v1.SliceViewModelService/TransitionOrganizationRosterNames",
        &TransitionOrganizationRosterNamesRequest {
            status: OrgRosterNamesStatus::Loading.into(),
            current_scope_key: "org-1".to_owned(),
            event_kind: OrgRosterNamesEventKind::ScopeChanged.into(),
            event_scope_key: None,
            event_has_directory: false,
        },
    );
    assert_eq!(
        roster_inactive.status,
        i32::from(OrgRosterNamesStatus::Inactive)
    );
    assert_eq!(roster_inactive.scope_key, "");
}
