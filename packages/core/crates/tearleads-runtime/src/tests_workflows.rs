#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::BulkCryptoPort as _;
use tearleads_client::repos::checkpoints::{
    DocumentPurgeCheckpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::device_enrollments::DeviceEnrollmentStatus;
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    LocalSyncNoticeRecord, record_local_sync_notice, upsert_local_intent,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, assert_proto_cmd_err_tag, attachment_input_proto, call_proto_ok,
    delete_document_proto, deliver_http_json_proto, explorer_folder_hits, find_send_http_effect,
    get_container_proto, init_sync_session, install_blob_key_proto, last_remote_workflow_result,
    nullable_fields, purge_container_proto, queue_doc_sync_proto, read_blob_proto,
    save_doc_proto_req, save_document_proto, save_test_device_enrollment, set_org_sync_pause_proto,
    setup_migrated_host, sync_step_proto, upsert_child_container_proto, upsert_container_proto,
    write_blob_proto,
};

fn setup_host_with_blob_key() -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state) = setup_migrated_host();
    install_blob_key_proto(&host, &mut state, &[0x42_u8; 32], "test-scope");
    (host, state)
}

#[test]
fn container_crud_search_and_tree_purge_round_trip() {
    let (host, mut state) = setup_host_with_blob_key();
    upsert_container_proto(&host, &mut state, "root-1", "org-1", Some("Workspace Root"));
    upsert_child_container_proto(
        &host,
        &mut state,
        "child-1",
        "org-1",
        "root-1",
        Some("Quarterly Invoices"),
    );
    assert_eq!(
        get_container_proto(&host, &mut state, "child-1")
            .unwrap()
            .parent_id
            .as_deref(),
        Some("root-1")
    );
    upsert_child_container_proto(
        &host,
        &mut state,
        "grand-1",
        "org-1",
        "child-1",
        Some("Paid Invoices"),
    );
    let mut hits = explorer_folder_hits(&host, &mut state, "Invoices");
    hits.as_array_mut()
        .unwrap()
        .sort_by_key(|id| id.as_str().unwrap().to_owned());
    assert_eq!(hits, json!(["child-1", "grand-1"]));

    let purged = purge_container_proto(&host, &mut state, "child-1");
    let Some(pb::purge_container_response::Outcome::Local(local)) = purged.outcome else {
        panic!("expected local purge outcome");
    };
    assert_eq!(local.deleted_container_ids, vec!["grand-1", "child-1"]);
    let left: pb::ListContainersResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineContainerService/ListContainers",
        &pb::ListContainersRequest {
            organization_id: None,
        },
    );
    assert_eq!(left.containers.len(), 1);
    assert_eq!(left.containers[0].id, "root-1");
    assert_eq!(
        explorer_folder_hits(&host, &mut state, "Invoices"),
        json!([])
    );
}

fn seed_contact_and_shared_blob_docs(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let payload = b"shared attachment bytes";
    let sha = hex_lower(&PureRustBulkCrypto.sha256(payload));
    for key in ["blob-shared", "blob-only-1"] {
        write_blob_proto(host, state, key, payload);
    }
    let len = u64::try_from(payload.len()).unwrap();
    let mut contact = save_doc_proto_req(
        "contact-1",
        "seed-1",
        Some("ctr-a"),
        None,
        Some("contact"),
        None,
    );
    contact.fields = nullable_fields(&[("firstName", "Ada"), ("lastName", "Lovelace")]);
    contact.attachments = vec![
        attachment_input_proto("s1", Some("blob-shared"), None, "a.bin", None, len, &sha),
        attachment_input_proto("s2", Some("blob-only-1"), None, "b.bin", None, len, &sha),
    ];
    let _ = save_document_proto(host, state, &contact);

    let mut note = save_doc_proto_req(
        "note-2",
        "seed-1",
        Some("ctr-a"),
        None,
        None,
        Some("references shared blob"),
    );
    note.attachments = vec![attachment_input_proto(
        "s1",
        Some("blob-shared"),
        None,
        "a.bin",
        None,
        len,
        &sha,
    )];
    let _ = save_document_proto(host, state, &note);
}

#[test]
fn document_lifecycle_links_history_contacts_and_shared_blob_purge_guard() {
    let (host, mut state) = setup_host_with_blob_key();
    seed_contact_and_shared_blob_docs(&host, &mut state);

    let contacts: pb::ListContactsResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineQueryService/ListContacts",
        &pb::ListContactsRequest::default(),
    );
    assert_eq!(contacts.contacts.len(), 1);
    assert_eq!(contacts.contacts[0].first_name, "Ada");

    let mut storage = HostStoragePort::new(&host);
    let linked = ["ctr-b", "ctr-c"];
    replace_document_container_links(&mut storage, "contact-1", &linked, "2026-04-02T00:00:00Z")
        .unwrap();
    let links: pb::ListDocumentContainerLinksResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/ListDocumentContainerLinks",
        &pb::ListDocumentContainerLinksRequest {
            local_id: "contact-1".to_owned(),
        },
    );
    assert_eq!(links.container_ids, vec!["ctr-b", "ctr-c"]);

    let history: pb::ListDocumentHistoryResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/ListDocumentHistory",
        &pb::ListDocumentHistoryRequest {
            local_id: "contact-1".to_owned(),
            include_payloads: false,
            limit: None,
        },
    );
    assert_eq!(history.updates.len(), 1);
    assert!(history.updates[0].update_data.is_none());

    // Unsynced local updates refuse non-forced delete; force + purgeBlobs cleans up unreferenced blobs only.
    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/DeleteDocument",
        &pb::DeleteDocumentRequest {
            local_id: "contact-1".to_owned(),
            purge_blobs: true,
            ..Default::default()
        },
        ErrorCode::InvalidArgument,
        "pending_local_writes",
    );

    let del = delete_document_proto(&host, &mut state, "contact-1", true, true);
    assert!(del.deleted);
    assert_eq!(del.purged_blob_count, 1);
    assert!(read_blob_proto(&host, &mut state, "blob-only-1").is_none());
    assert!(read_blob_proto(&host, &mut state, "blob-shared").is_some());
}

fn seed_org_runtime_fixtures(host: &NativeCallbackHost) {
    let mut storage = HostStoragePort::new(host);
    upsert_local_intent(
        &mut storage,
        &LocalIntentRecord {
            id: "int-1".to_owned(),
            lane: LocalIntentLane::ContainerCreate,
            intent_type: "container.create".to_owned(),
            subject_id: "ctr-1".to_owned(),
            local_id: None,
            target_container_id: "root".to_owned(),
            source_container_id: None,
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status: LocalIntentSyncStatus::Pending,
            hold: LocalIntentHold::None,
            failure_code: None,
            last_error: None,
            last_attempted_at: None,
            created_at: "2026-04-01T00:00:00Z".to_owned(),
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
    record_local_sync_notice(
        &mut storage,
        &LocalSyncNoticeRecord {
            id: "notice-1".to_owned(),
            kind: "container_move_reverted".to_owned(),
            organization_id: Some("org-1".to_owned()),
            object_id: "ctr-1".to_owned(),
            refusal_code: "forbidden".to_owned(),
            message: "reverted".to_owned(),
            created_at: "2026-04-01T00:00:01Z".to_owned(),
        },
    )
    .unwrap();
    let _ = append_security_incident(
        &mut storage,
        &SecurityIncidentWrite {
            trust_domain: Some("https://api.example".to_owned()),
            code: "pin_mismatch".to_owned(),
            operation: "verify".to_owned(),
            object_kind: "user".to_owned(),
            object_id: Some("u-1".to_owned()),
            organization_id: Some("org-1".to_owned()),
            evidence_hashes: tearleads_core::canonical::StringMap::new(),
            detected_at: "2026-04-01T00:00:02Z".to_owned(),
            last_detected_at: "2026-04-01T00:00:02Z".to_owned(),
            occurrence_count: 1,
        },
    )
    .unwrap();
    save_test_device_enrollment(
        &mut storage,
        "https://api.example",
        "alice",
        DeviceEnrollmentStatus::Enrolled,
        "dev-1",
        "[\"SECRET-EPOCH\"]".to_owned(),
        2,
    );
}

#[test]
fn org_pauses_intents_incidents_and_redacted_device_enrollment() {
    let (host, mut state) = setup_host_with_blob_key();
    seed_org_runtime_fixtures(&host);

    set_org_sync_pause_proto(&host, &mut state, "org-1", true);
    let pauses: pb::ListOrgSyncPausesResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/ListOrgSyncPauses",
        &pb::ListOrgSyncPausesRequest {},
    );
    assert_eq!(pauses.paused_organization_ids, vec!["org-1"]);

    let rm: pb::GetOrgReadModelResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/GetOrgReadModel",
        &pb::GetOrgReadModelRequest {
            organization_id: "org-1".to_owned(),
            requester_user_id: None,
        },
    );
    assert!(rm.read_model.unwrap().paused);

    let intents: pb::ListLocalIntentsResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/ListLocalIntents",
        &pb::ListLocalIntentsRequest::default(),
    );
    assert_eq!(intents.intents.len(), 1);

    let notices: pb::ListLocalSyncNoticesResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/ListLocalSyncNotices",
        &pb::ListLocalSyncNoticesRequest {},
    );
    assert_eq!(notices.notices.len(), 1);

    let incidents: pb::ListSecurityIncidentsResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/ListSecurityIncidents",
        &pb::ListSecurityIncidentsRequest { limit: None },
    );
    assert_eq!(incidents.incidents.len(), 1);

    let enroll: pb::GetDeviceEnrollmentResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/GetDeviceEnrollment",
        &pb::GetDeviceEnrollmentRequest {
            identity_trust_domain: "https://api.example".to_owned(),
            user_id: "alice".to_owned(),
        },
    );
    let encoded = enroll.encode_to_vec();
    let wire_text = String::from_utf8_lossy(&encoded);
    assert_eq!(enroll.enrollment.unwrap().status, "enrolled");
    for secret in ["SECRET-SIGN-KEY", "SECRET-ENC-KEY", "SECRET-EPOCH"] {
        assert!(!wire_text.contains(secret), "secret leaked: {secret}");
    }
}

#[test]
fn step_driven_sync_workflows_and_purge_checkpoint_skip() {
    let (host, mut state) = setup_host_with_blob_key();
    init_sync_session(&host, &mut state, "u-1", "d-1", Some("tok-1"));
    {
        let mut storage = HostStoragePort::new(&host);
        record_document_purge_checkpoint(
            &mut storage,
            &DocumentPurgeCheckpoint {
                document_id: "doc-purged".to_owned(),
                organization_id: "org-1".to_owned(),
                document_manifest_hash: "a".repeat(64),
                purge_event_hash: "b".repeat(64),
                updated_at: "2026-04-01T00:00:00Z".to_owned(),
            },
        )
        .unwrap();
    }
    queue_doc_sync_proto(&host, &mut state, "loc-purged", "doc-purged");
    let stepped = sync_step_proto(&host, &mut state);
    assert_eq!(stepped.pending_document_syncs.len(), 0);

    let mut auth_req = pb::RemoteAuthWorkflowRequest::default();
    auth_req.set_operation(pb::RemoteAuthWorkflowOperation::ListSessions);
    let started: pb::RemoteAuthWorkflowResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
        &auth_req,
    );
    let status = started.status.unwrap();
    let req_id = status.pending_http_request_id.unwrap();
    let http = find_send_http_effect(&status).expect("expected sendHttp effect");
    assert_eq!(http.url, "https://api.example/auth/sessions");

    let delivered =
        deliver_http_json_proto(&host, &mut state, req_id, 200, &json!({ "sessions": [] }));
    let result = last_remote_workflow_result(&delivered);
    assert_eq!(
        result.kind,
        i32::from(pb::RemoteWorkflowKind::RemoteAuthWorkflow)
    );
    assert!(result.ok);
    let data: Value = serde_json::from_str(result.data_json.as_deref().unwrap()).unwrap();
    assert_eq!(data["sessions"], json!([]));
}
