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
        &LocalIntentRecord {
            id: "int-doc-1".to_owned(),
            lane: LocalIntentLane::DocumentPlacement,
            intent_type: "document.move".to_owned(),
            subject_id: "srv-clean".to_owned(),
            local_id: Some("doc-clean".to_owned()),
            target_container_id: "ctr-2".to_owned(),
            source_container_id: Some("ctr-1".to_owned()),
            replace_linked_containers: true,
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
    let _ = call_ok(
        &host,
        &mut state,
        "syncInit",
        &json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "d-1" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "syncSetSession",
        &json!({
            "userId": "u-1",
            "token": "tok-1",
            "issuedAtMs": 1_775_044_800_000_u64,
            "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 }
        }),
    );

    // Start container projection query while org-p is unpaused, then pause org-p BEFORE delivery.
    let started = call_ok(
        &host,
        &mut state,
        "syncQueryContainerProjections",
        &json!({ "containerIds": ["ctr-p"] }),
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
