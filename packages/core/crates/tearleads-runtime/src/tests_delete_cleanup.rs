#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort as _, SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::hex_lower;

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_live_sync_fixtures::LiveActor;

fn call_state(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
    let resp = dispatch_engine_command_with_state(host, state, &req);
    serde_json::from_slice(&resp).unwrap()
}

fn call_ok(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let val = call_state(host, state, method, params);
    assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
    val
}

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
    let _ = call_ok(
        host,
        state,
        "syncInit",
        &json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "d-1" }),
    );
    let _ = call_ok(
        host,
        state,
        "syncSetSession",
        &json!({
            "userId": "u-1",
            "token": "tok-1",
            "issuedAtMs": 1_775_044_800_000_u64,
            "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 }
        }),
    );
}

fn install_credentials(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let credentials = LiveActor::new(7, "org-1", "u-1", "d-1").credentials_json("seed");
    let _ = call_ok(host, state, "syncInstallCredentials", &credentials);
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
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let key_b64 = encode_canonical_base64(&[0x31_u8; 32]);
    let _ = call_ok(
        &host,
        &mut state,
        "installBlobKey",
        &json!({ "blobKeyBase64": key_b64, "blobNamespace": "del-cleanup" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "writeBlob",
        &json!({ "storageKey": "blob-pending-shared", "dataBase64": encode_canonical_base64(b"pending-bytes") }),
    );
    let blob_sha = hex_lower(&PureRustBulkCrypto.sha256(b"pending-bytes"));
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-clean",
            "containerId": "ctr-1",
            "runtimePeerSeed": "seed-1",
            "text": "hello",
            "attachments": [
                { "slotId": "s1", "storageKey": "blob-pending-shared", "name": "f.bin", "byteLength": 13, "contentSha256": blob_sha }
            ]
        }),
    );
    seed_delete_guard_rows(&host);

    // Non-forced delete must refuse because a pending local_intent exists.
    let refused = call_state(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "localId": "doc-clean", "purgeBlobs": true }),
    );
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["code"], "pending_local_writes");

    // Forced delete removes intents, revalidations, discovery heads, AND preserves the blob referenced by other-doc's pending attachment.
    let deleted = call_ok(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "localId": "doc-clean", "force": true, "purgeBlobs": true }),
    );
    assert_eq!(deleted["result"]["deleted"], true);
    assert_eq!(deleted["result"]["purgedBlobCount"], 0);
    assert!(
        call_ok(
            &host,
            &mut state,
            "readBlob",
            &json!({ "storageKey": "blob-pending-shared" })
        )["result"]["dataBase64"]
            .is_string()
    );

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
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-p", "organizationId": "org-p" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-p", "containerId": "ctr-p", "runtimePeerSeed": "s1", "text": "x" }),
    );
    init_sync_session(&host, &mut state);
    install_credentials(&host, &mut state);

    // Ask who can open the container while org-p is unpaused, then pause org-p BEFORE delivery.
    let started = call_ok(
        &host,
        &mut state,
        "remoteContainerMutation",
        &json!({ "operation": "readFolderAccess", "containerId": "ctr-p" }),
    );
    let req_id = started["result"]["pendingHttpRequestId"].as_u64().unwrap();
    let _ = call_ok(
        &host,
        &mut state,
        "setOrgSyncPause",
        &json!({ "organizationId": "org-p", "paused": true }),
    );
    let body = serde_json::to_vec(&json!({
        "bundles": {},
        "omittedBundles": [],
        "policyEvidenceByOrganization": {},
        "results": [{ "containerId": "ctr-p", "failure": { "status": 404, "code": "not_found", "error": "x" } }]
    }))
    .unwrap();
    let delivered = call_ok(
        &host,
        &mut state,
        "syncDeliverHttpResponse",
        &json!({
            "requestId": req_id,
            "status": 200,
            "headers": [{ "name": "content-type", "value": "application/json" }],
            "bodyBase64": encode_canonical_base64(&body)
        }),
    );
    assert_eq!(delivered["result"]["lastWorkflowResult"]["ok"], false);

    // Park a document sync lane while org-p is paused, delete doc-p, then unpause org-p:
    // the deleted document must NOT reappear in pendingDocumentSyncs.
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "doc-p", "documentId": "srv-p" }),
    );
    let _ = call_ok(&host, &mut state, "syncStep", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "localId": "doc-p", "force": true }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "setOrgSyncPause",
        &json!({ "organizationId": "org-p", "paused": false }),
    );
    let after_resume = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert_eq!(
        after_resume["result"]["pendingDocumentSyncs"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
}

#[test]
fn request_then_delete_then_step_cancels_queued_lane_and_reclaims_pending_blob() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let key_b64 = encode_canonical_base64(&[0x44_u8; 32]);
    let _ = call_ok(
        &host,
        &mut state,
        "installBlobKey",
        &json!({ "blobKeyBase64": key_b64, "blobNamespace": "sched-cancel" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "writeBlob",
        &json!({ "storageKey": "blob-pending-only", "dataBase64": encode_canonical_base64(b"pending-only") }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-queued", "containerId": "ctr-q", "runtimePeerSeed": "s1", "text": "q" }),
    );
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
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "doc-queued", "documentId": "srv-queued" }),
    );
    let del = call_ok(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "localId": "doc-queued", "force": true, "purgeBlobs": true }),
    );
    assert_eq!(del["result"]["purgedBlobCount"], 1);
    assert_eq!(del["result"]["failedBlobKeys"], json!([]));
    assert!(
        call_ok(
            &host,
            &mut state,
            "readBlob",
            &json!({ "storageKey": "blob-pending-only" })
        )["result"]["dataBase64"]
            .is_null()
    );
    let stepped = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert_eq!(
        stepped["result"]["pendingDocumentSyncs"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
}

#[test]
fn filtered_intents_requester_org_read_model_empty_containers_and_inflight_read_pause() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-1", "organizationId": "org-1" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-1", "containerId": "ctr-1", "runtimePeerSeed": "s1", "text": "x" }),
    );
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

    let filtered = call_ok(
        &host,
        &mut state,
        "listLocalIntents",
        &json!({ "lane": "document.placement", "status": "pending", "limit": 1 }),
    );
    assert_eq!(filtered["result"]["intents"].as_array().unwrap().len(), 1);

    let rm = call_ok(
        &host,
        &mut state,
        "getOrgReadModel",
        &json!({ "organizationId": "org-1", "requesterUserId": "u-1" }),
    );
    assert_eq!(rm["result"]["appliedCursor"], "cur-42");

    init_sync_session(&host, &mut state);
    install_credentials(&host, &mut state);
    let unnamed = call_state(
        &host,
        &mut state,
        "remoteContainerMutation",
        &json!({ "operation": "readFolderAccess", "containerId": "" }),
    );
    assert_eq!(unnamed["ok"], false);
    assert_eq!(unnamed["code"], "invalid_params");

    let read = call_ok(
        &host,
        &mut state,
        "remoteContainerMutation",
        &json!({ "operation": "readFolderAccess", "containerId": "ctr-1" }),
    );
    let req_id = read["result"]["pendingHttpRequestId"].as_u64().unwrap();
    let _ = call_ok(
        &host,
        &mut state,
        "setOrgSyncPause",
        &json!({ "organizationId": "org-1", "paused": true }),
    );
    let done = call_ok(
        &host,
        &mut state,
        "syncDeliverHttpResponse",
        &json!({
            "requestId": req_id,
            "status": 200,
            "headers": [],
            "bodyBase64": encode_canonical_base64(b"{}")
        }),
    );
    let refused = &done["result"]["lastWorkflowResult"];
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["error"], "sync is paused for container 'ctr-1'");
}
