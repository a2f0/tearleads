#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::BulkCryptoPort as _;
use tearleads_client::repos::checkpoints::{
    DocumentPurgeCheckpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    LocalSyncNoticeRecord, record_local_sync_notice, upsert_local_intent,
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

fn setup_host_with_blob_key() -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    assert_eq!(
        call_state(&host, &mut state, "migrateSchema", &json!({}))["ok"],
        true
    );
    let key_b64 = encode_canonical_base64(&[0x42_u8; 32]);
    let install = call_state(
        &host,
        &mut state,
        "installBlobKey",
        &json!({ "blobKeyBase64": key_b64, "blobNamespace": "test-scope" }),
    );
    assert_eq!(install["ok"], true);
    (host, state)
}

#[test]
fn container_crud_search_tombstone_and_cascade_delete_round_trip() {
    let (host, mut state) = setup_host_with_blob_key();
    assert_eq!(
        call_state(
            &host,
            &mut state,
            "upsertContainer",
            &json!({ "id": "root-1", "organizationId": "org-1", "displayName": "Workspace Root" })
        )["ok"],
        true
    );
    assert_eq!(
        call_state(
            &host,
            &mut state,
            "upsertContainer",
            &json!({
                "id": "child-1",
                "organizationId": "org-1",
                "parentId": "root-1",
                "displayName": "Quarterly Invoices"
            })
        )["ok"],
        true
    );
    let got = call_state(
        &host,
        &mut state,
        "getContainer",
        &json!({ "id": "child-1" }),
    );
    assert_eq!(got["result"]["container"]["parentId"], "root-1");
    let children = call_state(
        &host,
        &mut state,
        "listChildContainers",
        &json!({ "parentId": "root-1" }),
    );
    assert_eq!(
        children["result"]["containers"].as_array().unwrap().len(),
        1
    );
    let hits = call_state(
        &host,
        &mut state,
        "searchContainers",
        &json!({ "query": "Invoices" }),
    );
    assert_eq!(hits["result"]["containerIds"], json!(["child-1"]));
    let tomb = call_state(
        &host,
        &mut state,
        "recordContainerTombstone",
        &json!({ "containerId": "child-1", "reason": "deleted" }),
    );
    assert_eq!(tomb["result"]["generation"], 1);
    assert_eq!(tomb["result"]["reason"], "deleted");

    let del = call_state(
        &host,
        &mut state,
        "deleteContainers",
        &json!({ "ids": ["child-1", "missing-id"] }),
    );
    assert_eq!(del["result"]["deletedCount"], 1);
    assert!(
        call_state(
            &host,
            &mut state,
            "getContainer",
            &json!({ "id": "child-1" })
        )["result"]["container"]
            .is_null()
    );
    assert_eq!(
        call_state(
            &host,
            &mut state,
            "searchContainers",
            &json!({ "query": "Invoices" })
        )["result"]["containerIds"],
        json!([])
    );
}

fn seed_contact_and_shared_blob_docs(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let payload = b"shared attachment bytes";
    let sha = hex_lower(&PureRustBulkCrypto.sha256(payload));
    for key in ["blob-shared", "blob-only-1"] {
        assert_eq!(
            call_state(
                host,
                state,
                "writeBlob",
                &json!({ "storageKey": key, "dataBase64": encode_canonical_base64(payload) })
            )["ok"],
            true
        );
    }
    assert_eq!(
        call_state(
            host,
            state,
            "saveDocument",
            &json!({
                "localId": "contact-1",
                "containerId": "ctr-a",
                "documentKind": "contact",
                "runtimePeerSeed": "seed-1",
                "fields": { "firstName": "Ada", "lastName": "Lovelace" },
                "attachments": [
                    { "slotId": "s1", "storageKey": "blob-shared", "name": "a.bin", "byteLength": payload.len(), "contentSha256": sha },
                    { "slotId": "s2", "storageKey": "blob-only-1", "name": "b.bin", "byteLength": payload.len(), "contentSha256": sha }
                ]
            }),
        )["ok"],
        true
    );
    assert_eq!(
        call_state(
            host,
            state,
            "saveDocument",
            &json!({
                "localId": "note-2",
                "containerId": "ctr-a",
                "runtimePeerSeed": "seed-1",
                "text": "references shared blob",
                "attachments": [
                    { "slotId": "s1", "storageKey": "blob-shared", "name": "a.bin", "byteLength": payload.len(), "contentSha256": sha }
                ]
            }),
        )["ok"],
        true
    );
}

#[test]
fn document_lifecycle_links_history_contacts_and_shared_blob_purge_guard() {
    let (host, mut state) = setup_host_with_blob_key();
    seed_contact_and_shared_blob_docs(&host, &mut state);

    let contacts = call_state(&host, &mut state, "listContacts", &json!({}));
    assert_eq!(contacts["result"]["contacts"].as_array().unwrap().len(), 1);
    assert_eq!(contacts["result"]["contacts"][0]["firstName"], "Ada");

    assert_eq!(
        call_state(
            &host,
            &mut state,
            "setDocumentContainerLinks",
            &json!({ "localId": "contact-1", "containerIds": ["ctr-b", "ctr-c"] }),
        )["ok"],
        true
    );
    let links = call_state(
        &host,
        &mut state,
        "listDocumentContainerLinks",
        &json!({ "localId": "contact-1" }),
    );
    assert_eq!(links["result"]["containerIds"], json!(["ctr-b", "ctr-c"]));

    let history = call_state(
        &host,
        &mut state,
        "listDocumentHistory",
        &json!({ "localId": "contact-1", "includePayloads": false }),
    );
    assert_eq!(history["result"]["updates"].as_array().unwrap().len(), 1);
    assert!(history["result"]["updates"][0].get("updateData").is_none());

    // Unsynced local updates refuse non-forced delete; force + purgeBlobs cleans up unreferenced blobs only.
    let blocked = call_state(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "localId": "contact-1", "purgeBlobs": true }),
    );
    assert_eq!(blocked["ok"], false);
    assert_eq!(blocked["code"], "pending_local_writes");

    let del = call_state(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "localId": "contact-1", "force": true, "purgeBlobs": true }),
    );
    assert_eq!(del["result"]["deleted"], true);
    assert_eq!(del["result"]["purgedBlobCount"], 1);
    assert!(
        call_state(
            &host,
            &mut state,
            "readBlob",
            &json!({ "storageKey": "blob-only-1" })
        )["result"]["dataBase64"]
            .is_null()
    );
    assert!(
        call_state(
            &host,
            &mut state,
            "readBlob",
            &json!({ "storageKey": "blob-shared" })
        )["result"]["dataBase64"]
            .is_string()
    );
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
            evidence_hashes: std::collections::BTreeMap::new(),
            detected_at: "2026-04-01T00:00:02Z".to_owned(),
            last_detected_at: "2026-04-01T00:00:02Z".to_owned(),
            occurrence_count: 1,
        },
    )
    .unwrap();
    let _ = save_user_device_enrollment(
        &mut storage,
        &UserDeviceEnrollment {
            identity_trust_domain: "https://api.example".to_owned(),
            user_id: "alice".to_owned(),
            status: DeviceEnrollmentStatus::Enrolled,
            device_id: "dev-1".to_owned(),
            signing_public_key: "pub-sign".to_owned(),
            signing_private_key: "SECRET-SIGN-KEY".to_owned(),
            encapsulation_public_key: "pub-enc".to_owned(),
            encapsulation_secret_key: "SECRET-ENC-KEY".to_owned(),
            key_epoch_secrets: "[\"SECRET-EPOCH\"]".to_owned(),
            chain_version: 2,
            chain_state_hash: "a".repeat(64),
            updated_at: "2026-04-01T00:00:03Z".to_owned(),
        },
        false,
    )
    .unwrap();
}

#[test]
fn org_pauses_intents_incidents_and_redacted_device_enrollment() {
    let (host, mut state) = setup_host_with_blob_key();
    seed_org_runtime_fixtures(&host);

    assert_eq!(
        call_state(
            &host,
            &mut state,
            "setOrgSyncPause",
            &json!({ "organizationId": "org-1", "paused": true })
        )["result"]["paused"],
        true
    );
    let pauses = call_state(&host, &mut state, "listOrgSyncPauses", &json!({}));
    assert_eq!(pauses["result"]["pausedOrganizationIds"], json!(["org-1"]));
    let rm = call_state(
        &host,
        &mut state,
        "getOrgReadModel",
        &json!({ "organizationId": "org-1" }),
    );
    assert_eq!(rm["result"]["paused"], true);
    assert_eq!(
        call_state(&host, &mut state, "listLocalIntents", &json!({}))["result"]["intents"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        call_state(&host, &mut state, "listLocalSyncNotices", &json!({}))["result"]["notices"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        call_state(&host, &mut state, "listSecurityIncidents", &json!({}))["result"]["incidents"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let enroll = call_state(
        &host,
        &mut state,
        "getDeviceEnrollment",
        &json!({ "identityTrustDomain": "https://api.example", "userId": "alice" }),
    );
    let serialized = enroll.to_string();
    assert_eq!(enroll["result"]["enrollment"]["status"], "enrolled");
    assert!(!serialized.contains("SECRET-SIGN-KEY"));
    assert!(!serialized.contains("SECRET-ENC-KEY"));
    assert!(!serialized.contains("SECRET-EPOCH"));
}

#[test]
fn step_driven_sync_workflows_and_purge_checkpoint_skip() {
    let (host, mut state) = setup_host_with_blob_key();
    assert_eq!(
        call_state(
            &host,
            &mut state,
            "syncInit",
            &json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "d-1" })
        )["ok"],
        true
    );
    assert_eq!(
        call_state(
            &host,
            &mut state,
            "syncSetSession",
            &json!({
                "userId": "u-1",
                "token": "tok-1",
                "issuedAtMs": 1_775_044_800_000_u64,
                "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 }
            })
        )["ok"],
        true
    );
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
    let _ = call_state(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "loc-purged", "documentId": "doc-purged" }),
    );
    let stepped = call_state(&host, &mut state, "syncStep", &json!({}));
    assert_eq!(
        stepped["result"]["pendingDocumentSyncs"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    let started = call_state(
        &host,
        &mut state,
        "syncFetchPurgeProof",
        &json!({ "documentId": "doc-1" }),
    );
    assert_eq!(started["ok"], true);
    let req_id = started["result"]["pendingHttpRequestId"].as_u64().unwrap();
    let effects = started["result"]["effects"].as_array().unwrap();
    assert_eq!(effects[0]["type"], "sendHttp");
    assert_eq!(
        effects[0]["url"],
        "https://api.example/documents/doc-1/purge"
    );

    let proof_bytes =
        serde_json::to_vec(&json!({ "documentId": "doc-1", "purged": true })).unwrap();
    let delivered = call_state(
        &host,
        &mut state,
        "syncDeliverHttpResponse",
        &json!({
            "requestId": req_id,
            "status": 200,
            "headers": [{ "name": "content-type", "value": "application/json" }],
            "bodyBase64": encode_canonical_base64(&proof_bytes)
        }),
    );
    assert_eq!(
        delivered["result"]["lastWorkflowResult"]["kind"],
        "purgeProofFetch"
    );
    assert_eq!(delivered["result"]["lastWorkflowResult"]["ok"], true);
    assert_eq!(
        delivered["result"]["lastWorkflowResult"]["proof"]["documentId"],
        "doc-1"
    );
}
