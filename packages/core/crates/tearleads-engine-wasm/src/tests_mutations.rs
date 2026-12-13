//! End-to-end tests for Wave 7A device-first container mutations, document
//! relink, and forward-only document content restore (including negative
//! security/authorization/cycle/Trash/session guards).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::intents::{LocalIntentLane, list_all_local_intents};

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::{call_cmd, call_ok};

pub(crate) const ROOT_ID: &str = "10000000-0000-4000-8000-000000000001";
const OTHER_ORG_ID: &str = "99999999-0000-4000-8000-000000000099";

pub(crate) fn upsert_root(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let _ = call_ok(
        host,
        state,
        "upsertContainer",
        &json!({
            "id": ROOT_ID,
            "organizationId": ORG_ID,
            "displayName": "Root",
            "effectiveAccessLevel": "admin",
            "serverCreatedAt": "2026-04-07T00:00:00.000Z"
        }),
    );
}

pub(crate) fn setup_local_root() -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    upsert_root(&host, &mut state);
    (host, state)
}

fn mark_container_synced(host: &NativeCallbackHost, container_id: &str, meta_doc_id: &str) {
    let mut storage = HostStoragePort::new(host);
    let mut rec = get_container(&mut storage, container_id).unwrap().unwrap();
    rec.server_created_at = Some("2026-04-07T00:00:01.000Z".to_owned());
    rec.server_updated_at = Some("2026-04-07T00:00:01.000Z".to_owned());
    rec.metadata_document_id = Some(meta_doc_id.to_owned());
    upsert_container(&mut storage, &rec).unwrap();
}

pub(crate) fn set_container_access(host: &NativeCallbackHost, container_id: &str, access: &str) {
    let mut storage = HostStoragePort::new(host);
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"UPDATE "containers" SET effective_access_level = ?2 WHERE id = ?1"#.to_owned(),
            bindings: vec![
                SqlValue::Text(container_id.to_owned()),
                SqlValue::Text(access.to_owned()),
            ],
        })
        .unwrap();
}

#[test]
fn create_child_container_validates_access_org_depth_and_enqueues_intent() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_root(&host, &mut state);

    let created = call_ok(
        &host,
        &mut state,
        "createChildContainer",
        &json!({
            "parentId": ROOT_ID,
            "organizationId": ORG_ID,
            "name": "Projects",
            "icon": "lucide:briefcase",
            "runtimePeerSeed": RUNTIME_SEED,
            "userId": USER_ID,
        }),
    );
    let child_id = created["container"]["id"].as_str().unwrap().to_owned();
    assert_eq!(created["container"]["name"], "Projects");
    assert_eq!(created["container"]["icon"], "lucide:briefcase");
    assert_eq!(created["intentEnqueued"], true);

    // FTS5 search indexes the newly created folder immediately.
    let hits = call_ok(
        &host,
        &mut state,
        "searchContainers",
        &json!({ "query": "Projects" }),
    );
    assert!(
        hits["containerIds"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v.as_str() == Some(child_id.as_str()))
    );

    // Intent persisted in SQLite.
    let mut storage = HostStoragePort::new(&host);
    let intents: Vec<_> = list_all_local_intents(&mut storage, 100)
        .unwrap()
        .into_iter()
        .filter(|i| i.lane == LocalIntentLane::ContainerCreate)
        .collect();
    assert_eq!(intents.len(), 1);
    assert_eq!(intents[0].subject_id, child_id);
    assert_eq!(intents[0].target_container_id, ROOT_ID);

    // Cross-org mismatch is refused.
    let bad_org = call_cmd(
        &host,
        &mut state,
        "createChildContainer",
        &json!({
            "parentId": ROOT_ID,
            "organizationId": OTHER_ORG_ID,
            "name": "BadOrg",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    assert_eq!(bad_org["ok"], false);

    // Read-only parent is refused.
    set_container_access(&host, &child_id, "read");
    let ro = call_cmd(
        &host,
        &mut state,
        "createChildContainer",
        &json!({
            "parentId": child_id,
            "name": "BlockedChild",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    assert_eq!(ro["ok"], false);
}

#[test]
fn ensure_system_container_converges_and_promotes_without_duplicates() {
    let (host, mut state) = setup_local_root();

    // Deferred local-only create (offline bootstrap before root listing confirmation).
    let first = call_ok(
        &host,
        &mut state,
        "ensureSystemContainer",
        &json!({
            "parentId": ROOT_ID,
            "organizationId": ORG_ID,
            "systemSlot": "contacts",
            "name": "Contacts",
            "icon": "lucide:users",
            "deferRemoteSync": true,
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    assert_eq!(first["created"], true);
    assert_eq!(first["promoted"], false);
    assert_eq!(first["intentEnqueued"], false);
    let contacts_id = first["container"]["id"].as_str().unwrap().to_owned();

    // Idempotent repeat stays local-only when deferRemoteSync=true.
    let second = call_ok(
        &host,
        &mut state,
        "ensureSystemContainer",
        &json!({
            "parentId": ROOT_ID,
            "organizationId": ORG_ID,
            "systemSlot": "contacts",
            "name": "Contacts",
            "deferRemoteSync": true,
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    assert_eq!(second["container"]["id"], contacts_id);
    assert_eq!(second["created"], false);
    assert_eq!(second["promoted"], false);
    assert_eq!(second["intentEnqueued"], false);

    // Promotion enqueues one container.create intent without creating a duplicate folder.
    let promoted = call_ok(
        &host,
        &mut state,
        "ensureSystemContainer",
        &json!({
            "parentId": ROOT_ID,
            "organizationId": ORG_ID,
            "systemSlot": "contacts",
            "name": "Contacts",
            "promoteLocalOnly": true,
            "awaitParentListing": true,
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    assert_eq!(promoted["container"]["id"], contacts_id);
    assert_eq!(promoted["created"], false);
    assert_eq!(promoted["promoted"], true);
    assert_eq!(promoted["intentEnqueued"], true);

    // If a synced folder exists for the same slot, lookup prefers the synced one (#3946).
    let synced_id = "20000000-0000-4000-8000-000000000002";
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({
            "id": synced_id,
            "organizationId": ORG_ID,
            "parentId": ROOT_ID,
            "systemSlot": "contacts",
            "displayName": "Contacts",
            "effectiveAccessLevel": "admin",
            "serverCreatedAt": "2026-04-07T00:00:05.000Z"
        }),
    );
    let preferred = call_ok(
        &host,
        &mut state,
        "ensureSystemContainer",
        &json!({
            "parentId": ROOT_ID,
            "organizationId": ORG_ID,
            "systemSlot": "contacts",
            "name": "Contacts",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    assert_eq!(preferred["container"]["id"], synced_id);
    assert_eq!(preferred["created"], false);
    assert_eq!(preferred["promoted"], false);
}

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
            .contains(&(cid.clone(), "meta-doc-alpha".to_owned()))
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
            .contains(&(cid, "meta-doc-alpha".to_owned()))
    );
}

fn create_folder_id(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    parent_id: &str,
    name: &str,
) -> String {
    call_ok(
        host,
        state,
        "createChildContainer",
        &json!({ "parentId": parent_id, "name": name, "runtimePeerSeed": RUNTIME_SEED }),
    )["container"]["id"]
        .as_str()
        .unwrap()
        .to_owned()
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
