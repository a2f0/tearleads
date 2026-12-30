//! End-to-end tests for device-first container mutations, document
//! relink, and forward-only document content restore (including negative
//! security/authorization/cycle/Trash/session guards).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::intents::{LocalIntentLane, list_all_local_intents};

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{call_cmd, call_ok};
use crate::test_host::{NativeCallbackHost, explorer_folder_hits};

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

pub(crate) fn mark_container_synced(
    host: &NativeCallbackHost,
    container_id: &str,
    meta_doc_id: &str,
) {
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
    let hits = explorer_folder_hits(&host, &mut state, "Projects");
    assert!(
        hits.as_array()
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

fn ensure_contacts_req(
    parent_id: &str,
    organization_id: &str,
    defer_remote_sync: bool,
) -> tearleads_proto::engine::v1::EnsureSystemContainerRequest {
    crate::test_host::ensure_system_container_req(
        parent_id,
        organization_id,
        "contacts",
        "Contacts",
        RUNTIME_SEED,
        defer_remote_sync,
    )
}

#[test]
fn ensure_system_container_converges_and_promotes_without_duplicates() {
    let (host, mut state) = setup_local_root();

    // Deferred local-only create (offline bootstrap before root listing confirmation).
    let mut first_req = ensure_contacts_req(ROOT_ID, ORG_ID, true);
    first_req.icon = Some("lucide:users".to_owned());
    let first =
        crate::test_host::ensure_system_container_proto(&host, &mut state, &first_req).unwrap();
    assert!(first.created);
    assert!(!first.promoted);
    assert!(!first.intent_enqueued);
    let contacts_id = first.container.unwrap().id;

    // Idempotent repeat stays local-only when deferRemoteSync=true.
    let second_req = ensure_contacts_req(ROOT_ID, ORG_ID, true);
    let second =
        crate::test_host::ensure_system_container_proto(&host, &mut state, &second_req).unwrap();
    assert_eq!(second.container.unwrap().id, contacts_id);
    assert!(!second.created);
    assert!(!second.promoted);
    assert!(!second.intent_enqueued);

    // Promotion enqueues one container.create intent without creating a duplicate folder.
    let mut promote_req = ensure_contacts_req(ROOT_ID, ORG_ID, false);
    promote_req.promote_local_only = true;
    promote_req.await_parent_listing = true;
    let promoted =
        crate::test_host::ensure_system_container_proto(&host, &mut state, &promote_req).unwrap();
    assert_eq!(promoted.container.unwrap().id, contacts_id);
    assert!(!promoted.created);
    assert!(promoted.promoted);
    assert!(promoted.intent_enqueued);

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
    let prefer_req = ensure_contacts_req(ROOT_ID, ORG_ID, false);
    let preferred =
        crate::test_host::ensure_system_container_proto(&host, &mut state, &prefer_req).unwrap();
    assert_eq!(preferred.container.unwrap().id, synced_id);
    assert!(!preferred.created);
    assert!(!preferred.promoted);
}

#[test]
fn ensure_system_container_allows_empty_org_on_pre_registration_local_root() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let root_id =
        crate::test_host::bootstrap_local_root_proto(&host, &mut state, None, Some(RUNTIME_SEED));

    let req = ensure_contacts_req(&root_id, "", true);
    let created = crate::test_host::ensure_system_container_proto(&host, &mut state, &req).unwrap();
    assert!(created.created);
    let created_ctr = created.container.unwrap();
    assert_eq!(created_ctr.organization_id, "");

    // Repeating with empty organizationId converges idempotently.
    let repeated =
        crate::test_host::ensure_system_container_proto(&host, &mut state, &req).unwrap();
    assert!(!repeated.created);
    assert_eq!(repeated.container.unwrap().id, created_ctr.id);
}

pub(crate) fn create_folder_id(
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
