#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult};

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

fn call<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
    serde_json::from_slice(&dispatch_engine_command_with_state(host, state, &req)).unwrap()
}

fn call_ok<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let resp = call(host, state, method, params);
    assert_eq!(resp["ok"], true, "{method} failed: {resp}");
    resp["result"].clone()
}

/// Wrapper host that fails SQL queries matching `fail_substring` to prove
/// summary/query paths propagate storage errors instead of swallowing them.
struct FailingSqlHost {
    inner: NativeCallbackHost,
    fail_substring: &'static str,
}

impl EngineHostCallbacks for FailingSqlHost {
    fn now_ms(&self) -> u64 {
        self.inner.now_ms()
    }
    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        self.inner.fill_random(dst)
    }
    fn exec_sql_direct(&self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query.sql.contains(self.fail_substring) {
            return Err(PortError::Io("injected storage failure".to_owned()));
        }
        self.inner.exec_sql_direct(query)
    }
    fn read_blob_direct(
        &self,
        storage_key: &str,
    ) -> Result<Option<Vec<u8>>, tearleads_engine::blobs::BlobError> {
        self.inner.read_blob_direct(storage_key)
    }
    fn write_blob_direct(
        &self,
        storage_key: &str,
        bytes: &[u8],
    ) -> Result<(), tearleads_engine::blobs::BlobError> {
        self.inner.write_blob_direct(storage_key, bytes)
    }
    fn delete_blob_direct(
        &self,
        storage_key: &str,
    ) -> Result<(), tearleads_engine::blobs::BlobError> {
        self.inner.delete_blob_direct(storage_key)
    }
}

#[test]
fn bootstrap_local_root_honors_org_and_explicit_id_and_refuses_conflicts() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));

    // Seed a synced org root + child + system-slot container.
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-org-1", "organizationId": "org-1", "displayName": "Org 1 Root", "serverCreatedAt": "2026-04-01T00:00:00.000Z" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-child", "parentId": "ctr-org-1", "organizationId": "org-1", "displayName": "Child" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-trash", "organizationId": "org-1", "displayName": "Trash", "systemSlot": "trash" }),
    );

    // 1) Unscoped bootstrap MUST NOT steal org-1's synced root; it creates a local-only root.
    let local = call_ok(&host, &mut state, "bootstrapLocalRootContainer", &json!({}));
    assert_eq!(local["created"], true);
    assert_ne!(local["containerId"], "ctr-org-1");

    // 2) Scoped bootstrap for org-1 matches existing org-1 root idempotently.
    let org1 = call_ok(
        &host,
        &mut state,
        "bootstrapLocalRootContainer",
        &json!({ "organizationId": "org-1" }),
    );
    assert_eq!(org1["created"], false);
    assert_eq!(org1["containerId"], "ctr-org-1");

    // 3) Scoped bootstrap for org-2 creates a new org-2 root.
    let org2 = call_ok(
        &host,
        &mut state,
        "bootstrapLocalRootContainer",
        &json!({ "organizationId": "org-2", "containerId": "ctr-org-2" }),
    );
    assert_eq!(org2["created"], true);
    assert_eq!(org2["containerId"], "ctr-org-2");

    // 4) Conflicting organizationId on explicit containerId is refused with invalid_params.
    let org_conflict = call(
        &host,
        &mut state,
        "bootstrapLocalRootContainer",
        &json!({ "containerId": "ctr-org-1", "organizationId": "org-2" }),
    );
    assert_eq!(org_conflict["ok"], false);
    assert_eq!(org_conflict["code"], "invalid_params");

    // 5) Non-root and system-slot containerId targets are refused.
    let child_err = call(
        &host,
        &mut state,
        "bootstrapLocalRootContainer",
        &json!({ "containerId": "ctr-child" }),
    );
    assert_eq!(child_err["ok"], false);
    assert_eq!(child_err["code"], "invalid_params");

    let slot_err = call(
        &host,
        &mut state,
        "bootstrapLocalRootContainer",
        &json!({ "containerId": "ctr-trash" }),
    );
    assert_eq!(slot_err["ok"], false);
    assert_eq!(slot_err["code"], "invalid_params");
}

#[test]
fn encode_container_summaries_caches_primary_doc_and_propagates_storage_errors() {
    let inner = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&inner, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &inner,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-1", "organizationId": "org-1", "displayName": "Root" }),
    );
    for (lid, did) in [("doc-1", "srv-doc-1"), ("doc-2", "srv-doc-2")] {
        let _ = call_ok(
            &inner,
            &mut state,
            "saveDocument",
            &json!({
                "localId": lid,
                "documentId": did,
                "containerId": "ctr-1",
                "organizationId": "org-1",
                "documentKind": "note",
                "text": lid,
                "runtimePeerSeed": "seed-1"
            }),
        );
    }
    let _ = call_ok(
        &inner,
        &mut state,
        "setContainerPrimaryDocument",
        &json!({ "containerId": "ctr-1", "documentId": "srv-doc-1", "runtimePeerSeed": "seed-1" }),
    );

    // Repeated reads hit primary-doc cache, then reflect updates immediately.
    let r1 = call_ok(
        &inner,
        &mut state,
        "getContainer",
        &json!({ "id": "ctr-1" }),
    );
    assert_eq!(r1["container"]["primaryDocumentId"], "srv-doc-1");
    let r2 = call_ok(&inner, &mut state, "listContainers", &json!({}));
    assert_eq!(r2["containers"][0]["primaryDocumentId"], "srv-doc-1");

    let _ = call_ok(
        &inner,
        &mut state,
        "setContainerPrimaryDocument",
        &json!({ "containerId": "ctr-1", "documentId": "srv-doc-2", "runtimePeerSeed": "seed-1" }),
    );
    let r3 = call_ok(
        &inner,
        &mut state,
        "getContainer",
        &json!({ "id": "ctr-1" }),
    );
    assert_eq!(r3["container"]["primaryDocumentId"], "srv-doc-2");

    // Injected SQL error on local_intents MUST fail closed instead of reporting "synced".
    let failing = FailingSqlHost {
        inner,
        fail_substring: "local_intents",
    };
    let err = call(&failing, &mut state, "listContainers", &json!({}));
    assert_eq!(err["ok"], false);
    assert_eq!(err["code"], "repo_error");
}

#[test]
fn scope_filter_rejects_malformed_scope_fields_and_hides_slot_descendants() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));

    for c in [
        json!({ "id": "ctr-vis", "organizationId": "org-1", "displayName": "Visible" }),
        json!({ "id": "ctr-slot", "organizationId": "org-1", "displayName": "Hidden Slot", "systemSlot": "sys_v1_hidden" }),
        json!({ "id": "ctr-slot-child", "parentId": "ctr-slot", "organizationId": "org-1", "displayName": "Hidden Nested" }),
    ] {
        let _ = call_ok(&host, &mut state, "upsertContainer", &c);
    }
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-vis", "containerId": "ctr-vis", "organizationId": "org-1", "documentKind": "note", "text": "Beacon visible", "runtimePeerSeed": "s1" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-hidden-child", "containerId": "ctr-slot-child", "organizationId": "org-1", "documentKind": "note", "text": "Beacon nested hidden", "runtimePeerSeed": "s1" }),
    );

    // Malformed scope fields MUST fail with invalid_params rather than silently falling back.
    let bad1 = call(
        &host,
        &mut state,
        "searchDocuments",
        &json!({ "query": "Beacon", "scope": { "containerId": 123 } }),
    );
    assert_eq!(bad1["ok"], false);
    assert_eq!(bad1["code"], "invalid_params");

    let bad2 = call(
        &host,
        &mut state,
        "searchDocuments",
        &json!({ "query": "Beacon", "scope": { "trashContainerIds": "not-an-array" } }),
    );
    assert_eq!(bad2["ok"], false);
    assert_eq!(bad2["code"], "invalid_params");

    // Descendants of a hidden system_slot container MUST also be excluded.
    let scoped = call_ok(
        &host,
        &mut state,
        "searchDocuments",
        &json!({ "query": "Beacon", "visibleSystemSlots": ["sys_v1_allowed"] }),
    );
    assert_eq!(scoped["localIds"], json!(["doc-vis"]));
    assert_eq!(scoped["totalCount"], 1);
}

#[test]
fn list_pending_writes_total_count_reflects_uncapped_counts_under_small_limit() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-1", "organizationId": "org-1", "displayName": "Root" }),
    );
    for i in 1..=3 {
        let _ = call_ok(
            &host,
            &mut state,
            "saveDocument",
            &json!({
                "localId": format!("doc-{i}"),
                "containerId": "ctr-1",
                "organizationId": "org-1",
                "documentKind": "note",
                "text": format!("Note {i}"),
                "runtimePeerSeed": "s1"
            }),
        );
    }
    let pending = call_ok(
        &host,
        &mut state,
        "listPendingWrites",
        &json!({ "limit": 1 }),
    );
    assert_eq!(pending["queuedUpdates"].as_array().unwrap().len(), 1);
    assert_eq!(pending["totalCount"], 3);
}

#[test]
fn bootstrap_skips_metadata_doc_for_synced_root_and_derives_distinct_peer_ids() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));

    // Existing synced root with server-assigned metadata_document_id and NO
    // local container-metadata row yet: bootstrap must NOT fabricate one.
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({
            "id": "synced-root",
            "organizationId": "org-synced",
            "metadataDocumentId": "srv-meta-1",
            "displayName": "Synced Root"
        }),
    );
    let res = call_ok(
        &host,
        &mut state,
        "bootstrapLocalRootContainer",
        &json!({ "containerId": "synced-root", "organizationId": "org-synced" }),
    );
    assert_eq!(res["containerId"], "synced-root");
    assert_eq!(res["created"], false);
    let mut storage = HostStoragePort::new(&host);
    assert!(
        tearleads_client::repos::documents::get_document(
            &mut storage,
            "container-metadata",
            "synced-root"
        )
        .unwrap()
        .is_none(),
        "must not synthesize local metadata doc for unhydrated synced root"
    );

    // Local-only root bootstrap derives a non-hardcoded Loro peer ID from runtimePeerSeed.
    let r1 = call_ok(
        &host,
        &mut state,
        "bootstrapLocalRootContainer",
        &json!({ "containerId": "local-r1", "runtimePeerSeed": "seed-device-a" }),
    );
    assert_eq!(r1["created"], true);
    let r2 = call_ok(
        &host,
        &mut state,
        "bootstrapLocalRootContainer",
        &json!({ "containerId": "local-r2", "runtimePeerSeed": "seed-device-b" }),
    );
    assert_eq!(r2["created"], true);
    let d1 = tearleads_client::repos::documents::get_document(
        &mut storage,
        "container-metadata",
        "local-r1",
    )
    .unwrap()
    .unwrap();
    let d2 = tearleads_client::repos::documents::get_document(
        &mut storage,
        "container-metadata",
        "local-r2",
    )
    .unwrap()
    .unwrap();
    assert_ne!(d1.snapshot_end_version, d2.snapshot_end_version);
}

#[test]
fn alias_like_escapes_wildcards_and_scope_validates_folder_and_org() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "org-a-root", "organizationId": "org-a", "displayName": "A" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "c-pct",
            "containerId": "org-a-root",
            "organizationId": "org-a",
            "documentKind": "contact",
            "fields": { "firstName": "100% Real", "nickname": "100% Real", "userId": "u-pct" },
            "runtimePeerSeed": "s1"
        }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "c-num",
            "containerId": "org-a-root",
            "organizationId": "org-a",
            "documentKind": "contact",
            "fields": { "firstName": "1000 Real", "nickname": "1000 Real", "userId": "u-num" },
            "runtimePeerSeed": "s1"
        }),
    );
    let alias_hit = call_ok(
        &host,
        &mut state,
        "listContactIdentityCandidates",
        &json!({ "alias": "100%" }),
    );
    let cands = alias_hit["candidates"].as_array().unwrap();
    assert_eq!(cands.len(), 1);
    assert_eq!(cands[0]["localId"], "c-pct");

    // scope.kind == "folder" without containerId must be refused.
    let bad_folder = call(
        &host,
        &mut state,
        "searchDocuments",
        &json!({ "query": "", "allowEmptyQuery": true, "scope": { "kind": "folder" } }),
    );
    assert_eq!(bad_folder["ok"], false);
    assert_eq!(bad_folder["code"], "invalid_params");

    // containerId + mismatched organizationId must intersect (yielding 0), not ignore org.
    let mismatch = call_ok(
        &host,
        &mut state,
        "searchDocuments",
        &json!({
            "query": "",
            "allowEmptyQuery": true,
            "itemKinds": ["document"],
            "scope": { "kind": "folder", "containerId": "org-a-root", "organizationId": "org-b" }
        }),
    );
    assert_eq!(mismatch["totalCount"], 0);
    assert_eq!(mismatch["localIds"], json!([]));

    // Empty-query SQL paging + sort returns exact slice and accurate totalCount.
    let page = call_ok(
        &host,
        &mut state,
        "searchDocuments",
        &json!({
            "query": "",
            "allowEmptyQuery": true,
            "itemKinds": ["document"],
            "documentKinds": ["contact"],
            "sort": { "key": "name", "direction": "asc" },
            "offset": 1,
            "limit": 1,
            "scope": { "kind": "folder", "containerId": "org-a-root", "organizationId": "org-a" }
        }),
    );
    assert_eq!(page["totalCount"], 2);
    assert_eq!(page["localIds"].as_array().unwrap().len(), 1);
}
