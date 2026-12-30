//! Companion device-first container mutation tests covering rename/icon/primary
//! doc metadata updates, move/cancel cycle guards, and blocked-create discard.

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};

use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::{
    ROOT_ID, create_folder_id, mark_container_synced, setup_local_root, upsert_root,
};
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{call_cmd, call_ok};

#[test]
fn rename_icon_and_primary_doc_update_metadata_without_relaxing_session_guard() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_root(&host, &mut state);
    let child = call_ok(
        &host,
        &mut state,
        "createChildContainer",
        &json!({
            "parentId": ROOT_ID,
            "name": "Alpha",
            "deferRemoteSync": true,
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    let cid = child["container"]["id"].as_str().unwrap().to_owned();
    mark_container_synced(&host, &cid, "meta-doc-alpha");

    // Root rename is refused.
    let root_rename = call_cmd(
        &host,
        &mut state,
        "renameContainer",
        &json!({ "containerId": ROOT_ID, "name": "Nope", "runtimePeerSeed": RUNTIME_SEED }),
    );
    assert_eq!(root_rename["ok"], false);

    // Rename updates projection + FTS + queues metadata sync (admitted on syncStep).
    let renamed = call_ok(
        &host,
        &mut state,
        "renameContainer",
        &json!({ "containerId": cid, "name": "Beta Folder", "runtimePeerSeed": RUNTIME_SEED }),
    );
    assert_eq!(renamed["container"]["name"], "Beta Folder");
    let _ = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert!(
        state
            .sync
            .as_ref()
            .unwrap()
            .pending_metadata_syncs
            .contains_key(&format!("{cid}\0meta-doc-alpha"))
    );

    // Icon update works and clearing icon works.
    let icon_set = call_ok(
        &host,
        &mut state,
        "setContainerIcon",
        &json!({ "containerId": cid, "icon": "lucide:star", "runtimePeerSeed": RUNTIME_SEED }),
    );
    assert_eq!(icon_set["container"]["icon"], "lucide:star");
    let icon_cleared = call_ok(
        &host,
        &mut state,
        "setContainerIcon",
        &json!({ "containerId": cid, "icon": Value::Null, "runtimePeerSeed": RUNTIME_SEED }),
    );
    assert!(icon_cleared["container"]["icon"].is_null());

    // openDocumentSession MUST still reject container-metadata!
    let bad_session = call_cmd(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "localId": cid,
            "appKind": "container-metadata",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    assert_eq!(bad_session["ok"], false);

    // setContainerPrimaryDocument also auto-enqueues metadata sync.
    state.sync.as_mut().unwrap().pending_metadata_syncs.clear();
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-p1",
            "documentId": "srv-doc-p1",
            "containerId": cid,
            "organizationId": ORG_ID,
            "runtimePeerSeed": RUNTIME_SEED,
            "text": "Primary note"
        }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "setContainerPrimaryDocument",
        &json!({
            "containerId": cid,
            "documentId": "srv-doc-p1",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    let _ = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert!(
        state
            .sync
            .as_ref()
            .unwrap()
            .pending_metadata_syncs
            .contains_key(&format!("{cid}\0meta-doc-alpha"))
    );
}

#[test]
fn move_and_cancel_enforce_cycle_guard() {
    let (host, mut state) = setup_local_root();
    let a_id = create_folder_id(&host, &mut state, ROOT_ID, "A");
    let b_id = create_folder_id(&host, &mut state, &a_id, "B");
    let c_id = create_folder_id(&host, &mut state, ROOT_ID, "C");

    // SECURITY: moving A into itself or its descendant B must fail!
    assert_eq!(
        call_cmd(
            &host,
            &mut state,
            "moveContainer",
            &json!({ "containerId": a_id, "targetParentId": a_id })
        )["ok"],
        false
    );
    assert_eq!(
        call_cmd(
            &host,
            &mut state,
            "moveContainer",
            &json!({ "containerId": a_id, "targetParentId": b_id })
        )["ok"],
        false
    );

    mark_container_synced(&host, &a_id, "meta-a");
    mark_container_synced(&host, &c_id, "meta-c");
    let moved = call_ok(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": a_id, "targetParentId": c_id }),
    );
    assert_eq!(moved["moved"], true);
    assert_eq!(moved["intentEnqueued"], true);
    assert_eq!(moved["previousParentId"], ROOT_ID);
    assert_eq!(moved["container"]["parentId"], c_id);

    let cancelled = call_ok(
        &host,
        &mut state,
        "cancelContainerMove",
        &json!({ "containerId": a_id }),
    );
    assert_eq!(cancelled["cancelled"], true);
    assert_eq!(cancelled["restoredParentId"], ROOT_ID);
    assert_eq!(cancelled["container"]["parentId"], ROOT_ID);
}

#[test]
fn discard_blocked_container_create_enforces_state_and_empty_guards() {
    let (host, mut state) = setup_local_root();
    let a_id = create_folder_id(&host, &mut state, ROOT_ID, "A");
    let b_id = create_folder_id(&host, &mut state, &a_id, "B");
    mark_container_synced(&host, &a_id, "meta-a");

    // SECURITY: discardBlockedContainerCreate refuses synced, pending, or non-empty folders.
    assert_eq!(
        call_cmd(
            &host,
            &mut state,
            "discardBlockedContainerCreate",
            &json!({ "containerId": a_id })
        )["ok"],
        false
    );
    assert_eq!(
        call_cmd(
            &host,
            &mut state,
            "discardBlockedContainerCreate",
            &json!({ "containerId": b_id })
        )["ok"],
        false
    );
    {
        let mut storage = HostStoragePort::new(&host);
        let _ = storage
            .exec(&SqlQuery {
                sql: r#"UPDATE "local_intents" SET sync_status = 'blocked', failure_code = 'forbidden' WHERE subject_id = ?1"#
                    .to_owned(),
                bindings: vec![SqlValue::Text(b_id.clone())],
            })
            .unwrap();
    }
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-in-b",
            "containerId": b_id,
            "runtimePeerSeed": RUNTIME_SEED,
            "text": "Keep me"
        }),
    );
    assert_eq!(
        call_cmd(
            &host,
            &mut state,
            "discardBlockedContainerCreate",
            &json!({ "containerId": b_id })
        )["ok"],
        false
    );
    let _ = call_ok(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "localId": "doc-in-b", "force": true }),
    );
    let discarded = call_ok(
        &host,
        &mut state,
        "discardBlockedContainerCreate",
        &json!({ "containerId": b_id }),
    );
    assert_eq!(discarded["discarded"], true);
    assert!(
        call_ok(&host, &mut state, "getContainer", &json!({ "id": b_id }))["container"].is_null()
    );
}
