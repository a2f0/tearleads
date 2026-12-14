#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;

use crate::commands::dispatch_engine_command_with_state;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

fn call_raw(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
    let resp = dispatch_engine_command_with_state(host, state, &req);
    serde_json::from_slice(&resp).unwrap()
}

pub(crate) fn call_ok(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let val = call_raw(host, state, method, params);
    assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
    val["result"].clone()
}

pub(crate) fn slice_rev(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    slice: &str,
) -> u64 {
    let res = call_ok(host, state, "listSliceRevisions", &json!({}));
    res["revisions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["slice"] == slice)
        .and_then(|e| e["revision"].as_u64())
        .unwrap()
}

pub(crate) fn exec_sql(host: &NativeCallbackHost, sql: &str, bindings: Vec<SqlValue>) {
    host.db
        .borrow_mut()
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings,
        })
        .unwrap();
}

#[test]
fn bootstrap_local_root_characteristics_and_local_orgs() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));

    let rev_before = slice_rev(&host, &mut state, "explorer");
    let first = call_ok(
        &host,
        &mut state,
        "bootstrapLocalRootContainer",
        &json!({ "containerId": "root-local", "organizationId": "org-local" }),
    );
    assert_eq!(first["containerId"], "root-local");
    assert_eq!(first["created"], true);
    let rev_after = slice_rev(&host, &mut state, "explorer");
    assert!(rev_after > rev_before);

    let second = call_ok(
        &host,
        &mut state,
        "bootstrapLocalRootContainer",
        &json!({ "containerId": "root-local", "organizationId": "org-local" }),
    );
    assert_eq!(second["created"], false);
    assert_eq!(slice_rev(&host, &mut state, "explorer"), rev_after);

    let chars = call_ok(&host, &mut state, "getDatabaseCharacteristics", &json!({}));
    let tables = chars["tables"].as_array().unwrap();
    assert!(chars["tableCount"].as_u64().unwrap() > 10);
    assert!(chars["totalRowCount"].as_u64().unwrap() >= 2);
    for t in tables {
        let name = t["name"].as_str().unwrap();
        assert!(
            !name.starts_with("sqlite_"),
            "internal table leaked: {name}"
        );
        assert!(!name.ends_with("_fts"), "virtual FTS table leaked: {name}");
        assert!(!name.ends_with("_fts_data"), "shadow table leaked: {name}");
        assert!(!name.ends_with("_fts_idx"), "shadow table leaked: {name}");
        assert!(
            !name.ends_with("_fts_content"),
            "shadow table leaked: {name}"
        );
        assert!(
            !name.ends_with("_fts_docsize"),
            "shadow table leaked: {name}"
        );
        assert!(
            !name.ends_with("_fts_config"),
            "shadow table leaked: {name}"
        );
    }

    let orgs = call_ok(&host, &mut state, "listLocalOrganizations", &json!({}));
    let local_org = orgs["organizations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["organizationId"] == "org-local")
        .expect("expected org-local");
    assert_eq!(local_org["containerCount"], 1);
    assert_eq!(local_org["paused"], false);
}

#[test]
fn identity_account_binding_refuses_forward_and_reverse_equivocation() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));

    let (pk1, _) = ml_dsa87_keygen(&[0x11_u8; 32]).unwrap();
    let (kem1, _) = ml_kem1024_keygen(&[0x12_u8; 64]).unwrap();
    let (pk2, _) = ml_dsa87_keygen(&[0x21_u8; 32]).unwrap();
    let (kem2, _) = ml_kem1024_keygen(&[0x22_u8; 64]).unwrap();
    let fp1 = hex_lower(&sha256_bytes(&pk1));

    let none_bound = call_ok(
        &host,
        &mut state,
        "getBoundUserId",
        &json!({ "identityTrustDomain": "https://api.example", "signingKeyFingerprint": fp1 }),
    );
    assert!(none_bound["userId"].is_null());

    let bound = call_ok(
        &host,
        &mut state,
        "setIdentityAccountBinding",
        &json!({
            "identityTrustDomain": "https://api.example",
            "userId": "user-a",
            "signingPublicKeyBase64": encode_canonical_base64(&pk1),
            "encapsulationPublicKeyBase64": encode_canonical_base64(&kem1),
            "provenance": "self"
        }),
    );
    assert_eq!(bound["userId"], "user-a");
    assert_eq!(bound["signingKeyFingerprint"], fp1);

    let lookup = call_ok(
        &host,
        &mut state,
        "getBoundUserId",
        &json!({ "identityTrustDomain": "https://api.example", "signingKeyFingerprint": fp1 }),
    );
    assert_eq!(lookup["userId"], "user-a");

    let rev_err = call_raw(
        &host,
        &mut state,
        "setIdentityAccountBinding",
        &json!({
            "identityTrustDomain": "https://api.example",
            "userId": "user-b",
            "signingPublicKeyBase64": encode_canonical_base64(&pk1),
            "encapsulationPublicKeyBase64": encode_canonical_base64(&kem1),
        }),
    );
    assert_eq!(rev_err["ok"], false);
    assert_eq!(rev_err["code"], "equivocation_detected");

    let fwd_err = call_raw(
        &host,
        &mut state,
        "setIdentityAccountBinding",
        &json!({
            "identityTrustDomain": "https://api.example",
            "userId": "user-a",
            "signingPublicKeyBase64": encode_canonical_base64(&pk2),
            "encapsulationPublicKeyBase64": encode_canonical_base64(&kem2),
        }),
    );
    assert_eq!(fwd_err["ok"], false);
    assert_eq!(fwd_err["code"], "equivocation_detected");
}

fn seed_enriched_search_fixture(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let _ = call_ok(host, state, "migrateSchema", &json!({}));

    for c in [
        json!({ "id": "ctr-root", "organizationId": "org-1", "displayName": "Root" }),
        json!({ "id": "ctr-trash", "parentId": "ctr-root", "organizationId": "org-1", "displayName": "Trash", "systemSlot": "trash" }),
        json!({ "id": "ctr-synced", "parentId": "ctr-root", "organizationId": "org-1", "displayName": "Synced", "serverCreatedAt": "2026-04-01T00:00:00.000Z" }),
    ] {
        let _ = call_ok(host, state, "upsertContainer", &c);
    }
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": "doc-note-1", "documentId": "srv-note-1", "containerId": "ctr-root",
            "organizationId": "org-1", "documentKind": "note", "icon": "file-text",
            "fields": { "title": "Alpha Architecture Note" }, "text": "Alpha Quantum search overview", "runtimePeerSeed": "seed-1"
        }),
    );
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": "doc-trashed", "containerId": "ctr-trash", "organizationId": "org-1",
            "documentKind": "note", "fields": { "title": "Quantum Trashed Note" },
            "text": "Zeta Quantum hidden when trash excluded", "runtimePeerSeed": "seed-1"
        }),
    );
    let before_primary = call_ok(host, state, "getContainer", &json!({ "id": "ctr-root" }));
    assert_eq!(before_primary["container"]["syncState"], "local-only");
    let _ = call_ok(
        host,
        state,
        "setContainerPrimaryDocument",
        &json!({ "containerId": "ctr-root", "documentId": "srv-note-1", "runtimePeerSeed": "seed-1" }),
    );
    exec_sql(
        host,
        r#"INSERT INTO "document_avatar_projection" (local_id, slot_id) VALUES (?1, 'avatar')"#,
        vec![SqlValue::Text("doc-note-1".to_owned())],
    );
    exec_sql(
        host,
        r#"INSERT INTO "document_attachment_blob_projection"
             (local_id, slot_id, blob_id, storage_key, mime_type, byte_length, content_sha256, updated_at)
           VALUES (?1, 'avatar', 'srv-blob-1', 'blob-av-1', 'image/png', 1024, 'aa', '2026-04-01T00:00:00.000Z')"#,
        vec![SqlValue::Text("doc-note-1".to_owned())],
    );
}

#[test]
fn enriched_containers_documents_and_structured_search() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    seed_enriched_search_fixture(&host, &mut state);

    let root_ctr = call_ok(
        &host,
        &mut state,
        "getContainer",
        &json!({ "id": "ctr-root" }),
    );
    assert_eq!(root_ctr["container"]["primaryDocumentId"], "srv-note-1");
    assert_eq!(root_ctr["container"]["syncState"], "local-only");
    let synced_ctr = call_ok(
        &host,
        &mut state,
        "getContainer",
        &json!({ "id": "ctr-synced" }),
    );
    assert_eq!(synced_ctr["container"]["syncState"], "synced");
    let _ = call_ok(
        &host,
        &mut state,
        "renameContainer",
        &json!({ "containerId": "ctr-synced", "name": "Synced Renamed", "runtimePeerSeed": "seed-1" }),
    );
    let synced_pending = call_ok(
        &host,
        &mut state,
        "getContainer",
        &json!({ "id": "ctr-synced" }),
    );
    assert_eq!(synced_pending["container"]["syncState"], "pending");

    let summary = call_ok(
        &host,
        &mut state,
        "loadDocumentSummary",
        &json!({ "localId": "doc-note-1" }),
    );
    assert_eq!(summary["document"]["containerId"], "ctr-root");
    assert_eq!(summary["document"]["icon"], "file-text");
    assert_eq!(summary["document"]["effectiveAccessLevel"], "admin");
    assert_eq!(summary["document"]["avatar"]["storageKey"], "blob-av-1");

    let all_docs = call_ok(
        &host,
        &mut state,
        "listAllDocuments",
        &json!({ "documentKind": "note", "sort": "title_asc", "limit": 10 }),
    );
    assert_eq!(all_docs["totalCount"], 2);
    assert_eq!(all_docs["documents"][0]["localId"], "doc-note-1");

    let search = call_ok(
        &host,
        &mut state,
        "searchDocuments",
        &json!({ "query": "Quantum", "scope": { "kind": "global", "trashContainerIds": ["ctr-trash"] } }),
    );
    assert_eq!(search["localIds"], json!(["doc-note-1"]));
    assert_eq!(search["totalCount"], 1);
    assert_eq!(search["items"][0]["itemKind"], "document");
}
