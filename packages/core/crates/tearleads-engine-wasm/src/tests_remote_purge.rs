//! End-to-end tests for remote tape-driven `emptyTrash` and `purgeContainer`:
//! verifies shared-document unlink, exclusive-document purge, leaf-first
//! `DELETE /containers/{id}`, local DB + tombstone cleanup, queued lane drop,
//! and `primary_doc_cache` invalidation.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::{get_container, get_container_tombstone};
use tearleads_client::repos::documents::{
    get_document_projection, replace_document_container_links,
};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;
use tearleads_engine::sync::projections_wire::{
    DecodedDocumentProjectionItem, HeldProjectionCitations,
    decode_document_writer_projections_batch,
};

use crate::host_bridge::HostStoragePort;
use crate::session_state::{PrimaryDocCacheLookup, WasmEngineState};
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_cmd, call_ok, deliver_http_json, find_http_effect,
};
use crate::tests_mutations::ROOT_ID;
use crate::tests_remote_purge_fixtures::build_multi_ctr_doc_projection;

fn decode_send_http_body(status: &Value) -> Value {
    let Some(b64) = status["effects"].as_array().and_then(|arr| {
        arr.iter()
            .find(|e| e["type"] == "sendHttp")
            .and_then(|e| e["bodyBase64"].as_str())
    }) else {
        return Value::Null;
    };
    let bytes = decode_canonical_base64(b64).unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

struct PurgeMock<'a> {
    doc_shared: &'a str,
    doc_only: &'a str,
    shared_proj: &'a Value,
    only_proj: &'a Value,
    child_ctr_batch: &'a Value,
    fail_delete_contains: Option<&'a str>,
    gone_delete_contains: Option<&'a str>,
}

fn drive_purge_tape(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    mut cur: Value,
    mock: &PurgeMock<'_>,
) -> (Value, Vec<String>) {
    let mut mutating_order = Vec::new();
    for _ in 0..16 {
        if !cur["lastWorkflowResult"].is_null() {
            break;
        }
        let Some((req_id, method, url, _)) = find_http_effect(&cur) else {
            break;
        };
        if method == "POST" && url.contains("/documents/writer-projections/query") {
            let body = decode_send_http_body(&cur);
            let proj = if body.to_string().contains(mock.doc_shared) {
                mock.shared_proj
            } else {
                mock.only_proj
            };
            cur = deliver_http_json(host, state, req_id, 200, proj);
        } else if method == "POST" && url.contains("/containers/writer-projections/query") {
            cur = deliver_http_json(host, state, req_id, 200, mock.child_ctr_batch);
        } else if method == "GET" && url.contains("/attachments") {
            cur = deliver_http_json(host, state, req_id, 200, &json!([]));
        } else if method == "POST" && url.contains("/unlink") {
            mutating_order.push(format!("UNLINK:{url}"));
            cur = deliver_http_json(host, state, req_id, 200, &json!({ "ok": true }));
        } else if method == "POST" && url.contains("/purge") {
            mutating_order.push(format!("PURGE:{url}"));
            let req_body = decode_send_http_body(&cur);
            let batch = decode_document_writer_projections_batch(
                mock.only_proj,
                &[mock.doc_only.to_owned()],
                &HeldProjectionCitations::default(),
            )
            .unwrap();
            let DecodedDocumentProjectionItem::Projection {
                projection: dec, ..
            } = &batch.results[0]
            else {
                panic!("missing decoded projection");
            };
            cur = deliver_http_json(
                host,
                state,
                req_id,
                200,
                &json!({
                    "documentId": mock.doc_only, "purgedAt": "2026-04-07T00:05:00.000Z",
                    "purgeEvent": { "event": req_body["event"], "body": req_body["body"] },
                    "documentManifest": dec["documentManifest"],
                }),
            );
        } else if method == "DELETE" && url.contains("/containers/") {
            mutating_order.push(format!("DELETE:{url}"));
            let (st, resp) = if mock.fail_delete_contains.is_some_and(|s| url.contains(s)) {
                (500, json!({ "error": "crash" }))
            } else if mock.gone_delete_contains.is_some_and(|s| url.contains(s)) {
                (
                    404,
                    json!({ "code": "container_not_found", "error": "already deleted" }),
                )
            } else {
                (200, json!({ "deletedAt": "2026-04-07T00:05:01.000Z" }))
            };
            cur = deliver_http_json(host, state, req_id, st, &resp);
        } else {
            panic!("unexpected HTTP step: {method} {url}\nops={mutating_order:?}\ncur={cur}");
        }
    }
    (cur, mutating_order)
}

fn setup_trash_tree(host: &NativeCallbackHost, state: &mut WasmEngineState, ids: [&str; 6]) {
    let [trash_id, keep_f, parent_f, child_f, doc_shared, doc_only] = ids;
    let trash_slot = derive_organization_trash_system_slot(ORG_ID);
    upsert_synced_ctr(host, state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(
        host,
        state,
        trash_id,
        Some(ROOT_ID),
        "Trash",
        Some(&trash_slot),
    );
    upsert_synced_ctr(host, state, keep_f, Some(ROOT_ID), "Keep", None);
    upsert_synced_ctr(host, state, parent_f, Some(trash_id), "Parent", None);
    upsert_synced_ctr(host, state, child_f, Some(parent_f), "Child", None);
    let saved_sync = state.sync.take();
    for (lid, did) in [("l-only", doc_only), ("l-shared", doc_shared)] {
        let _ = call_ok(
            host,
            state,
            "saveDocument",
            &json!({ "localId": lid, "documentId": did, "containerId": child_f, "organizationId": ORG_ID, "runtimePeerSeed": RUNTIME_SEED, "text": lid }),
        );
    }
    state.sync = saved_sync;
    let mut storage = HostStoragePort::new(host);
    for (did, links) in [
        (doc_shared, vec![child_f, keep_f]),
        (doc_only, vec![child_f]),
    ] {
        replace_document_container_links(&mut storage, did, &links, "2026-04-07T00:00:00.000Z")
            .unwrap();
    }
    state.primary_doc_cache.insert(
        child_f.to_owned(),
        "stale".to_owned(),
        Some(doc_only.to_owned()),
    );
}

#[test]
fn remote_empty_trash_and_purge_unlink_purge_delete_leaf_first_and_clear_cache_lanes() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let trash_id = "20000000-0000-4000-8000-000000000050";
    let parent_f = "20000000-0000-4000-8000-000000000051";
    let child_f = "20000000-0000-4000-8000-000000000052";
    let keep_f = "20000000-0000-4000-8000-000000000053";
    let doc_shared = "30000000-0000-4000-8000-000000000051";
    let doc_only = "30000000-0000-4000-8000-000000000052";
    setup_trash_tree(
        &host,
        &mut state,
        [trash_id, keep_f, parent_f, child_f, doc_shared, doc_only],
    );

    // Remote deleteContainer on a non-empty synced folder must refuse locally before HTTP.
    let non_empty_del = call_cmd(
        &host,
        &mut state,
        "deleteContainer",
        &json!({ "containerId": parent_f }),
    );
    assert_eq!(non_empty_del["ok"], false);
    assert_eq!(non_empty_del["code"], "invalid_input");

    let shared_proj =
        build_multi_ctr_doc_projection(&host, ORG_ID, &[child_f, keep_f], doc_shared, &actor);
    let only_proj = build_doc_projection_fixture(&host, ORG_ID, child_f, doc_only, &actor);
    let child_ctr_batch = wrap_container_projection_batch(&only_proj.projection, child_f);
    // Run 1: fails partway with 500 on DELETE parent_f after UNLINK/PURGE/DELETE child_f succeeded.
    let start1 = call_ok(
        &host,
        &mut state,
        "emptyTrash",
        &json!({ "trashContainerId": trash_id }),
    )["syncStatus"]
        .clone();
    let (fail_end, run1_ops) = drive_purge_tape(
        &host,
        &mut state,
        start1,
        &PurgeMock {
            doc_shared,
            doc_only,
            shared_proj: &shared_proj,
            only_proj: &only_proj.projection,
            child_ctr_batch: &child_ctr_batch,
            fail_delete_contains: Some(parent_f),
            gone_delete_contains: None,
        },
    );
    assert_eq!(fail_end["lastWorkflowResult"]["ok"], false);
    let pos1 = |p: &str, id: &str| {
        run1_ops
            .iter()
            .position(|s| s.starts_with(p) && s.contains(id))
    };
    assert!(pos1("DELETE:", child_f).unwrap() < pos1("DELETE:", parent_f).unwrap());
    assert!(pos1("UNLINK:", doc_shared).is_some() && pos1("PURGE:", doc_only).is_some());

    // Run 2 (retry): server reflects Run 1's committed mutations (shared doc already unlinked,
    // doc_only returns 404 document_purged, child_f returns 404 container_not_found, parent_f 200).
    let shared_after = build_doc_projection_fixture(&host, ORG_ID, keep_f, doc_shared, &actor);
    let gone_only = json!({
        "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
        "results": [{
            "documentId": doc_only,
            "failure": { "status": 404, "code": "document_purged", "error": "already purged" },
        }],
    });
    let retry_mock = PurgeMock {
        doc_shared,
        doc_only,
        shared_proj: &shared_after.projection,
        only_proj: &gone_only,
        child_ctr_batch: &child_ctr_batch,
        fail_delete_contains: None,
        gone_delete_contains: Some(child_f),
    };
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestCrawl",
        &json!({ "containerId": child_f }),
    );
    assert_retry_empty_trash_converges(
        &host,
        &mut state,
        &retry_mock,
        [trash_id, keep_f, parent_f, child_f],
    );
    assert_remote_purge_deletes_target(&host, &mut state, &retry_mock);
}

fn assert_retry_empty_trash_converges(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    retry_mock: &PurgeMock<'_>,
    [trash_id, keep_f, parent_f, child_f]: [&str; 4],
) {
    let start2 = call_ok(
        host,
        state,
        "emptyTrash",
        &json!({ "trashContainerId": trash_id }),
    )["syncStatus"]
        .clone();
    let (cur, retry_ops) = drive_purge_tape(host, state, start2, retry_mock);
    let wf = &cur["lastWorkflowResult"];
    assert_eq!(wf["ok"], true, "retry workflow failed: {wf}");
    assert_eq!(wf["data"]["purgedDocumentCount"], 1);
    assert_eq!(wf["data"]["unlinkedDocumentCount"], 1);
    assert_eq!(
        wf["data"]["deletedContainerIds"],
        json!([child_f, parent_f])
    );
    assert!(!retry_ops.iter().any(|s| s.starts_with("UNLINK:")));
    assert!(matches!(
        state.primary_doc_cache.get(child_f, "stale"),
        PrimaryDocCacheLookup::Miss
    ));
    let mut storage = HostStoragePort::new(host);
    assert!(get_container(&mut storage, trash_id).unwrap().is_some());
    let shared_ctr = get_document_projection(&mut storage, "l-shared")
        .unwrap()
        .unwrap()
        .container_id;
    assert_eq!(shared_ctr.as_deref(), Some(keep_f));
    for id in [child_f, parent_f] {
        assert!(get_container(&mut storage, id).unwrap().is_none());
        assert!(get_container_tombstone(&mut storage, id).unwrap().is_some());
    }
    assert!(find_http_effect(&call_ok(host, state, "syncStep", &json!({}))).is_none());
}

fn assert_remote_purge_deletes_target(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    mock: &PurgeMock<'_>,
) {
    let purge_f = "20000000-0000-4000-8000-000000000054";
    upsert_synced_ctr(host, state, purge_f, Some(ROOT_ID), "PurgeMe", None);
    let p_start = call_ok(
        host,
        state,
        "purgeContainer",
        &json!({ "containerId": purge_f }),
    )["syncStatus"]
        .clone();
    let (p_end, p_ops) = drive_purge_tape(host, state, p_start, mock);
    assert_eq!(p_end["lastWorkflowResult"]["ok"], true);
    assert!(
        p_ops
            .iter()
            .any(|s| s.starts_with("DELETE:") && s.contains(purge_f))
    );
    assert!(
        get_container(&mut HostStoragePort::new(host), purge_f)
            .unwrap()
            .is_none()
    );
}
