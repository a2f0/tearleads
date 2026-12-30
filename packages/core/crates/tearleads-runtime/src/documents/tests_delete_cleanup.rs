#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{BulkCryptoPort as _, SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync_fixtures::LiveActor;
use crate::test_host::{
    NativeCallbackHost, assert_proto_cmd_err_tag, attachment_input_proto, call_proto,
    call_proto_err, delete_document_proto, deliver_http_json_proto,
    init_sync_session as init_sync_session_for, install_blob_key_proto,
    last_remote_workflow_result, read_blob_proto, save_doc_proto_req, save_note_proto,
    set_org_sync_pause_proto, setup_migrated_host, sync_step_proto, upsert_container_proto,
    write_blob_proto,
};

fn exec_raw(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    sql: &str,
    binds: Vec<SqlValue>,
) -> usize {
    storage
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: binds,
        })
        .unwrap()
        .rows
        .len()
}

fn init_sync_session(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    init_sync_session_for(host, state, "u-1", "d-1", Some("tok-1"));
}

fn install_credentials(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let credentials = LiveActor::new(7, "org-1", "u-1", "d-1").credentials_proto("seed");
    let _: pb::SyncInstallCredentialsResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSyncService/SyncInstallCredentials",
        &credentials,
    )
    .unwrap();
}

fn read_folder_access_req(container_id: &str) -> pb::RemoteContainerMutationRequest {
    let mut req = pb::RemoteContainerMutationRequest::default();
    req.set_operation(pb::RemoteContainerMutationOperation::ReadFolderAccess);
    req.container_id = Some(container_id.to_owned());
    req
}

fn start_read_folder_access(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    container_id: &str,
) -> u64 {
    let started: pb::RemoteContainerMutationResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteContainerMutation",
        &read_folder_access_req(container_id),
    )
    .unwrap();
    started.status.unwrap().pending_http_request_id.unwrap()
}

fn queue_doc_sync(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    document_id: &str,
) {
    let _: pb::SyncRequestDocumentSyncResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSyncService/SyncRequestDocumentSync",
        &pb::SyncRequestDocumentSyncRequest {
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
            if_needed: false,
        },
    )
    .unwrap();
}

fn pending_placement_intent(
    id: &str,
    subject: &str,
    local: &str,
    target: &str,
) -> LocalIntentRecord {
    LocalIntentRecord {
        id: id.to_owned(),
        lane: LocalIntentLane::DocumentPlacement,
        intent_type: "document.move".to_owned(),
        subject_id: subject.to_owned(),
        local_id: Some(local.to_owned()),
        target_container_id: target.to_owned(),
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
    }
}

fn seed_delete_guard_rows(host: &NativeCallbackHost) {
    let mut storage = HostStoragePort::new(host);
    let _ = exec_raw(
        &mut storage,
        r#"UPDATE "document_history_updates" SET update_id = NULL WHERE local_id = ?1"#,
        vec![SqlValue::Text("doc-clean".to_owned())],
    );
    let _ = exec_raw(
        &mut storage,
        r#"UPDATE "documents" SET document_id = ?2 WHERE local_id = ?1"#,
        vec![
            SqlValue::Text("doc-clean".to_owned()),
            SqlValue::Text("srv-clean".to_owned()),
        ],
    );
    upsert_local_intent(
        &mut storage,
        &pending_placement_intent("int-doc-1", "srv-clean", "doc-clean", "ctr-2"),
    )
    .unwrap();
    let _ = exec_raw(
        &mut storage,
        r#"INSERT INTO "document_listing_revalidations"
           (local_id, document_id, advertised_update_count, advertised_access_epoch, revision, requested_at)
           VALUES (?1, ?2, 3, 1, 'rev-1', '2026-04-01T00:00:00Z')"#,
        vec![
            SqlValue::Text("doc-clean".to_owned()),
            SqlValue::Text("srv-clean".to_owned()),
        ],
    );
    let _ = exec_raw(
        &mut storage,
        r#"INSERT INTO "document_discovery_heads"
           (document_id, organization_id, manifest_hash, access_epoch, links_json)
           VALUES (?1, 'org-1', 'abcd', 1, '[]')"#,
        vec![SqlValue::Text("srv-clean".to_owned())],
    );
    let _ = exec_raw(
        &mut storage,
        r#"INSERT INTO "document_pending_attachments"
           (local_id, slot_id, name, storage_key, byte_length, content_sha256, created_at)
           VALUES ('other-doc', 's1', 'f.bin', 'blob-pending-shared', 13, 'aaaa', '2026-04-01T00:00:00Z')"#,
        Vec::new(),
    );
}

#[test]
fn delete_document_guards_intents_purges_discovery_revalidations_and_preserves_pending_blobs() {
    let (host, mut state) = setup_migrated_host();
    install_blob_key_proto(&host, &mut state, &[0x31_u8; 32], "del-cleanup");
    write_blob_proto(&host, &mut state, "blob-pending-shared", b"pending-bytes");
    let blob_sha = hex_lower(&PureRustBulkCrypto.sha256(b"pending-bytes"));
    let mut save_req = save_doc_proto_req(
        "doc-clean",
        "seed-1",
        Some("ctr-1"),
        None,
        None,
        Some("hello"),
    );
    save_req.attachments = vec![attachment_input_proto(
        "s1",
        Some("blob-pending-shared"),
        None,
        "f.bin",
        None,
        13,
        &blob_sha,
    )];
    let _: pb::SaveDocumentResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_req,
    )
    .unwrap();
    seed_delete_guard_rows(&host);

    // Non-forced delete must refuse because a pending local_intent exists.
    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/DeleteDocument",
        &pb::DeleteDocumentRequest {
            local_id: "doc-clean".to_owned(),
            purge_blobs: true,
            ..Default::default()
        },
        ErrorCode::InvalidArgument,
        "pending_local_writes",
    );

    // Forced delete removes intents, revalidations, discovery heads, AND preserves the blob referenced by other-doc's pending attachment.
    let deleted = delete_document_proto(&host, &mut state, "doc-clean", true, true);
    assert!(deleted.deleted);
    assert_eq!(deleted.purged_blob_count, 0);
    assert!(read_blob_proto(&host, &mut state, "blob-pending-shared").is_some());

    let mut storage = HostStoragePort::new(&host);
    for sql in [
        r#"SELECT id FROM "local_intents" WHERE local_id = 'doc-clean' OR subject_id = 'srv-clean'"#,
        r#"SELECT local_id FROM "document_listing_revalidations" WHERE local_id = 'doc-clean'"#,
        r#"SELECT document_id FROM "document_discovery_heads" WHERE document_id = 'srv-clean'"#,
    ] {
        assert_eq!(
            exec_raw(&mut storage, sql, Vec::new()),
            0,
            "expected empty query result for: {sql}"
        );
    }
}

#[test]
fn delete_drops_parked_lanes_and_inflight_pause_blocks_projection_delivery() {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "ctr-p", "org-p", None);
    save_note_proto(&host, &mut state, "doc-p", "ctr-p", "s1", "x");
    init_sync_session(&host, &mut state);
    install_credentials(&host, &mut state);

    // Ask who can open the container while org-p is unpaused, then pause org-p BEFORE delivery.
    let req_id = start_read_folder_access(&host, &mut state, "ctr-p");
    set_org_sync_pause_proto(&host, &mut state, "org-p", true);
    let delivered = deliver_http_json_proto(
        &host,
        &mut state,
        req_id,
        200,
        &json!({
            "bundles": {},
            "omittedBundles": [],
            "policyEvidenceByOrganization": {},
            "results": [{ "containerId": "ctr-p", "failure": { "status": 404, "code": "not_found", "error": "x" } }]
        }),
    );
    assert!(!last_remote_workflow_result(&delivered).ok);

    // Park a document sync lane while org-p is paused, delete doc-p, then unpause org-p:
    // the deleted document must NOT reappear in pendingDocumentSyncs.
    queue_doc_sync(&host, &mut state, "doc-p", "srv-p");
    let _ = sync_step_proto(&host, &mut state);
    let _ = delete_document_proto(&host, &mut state, "doc-p", true, false);
    set_org_sync_pause_proto(&host, &mut state, "org-p", false);
    let after_resume = sync_step_proto(&host, &mut state);
    assert_eq!(after_resume.pending_document_syncs.len(), 0);
}

#[test]
fn request_then_delete_then_step_cancels_queued_lane_and_reclaims_pending_blob() {
    let (host, mut state) = setup_migrated_host();
    install_blob_key_proto(&host, &mut state, &[0x44_u8; 32], "sched-cancel");
    write_blob_proto(&host, &mut state, "blob-pending-only", b"pending-only");
    save_note_proto(&host, &mut state, "doc-queued", "ctr-q", "s1", "q");
    {
        let mut storage = HostStoragePort::new(&host);
        let _ = exec_raw(
            &mut storage,
            r#"INSERT INTO "document_pending_attachments"
               (local_id, slot_id, name, storage_key, byte_length, content_sha256, created_at)
               VALUES ('doc-queued', 's1', 'p.bin', 'blob-pending-only', 12, 'bbbb', '2026-04-01T00:00:00Z')"#,
            Vec::new(),
        );
        // A removed attachment without a file on this device is no file to delete.
        let _ = exec_raw(
            &mut storage,
            r#"INSERT INTO "document_attachment_blob_projection"
               (local_id, slot_id, storage_key, byte_length, content_sha256, updated_at, detached_at)
               VALUES ('doc-queued', 's2', '', 12, 'cccc', '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')"#,
            Vec::new(),
        );
    }
    init_sync_session(&host, &mut state);

    // Queue lane WITHOUT stepping, delete the document, then step -> lane must NOT be admitted.
    queue_doc_sync(&host, &mut state, "doc-queued", "srv-queued");
    let del = delete_document_proto(&host, &mut state, "doc-queued", true, true);
    assert_eq!(del.purged_blob_count, 1);
    assert_eq!(del.failed_blob_keys.len(), 0);
    assert!(read_blob_proto(&host, &mut state, "blob-pending-only").is_none());
    let stepped = sync_step_proto(&host, &mut state);
    assert_eq!(stepped.pending_document_syncs.len(), 0);
}

#[test]
fn filtered_intents_requester_org_read_model_empty_containers_and_inflight_read_pause() {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "ctr-1", "org-1", None);
    save_note_proto(&host, &mut state, "doc-1", "ctr-1", "s1", "x");
    {
        let mut storage = HostStoragePort::new(&host);
        for id in ["i1", "i2"] {
            upsert_local_intent(
                &mut storage,
                &pending_placement_intent(id, "doc-1", "doc-1", "ctr-1"),
            )
            .unwrap();
        }
        let _ = exec_raw(
            &mut storage,
            r#"INSERT INTO "organization_read_model_state"
               (organization_id, cursor, profile_document_id, member_group_id, member_group_state_hash,
                organization_state_hash, organization_state_version, organization_key_epoch,
                organization_key_fingerprint, organization_member_count, updated_at)
               VALUES ('org-1', 'cur-42', NULL, 'mg-1', 'h1', 'h2', 1, 1, 'fp-1', 1, '2026-04-01T00:00:00Z')"#,
            Vec::new(),
        );
        let _ = exec_raw(
            &mut storage,
            r#"INSERT INTO "organization_read_model_requesters"
               (organization_id, user_id, is_org_admin, applied_cursor, updated_at)
               VALUES ('org-1', 'u-1', 1, 'cur-42', '2026-04-01T00:00:00Z')"#,
            Vec::new(),
        );
    }

    let filtered: pb::ListLocalIntentsResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/ListLocalIntents",
        &pb::ListLocalIntentsRequest {
            lane: Some("document.placement".to_owned()),
            status: Some("pending".to_owned()),
            limit: Some(1),
        },
    )
    .unwrap();
    assert_eq!(filtered.intents.len(), 1);

    let rm: pb::GetOrgReadModelResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/GetOrgReadModel",
        &pb::GetOrgReadModelRequest {
            organization_id: "org-1".to_owned(),
            requester_user_id: Some("u-1".to_owned()),
        },
    )
    .unwrap();
    assert_eq!(
        rm.read_model.unwrap().applied_cursor.as_deref(),
        Some("cur-42")
    );

    init_sync_session(&host, &mut state);
    install_credentials(&host, &mut state);
    let unnamed = call_proto_err(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteContainerMutation",
        &read_folder_access_req(""),
    );
    assert_eq!(unnamed.code, i32::from(ErrorCode::InvalidArgument));

    let req_id = start_read_folder_access(&host, &mut state, "ctr-1");
    set_org_sync_pause_proto(&host, &mut state, "org-1", true);
    let done: pb::SyncDeliverHttpResponseResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
        &pb::SyncDeliverHttpResponseRequest {
            request_id: req_id,
            status: 200,
            headers: Vec::new(),
            body: b"{}".to_vec(),
        },
    )
    .unwrap();
    let status = done.status.unwrap();
    let refused = last_remote_workflow_result(&status);
    assert!(!refused.ok);
    assert_eq!(
        refused.error.as_deref(),
        Some("sync is paused for container 'ctr-1'")
    );
}
