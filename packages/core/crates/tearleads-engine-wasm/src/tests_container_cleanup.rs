#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};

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

#[test]
fn delete_containers_guards_pending_intents_and_cleans_dangling_links() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    for id in ["ctr-del", "ctr-keep"] {
        let _ = call_ok(
            &host,
            &mut state,
            "upsertContainer",
            &json!({ "id": id, "organizationId": "org-1" }),
        );
    }
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-relink", "containerId": "ctr-del", "runtimePeerSeed": "s1", "text": "x" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "setDocumentContainerLinks",
        &json!({ "localId": "doc-relink", "containerIds": ["ctr-del", "ctr-keep"] }),
    );
    {
        let mut storage = HostStoragePort::new(&host);
        upsert_local_intent(
            &mut storage,
            &LocalIntentRecord {
                id: "int-ctr-1".to_owned(),
                lane: LocalIntentLane::ContainerCreate,
                intent_type: "container.create".to_owned(),
                subject_id: "ctr-del".to_owned(),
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
    }
    let refused = call_state(
        &host,
        &mut state,
        "deleteContainers",
        &json!({ "ids": ["ctr-del"] }),
    );
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["code"], "pending_local_writes");

    let _ = call_ok(
        &host,
        &mut state,
        "deleteContainers",
        &json!({ "ids": ["ctr-del"], "force": true }),
    );
    assert_eq!(
        call_ok(
            &host,
            &mut state,
            "listDocumentContainerLinks",
            &json!({ "localId": "doc-relink" })
        )["result"]["containerIds"],
        json!(["ctr-keep"])
    );
    assert_eq!(
        call_ok(
            &host,
            &mut state,
            "listDocuments",
            &json!({ "containerId": "ctr-keep" })
        )["result"]["documents"][0]["localId"],
        "doc-relink"
    );
}

#[test]
fn logout_emits_cancelled_workflow_result_and_invalid_limit_rejected() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let bad_limit = call_state(
        &host,
        &mut state,
        "listContacts",
        &json!({ "limit": "bad" }),
    );
    assert_eq!(bad_limit["code"], "invalid_params");
    let zero_limit = call_state(&host, &mut state, "listContacts", &json!({ "limit": 0 }));
    assert_eq!(zero_limit["code"], "invalid_params");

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
    let _ = call_ok(
        &host,
        &mut state,
        "syncFetchPurgeProof",
        &json!({ "documentId": "doc-1" }),
    );
    let logged_out = call_ok(&host, &mut state, "syncLogout", &json!({}));
    assert_eq!(
        logged_out["result"]["lastWorkflowResult"]["kind"],
        "purgeProofFetch"
    );
    assert_eq!(logged_out["result"]["lastWorkflowResult"]["ok"], false);
}

#[test]
fn awaiting_parent_listing_releases_on_empty_parent_page_and_guards_inflight_create() {
    use crate::tests_intent_replay_extra::upsert_synced_ctr;
    use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
    use crate::tests_live_sync_fixtures::{deliver_http_json, find_http_effect};
    use crate::tests_mutations::ROOT_ID;

    let (host, mut state, _actor) = setup_authed_engine(true);
    let sibling = "20000000-0000-4000-8000-000000000088";
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, sibling, Some(ROOT_ID), "Other", None);

    // #3946 flow: create local-only system folder, then promote with awaitParentListing: true.
    let created = call_ok(
        &host,
        &mut state,
        "ensureSystemContainer",
        &json!({
            "parentId": ROOT_ID, "organizationId": ORG_ID, "systemSlot": "contacts",
            "name": "Contacts", "deferRemoteSync": true, "runtimePeerSeed": RUNTIME_SEED,
        }),
    )["result"]
        .clone();
    let contacts_id = created["container"]["id"].as_str().unwrap().to_owned();
    let promoted = call_ok(
        &host,
        &mut state,
        "ensureSystemContainer",
        &json!({
            "parentId": ROOT_ID, "organizationId": ORG_ID, "systemSlot": "contacts",
            "name": "Contacts", "promoteLocalOnly": true, "awaitParentListing": true,
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    )["result"]
        .clone();
    assert_eq!(promoted["promoted"], true);
    assert_eq!(promoted["intentEnqueued"], true);

    // awaiting_parent_listing is an active sync wait, NOT a blocked/discardable create.
    let discard_waiting = call_state(
        &host,
        &mut state,
        "discardBlockedContainerCreate",
        &json!({ "containerId": contacts_id }),
    );
    assert_eq!(discard_waiting["ok"], false);

    // First syncStep must crawl ROOT_ID's parent lane before posting create.
    let step1 = call_ok(&host, &mut state, "syncStep", &json!({}))["result"].clone();
    let (crawl_req, method1, url1, _) = find_http_effect(&step1).expect("parent crawl request");
    assert_eq!(method1, "POST");
    assert!(
        url1.contains("/containers/parent-lanes/query"),
        "unexpected {url1}"
    );

    // Advance clock and deliver an EMPTY parent page (nextWatermark: null).
    host.advance_ms(1_000);
    let empty_page = json!({
        "results": [{
            "laneId": format!("parent:{ROOT_ID}"),
            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null },
        }],
    });
    let after_empty = deliver_http_json(&host, &mut state, crawl_req, 200, &empty_page);

    // Next HTTP effect must immediately advance to container.create replay
    // (writer-projections query), NOT loop back to /containers/sync/query!
    let next_status = if find_http_effect(&after_empty).is_some() {
        after_empty
    } else {
        call_ok(&host, &mut state, "syncStep", &json!({}))["result"].clone()
    };
    let (_replay_req, _m2, url2, _) =
        find_http_effect(&next_status).expect("expected create replay HTTP request");
    assert!(
        url2.contains("/containers/writer-projections/query"),
        "expected intent replay projection fetch after empty parent crawl, got {url2}"
    );

    // While container.create replay is in flight, moving, discarding, deleting,
    // or purging the local folder must refuse so the server never retains an orphan.
    let move_busy = call_state(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": contacts_id, "targetParentId": sibling }),
    );
    assert_eq!(move_busy["ok"], false);
    assert_eq!(move_busy["code"], "container_create_in_flight");

    let discard_busy = call_state(
        &host,
        &mut state,
        "discardBlockedContainerCreate",
        &json!({ "containerId": contacts_id }),
    );
    assert_eq!(discard_busy["ok"], false);
    assert_eq!(discard_busy["code"], "container_create_in_flight");

    let delete_busy = call_state(
        &host,
        &mut state,
        "deleteContainer",
        &json!({ "containerId": contacts_id }),
    );
    assert_eq!(delete_busy["ok"], false);
    assert_eq!(delete_busy["code"], "container_create_in_flight");

    let purge_busy = call_state(
        &host,
        &mut state,
        "purgeContainer",
        &json!({ "containerId": contacts_id }),
    );
    assert_eq!(purge_busy["ok"], false);
    assert_eq!(purge_busy["code"], "container_create_in_flight");
}

#[test]
fn cancel_container_move_refuses_while_move_intent_replay_is_in_flight() {
    use crate::tests_intent_replay_extra::upsert_synced_ctr;
    use crate::tests_live_sync::setup_authed_engine;
    use crate::tests_live_sync_fixtures::find_http_effect;
    use crate::tests_mutations::ROOT_ID;

    let (host, mut state, _actor) = setup_authed_engine(true);
    let src = "20000000-0000-4000-8000-000000000091";
    let dst = "20000000-0000-4000-8000-000000000092";
    let folder = "20000000-0000-4000-8000-000000000093";
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, src, Some(ROOT_ID), "Src", None);
    upsert_synced_ctr(&host, &mut state, dst, Some(ROOT_ID), "Dst", None);
    upsert_synced_ctr(&host, &mut state, folder, Some(src), "Mover", None);

    let _ = call_ok(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": folder, "targetParentId": dst }),
    );
    let step = call_ok(&host, &mut state, "syncStep", &json!({}))["result"].clone();
    assert!(
        find_http_effect(&step).is_some(),
        "expected in-flight move replay"
    );

    let cancel_busy = call_state(
        &host,
        &mut state,
        "cancelContainerMove",
        &json!({ "containerId": folder }),
    );
    assert_eq!(cancel_busy["ok"], false);
    assert_eq!(cancel_busy["code"], "container_move_in_flight");

    let move_back_busy = call_state(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": folder, "targetParentId": src }),
    );
    assert_eq!(move_back_busy["ok"], false);
    assert_eq!(move_back_busy["code"], "container_move_in_flight");
}

#[test]
fn relink_document_refuses_while_placement_intent_replay_is_in_flight() {
    use crate::tests_intent_replay_extra::upsert_synced_ctr;
    use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
    use crate::tests_live_sync_fixtures::find_http_effect;
    use crate::tests_mutations::ROOT_ID;

    let (host, mut state, _actor) = setup_authed_engine(true);
    let src = "20000000-0000-4000-8000-000000000094";
    let dst = "20000000-0000-4000-8000-000000000095";
    let doc_id = "30000000-0000-4000-8000-000000000096";
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, src, Some(ROOT_ID), "Src", None);
    upsert_synced_ctr(&host, &mut state, dst, Some(ROOT_ID), "Dst", None);
    let saved_sync = state.sync.take();
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-relink-busy", "documentId": doc_id,
            "containerId": src, "organizationId": ORG_ID,
            "runtimePeerSeed": RUNTIME_SEED, "text": "hello",
        }),
    );
    state.sync = saved_sync;
    let _ = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": "doc-relink-busy", "addContainerIds": [dst] }),
    );
    let step = call_ok(&host, &mut state, "syncStep", &json!({}))["result"].clone();
    assert!(
        find_http_effect(&step).is_some(),
        "expected in-flight document.placement replay"
    );

    let relink_busy = call_state(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": "doc-relink-busy", "removeContainerIds": [dst] }),
    );
    assert_eq!(relink_busy["ok"], false);
    assert_eq!(relink_busy["code"], "document_relink_in_flight");
}

#[test]
fn bare_404_without_code_is_not_already_gone_and_noop_restore_keeps_slice_revisions() {
    use tearleads_engine::sync::SyncError;
    use tearleads_engine::sync::mutations::wire_types::{
        is_already_deleted_container_error, is_already_purged_or_missing_doc_error,
    };

    let bare_404 = SyncError::HttpStatus {
        status: 404,
        code: None,
        message: "gateway not found".to_owned(),
        retry_after_ms: None,
        body: None,
    };
    assert!(!is_already_purged_or_missing_doc_error(&bare_404));
    assert!(!is_already_deleted_container_error(&bare_404));
    let explicit_doc_404 = SyncError::HttpStatus {
        status: 404,
        code: Some("document_purged".to_owned()),
        message: "purged".to_owned(),
        retry_after_ms: None,
        body: None,
    };
    assert!(is_already_purged_or_missing_doc_error(&explicit_doc_404));
    let explicit_ctr_404 = SyncError::HttpStatus {
        status: 404,
        code: Some("container_not_found".to_owned()),
        message: "missing".to_owned(),
        retry_after_ms: None,
        body: None,
    };
    assert!(is_already_deleted_container_error(&explicit_ctr_404));

    let (host, mut state) = crate::tests_mutations::setup_local_root();
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-noop", "containerId": crate::tests_mutations::ROOT_ID,
            "organizationId": "org-1", "runtimePeerSeed": "seed-1", "text": "Same text",
        }),
    );
    let revs_before =
        call_ok(&host, &mut state, "listSliceRevisions", &json!({}))["result"]["revisions"].clone();
    let noop = call_ok(
        &host,
        &mut state,
        "restoreDocumentContent",
        &json!({
            "localId": "doc-noop", "runtimePeerSeed": "seed-1",
            "content": { "text": "Same text" },
        }),
    )["result"]
        .clone();
    assert_eq!(noop["changed"], false);
    let revs_after =
        call_ok(&host, &mut state, "listSliceRevisions", &json!({}))["result"]["revisions"].clone();
    assert_eq!(revs_before, revs_after);
}
