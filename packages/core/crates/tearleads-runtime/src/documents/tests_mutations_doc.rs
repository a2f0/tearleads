//! End-to-end tests for Trash emptying (`emptyTrash`), durable document
//! relinking (`relinkDocument`), and forward-only document content restore
//! (`restoreDocumentContent`), including negative Trash/session/permission guards.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::document_runtime::list_intent_link_targets;
use tearleads_client::repos::documents::{
    get_document, list_document_container_links, replace_document_container_links,
};
use tearleads_client::repos::intents::{LocalIntentLane, list_all_local_intents};
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;

use tearleads_proto::engine::v1 as pb;

use crate::WasmEngineState;
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::{ROOT_ID, set_container_access, setup_local_root};
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID};
use crate::sync::tests_live_sync_fixtures::{call_cmd, call_ok};
use crate::test_host::{
    NativeCallbackHost, assert_proto_err_tag, call_proto_ok, get_container_proto,
    restore_document_content_proto,
};

fn create_deferred_child(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    parent_id: &str,
    name: &str,
) -> String {
    call_ok(
        host,
        state,
        "createChildContainer",
        &json!({
            "parentId": parent_id,
            "name": name,
            "deferRemoteSync": true,
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    )["container"]["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn empty_trash_refuses_non_trash_and_purges_org_trash_tree() {
    let (host, mut state) = setup_local_root();
    let normal_id = create_deferred_child(&host, &mut state, ROOT_ID, "Regular");

    // SECURITY: emptyTrash MUST refuse a regular non-Trash folder!
    let refused = call_cmd(
        &host,
        &mut state,
        "emptyTrash",
        &json!({ "trashContainerId": normal_id }),
    );
    assert_eq!(refused["ok"], false);

    // Create canonical org-scoped Trash folder + nested subfolder + doc inside it.
    let trash_slot = derive_organization_trash_system_slot(ORG_ID);
    let trash_id = call_ok(
        &host,
        &mut state,
        "ensureSystemContainer",
        &json!({
            "parentId": ROOT_ID,
            "organizationId": ORG_ID,
            "systemSlot": trash_slot,
            "name": "Trash",
            "deferRemoteSync": true,
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    )["container"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let trashed_child = create_deferred_child(&host, &mut state, &trash_id, "OldStuff");
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-trash-1", "containerId": trashed_child, "runtimePeerSeed": RUNTIME_SEED, "text": "Bye" }),
    );

    let emptied = call_ok(
        &host,
        &mut state,
        "emptyTrash",
        &json!({ "trashContainerId": trash_id }),
    );
    assert_eq!(emptied["mode"], "local");
    assert_eq!(emptied["purgedDocumentCount"], 1);
    assert_eq!(emptied["deletedContainerIds"], json!([trashed_child]));
    // Trash container itself is preserved!
    assert_eq!(
        get_container_proto(&host, &mut state, &trash_id)
            .unwrap()
            .id,
        trash_id
    );
}

fn seed_two_revision_doc(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    container_id: &str,
) {
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": "doc-rr",
            "documentId": "srv-doc-rr",
            "containerId": container_id,
            "organizationId": ORG_ID,
            "documentKind": "todo_list",
            "text": "V1 notes",
            "rows": [{ "id": "row-orig-1", "fields": { "title": "Buy milk", "status": "open" } }],
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    let _ = call_ok(
        host,
        state,
        "openDocumentSession",
        &json!({
            "localId": "doc-rr",
            "runtimePeerSeed": "wasm-live-sync-test-seed-v2",
        }),
    );
    let _ = call_ok(
        host,
        state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "doc-rr",
            "edit": {
                "kind": "batch",
                "edits": [
                    { "kind": "setText", "text": "V2 notes" },
                    { "kind": "deleteRow", "rowId": "row-orig-1" }
                ]
            }
        }),
    );
    let _ = call_ok(
        host,
        state,
        "closeDocumentSession",
        &json!({ "localId": "doc-rr" }),
    );
}

#[test]
fn relink_document_updates_links_and_enforces_guards() {
    let (host, mut state) = setup_local_root();
    let f1 = create_deferred_child(&host, &mut state, ROOT_ID, "F1");
    let f2 = create_deferred_child(&host, &mut state, ROOT_ID, "F2");
    seed_two_revision_doc(&host, &mut state, &f1);

    let relinked = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({
            "localId": "doc-rr",
            "sourceContainerId": f1,
            "targetContainerId": f2,
        }),
    );
    assert_eq!(relinked["changed"], true);
    assert_eq!(relinked["intentEnqueued"], true);
    assert_eq!(relinked["linkedContainerIds"], json!([f2]));

    assert_eq!(
        call_cmd(
            &host,
            &mut state,
            "relinkDocument",
            &json!({ "localId": "doc-rr", "removeContainerIds": [f2] })
        )["ok"],
        false
    );

    set_container_access(&host, &f1, "read");
    assert_eq!(
        call_cmd(
            &host,
            &mut state,
            "relinkDocument",
            &json!({ "localId": "doc-rr", "addContainerIds": [f1] })
        )["ok"],
        false
    );
}

#[test]
fn restore_document_content_preserves_history_and_blocks_dirty_session() {
    let (host, mut state) = setup_local_root();
    let f1 = create_deferred_child(&host, &mut state, ROOT_ID, "F1");
    seed_two_revision_doc(&host, &mut state, &f1);

    let mut restore_req = pb::RestoreDocumentContentRequest::default();
    restore_req.local_id = "doc-rr".to_owned();
    restore_req.runtime_peer_seed = RUNTIME_SEED.to_owned();
    restore_req.user_id = Some(USER_ID.to_owned());
    restore_req.source = Some(pb::restore_document_content_request::Source::StopIndex(0));
    let restored = restore_document_content_proto(&host, &mut state, &restore_req).unwrap();
    assert!(restored.changed);
    assert!(restored.queued_update_id.is_some());

    let read = call_ok(
        &host,
        &mut state,
        "readDocument",
        &json!({ "localId": "doc-rr" }),
    );
    assert_eq!(read["text"], "V1 notes");
    let rows = read["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["fields"]["title"], "Buy milk");
    assert_ne!(
        rows[0]["id"].as_str().unwrap(),
        "row-orig-1",
        "re-added restored rows must receive a fresh UUID"
    );

    let history_listing: tearleads_proto::engine::v1::ListDocumentHistoryResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/ListDocumentHistory",
        &tearleads_proto::engine::v1::ListDocumentHistoryRequest {
            local_id: "doc-rr".to_owned(),
            include_payloads: false,
            limit: None,
        },
    );
    assert_eq!(history_listing.updates.len(), 3);

    let _ = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({ "localId": "doc-rr", "runtimePeerSeed": RUNTIME_SEED }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "doc-rr",
            "commitMode": "stageOnly",
            "edit": { "kind": "setText", "text": "Unflushed draft" }
        }),
    );
    let mut blocked_payload = pb::RestoreDocumentPayload::default();
    blocked_payload.text = "Override".to_owned();
    let mut blocked_req = pb::RestoreDocumentContentRequest::default();
    blocked_req.local_id = "doc-rr".to_owned();
    blocked_req.runtime_peer_seed = RUNTIME_SEED.to_owned();
    blocked_req.source = Some(pb::restore_document_content_request::Source::Content(
        blocked_payload,
    ));
    let blocked = restore_document_content_proto(&host, &mut state, &blocked_req).unwrap_err();
    assert_proto_err_tag(
        &blocked,
        tearleads_proto::v1::ErrorCode::InvalidArgument,
        "unsaved_session_edits",
    );

    let mut storage = HostStoragePort::new(&host);
    assert!(
        get_document(&mut storage, "documents", "doc-rr")
            .unwrap()
            .is_some()
    );
}

#[test]
fn restore_rejects_invalid_source_and_local_relink_rejects_multi_container() {
    let (host, mut state) = setup_local_root();
    let f1 = create_deferred_child(&host, &mut state, ROOT_ID, "L1");
    let f2 = create_deferred_child(&host, &mut state, ROOT_ID, "L2");
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "local-only-doc", "containerId": f1, "runtimePeerSeed": RUNTIME_SEED, "text": "Keep body" }),
    );
    let mut no_source_req = pb::RestoreDocumentContentRequest::default();
    no_source_req.local_id = "local-only-doc".to_owned();
    no_source_req.runtime_peer_seed = RUNTIME_SEED.to_owned();
    let bad_restore =
        restore_document_content_proto(&host, &mut state, &no_source_req).unwrap_err();
    assert_eq!(
        bad_restore.code,
        tearleads_proto::v1::ErrorCode::InvalidArgument as i32
    );
    assert!(
        bad_restore
            .message
            .contains("exactly one of 'stopIndex' or 'content'"),
        "unexpected message: {}",
        bad_restore.message
    );
    let mut empty_row_payload = pb::RestoreDocumentPayload::default();
    empty_row_payload.text = "ok".to_owned();
    empty_row_payload.rows = vec![pb::RestoreDocumentRowInput {
        id: String::new(),
        fields: std::collections::HashMap::new(),
    }];
    let mut empty_row_id_req = pb::RestoreDocumentContentRequest::default();
    empty_row_id_req.local_id = "local-only-doc".to_owned();
    empty_row_id_req.runtime_peer_seed = RUNTIME_SEED.to_owned();
    empty_row_id_req.source = Some(pb::restore_document_content_request::Source::Content(
        empty_row_payload,
    ));
    let bad_row_id =
        restore_document_content_proto(&host, &mut state, &empty_row_id_req).unwrap_err();
    assert_eq!(
        bad_row_id.code,
        tearleads_proto::v1::ErrorCode::InvalidArgument as i32
    );
    assert!(
        bad_row_id.message.contains("field 'id'"),
        "unexpected message: {}",
        bad_row_id.message
    );
    assert_eq!(
        call_cmd(
            &host,
            &mut state,
            "relinkDocument",
            &json!({ "localId": "local-only-doc", "addContainerIds": [f2] })
        )["ok"],
        false
    );
    let moved = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": "local-only-doc", "sourceContainerId": f1, "targetContainerId": f2 }),
    );
    assert_eq!(moved["changed"], true);
    assert_eq!(moved["intentEnqueued"], false);
    assert_eq!(moved["primaryContainerId"], f2);
    let mut storage = HostStoragePort::new(&host);
    assert_eq!(
        list_document_container_links(&mut storage, "local-only-doc")
            .unwrap()
            .len(),
        0
    );
}

#[test]
fn teardown_container_repoints_and_cleans_document_placement_intents() {
    let (host, mut state) = setup_local_root();
    let f_keep = create_deferred_child(&host, &mut state, ROOT_ID, "Keep");
    let c1 = create_deferred_child(&host, &mut state, ROOT_ID, "C1");
    let c2 = create_deferred_child(&host, &mut state, ROOT_ID, "C2");
    let doc_id = "30000000-0000-4000-8000-000000000099";
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-td", "documentId": doc_id, "containerId": f_keep, "runtimePeerSeed": RUNTIME_SEED, "text": "TD" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": "doc-td", "addContainerIds": [c1, c2], "targetContainerId": c1 }),
    );
    {
        let mut storage = HostStoragePort::new(&host);
        replace_document_container_links(
            &mut storage,
            doc_id,
            &[&f_keep],
            "2026-04-07T00:00:00.000Z",
        )
        .unwrap();
        let _ = storage
            .exec(&SqlQuery {
                sql: r#"UPDATE "document_projection" SET container_id = ?2 WHERE local_id = ?1"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text("doc-td".to_owned()),
                    SqlValue::Text(f_keep.clone()),
                ],
            })
            .unwrap();
    }
    let _ = call_ok(
        &host,
        &mut state,
        "deleteContainer",
        &json!({ "containerId": c1 }),
    );
    {
        let mut storage = HostStoragePort::new(&host);
        let intents: Vec<_> = list_all_local_intents(&mut storage, 50)
            .unwrap()
            .into_iter()
            .filter(|i| i.lane == LocalIntentLane::DocumentPlacement && i.subject_id == doc_id)
            .collect();
        assert_eq!(intents.len(), 1);
        assert_eq!(intents[0].target_container_id, c2);
        let targets =
            list_intent_link_targets(&mut storage, std::slice::from_ref(&intents[0].id)).unwrap();
        let cids: Vec<_> = targets
            .get(&intents[0].id)
            .unwrap()
            .iter()
            .map(|t| t.container_id.as_str())
            .collect();
        assert_eq!(cids, vec![c2.as_str()]);
    }
    let _ = call_ok(
        &host,
        &mut state,
        "deleteContainer",
        &json!({ "containerId": c2 }),
    );
    let mut storage = HostStoragePort::new(&host);
    let left: Vec<_> = list_all_local_intents(&mut storage, 50)
        .unwrap()
        .into_iter()
        .filter(|i| i.lane == LocalIntentLane::DocumentPlacement && i.subject_id == doc_id)
        .collect();
    assert!(
        left.is_empty(),
        "empty placement intent must be deleted: {left:?}"
    );
}
