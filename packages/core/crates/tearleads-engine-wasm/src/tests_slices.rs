#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_viewmodels::slice::SliceId;

use crate::commands::dispatch_engine_command_with_state;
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

fn rev_of(revs: &Value, key: &str) -> u64 {
    revs["result"]["revisions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["slice"] == key)
        .unwrap()["revision"]
        .as_u64()
        .unwrap()
}

#[test]
fn slice_revisions_isolate_unrelated_mutations_and_reads_never_bump() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let initial = call_ok(&host, &mut state, "listSliceRevisions", &json!({}));
    assert_eq!(
        initial["result"]["revisions"].as_array().unwrap().len(),
        SliceId::ALL.len()
    );
    assert_eq!(rev_of(&initial, "explorer"), 0);

    // migrateSchema bumps all 10 slices once.
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let after_migrate = call_ok(&host, &mut state, "listSliceRevisions", &json!({}));
    for slice in SliceId::ALL {
        assert_eq!(rev_of(&after_migrate, slice.key()), 1);
    }

    // Saving a plain note bumps explorer/session/history/favorites/sync-queues/system-monitor
    // but MUST NOT bump contacts, calendar, runtime, or org-manager.
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "note-1", "containerId": "ctr-1", "runtimePeerSeed": "s1", "text": "hello" }),
    );
    let after_note = call_ok(&host, &mut state, "listSliceRevisions", &json!({}));
    assert_eq!(rev_of(&after_note, "explorer"), 2);
    assert_eq!(rev_of(&after_note, "document-session"), 2);
    assert_eq!(rev_of(&after_note, "contacts"), 1);
    assert_eq!(rev_of(&after_note, "calendar"), 1);
    assert_eq!(rev_of(&after_note, "org-manager"), 1);

    // Pausing an org bumps runtime/org-manager/sync-queues/system-monitor only.
    let _ = call_ok(
        &host,
        &mut state,
        "setOrgSyncPause",
        &json!({ "organizationId": "org-1", "paused": true }),
    );
    let after_pause = call_ok(&host, &mut state, "listSliceRevisions", &json!({}));
    assert_eq!(rev_of(&after_pause, "org-manager"), 2);
    assert_eq!(rev_of(&after_pause, "runtime"), 2);
    assert_eq!(rev_of(&after_pause, "explorer"), 2);
    assert_eq!(rev_of(&after_pause, "contacts"), 1);

    // Read-only commands and snapshot fetches NEVER bump any revision.
    let _ = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "runtime" }),
    );
    let after_read = call_ok(&host, &mut state, "listSliceRevisions", &json!({}));
    assert_eq!(after_read, after_pause);

    // clearSession keeps slice revisions strictly monotonic and bumps all 10 slices.
    let _ = call_ok(&host, &mut state, "clearSession", &json!({}));
    let cleared = call_ok(&host, &mut state, "listSliceRevisions", &json!({}));
    for slice in SliceId::ALL {
        assert_eq!(
            rev_of(&cleared, slice.key()),
            rev_of(&after_pause, slice.key()) + 1
        );
    }
}

fn seed_slice_fixture() -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-root", "organizationId": "org-1", "displayName": "Root" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "contact-1",
            "containerId": "ctr-root",
            "documentKind": "contact",
            "runtimePeerSeed": "s1",
            "fields": { "firstName": "Ada", "lastName": "Lovelace" }
        }),
    );
    (host, state)
}

#[test]
fn get_slice_snapshot_reads_document_and_explorer_slices() {
    let (host, mut state) = seed_slice_fixture();
    let runtime = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "runtime" }),
    );
    assert_eq!(runtime["result"]["slice"], "runtime");
    assert_eq!(runtime["result"]["state"]["syncInitialized"], false);

    let explorer = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "explorer", "params": { "containerId": "ctr-root", "searchQuery": "Ada" } }),
    );
    assert_eq!(
        explorer["result"]["state"]["containers"][0]["id"],
        "ctr-root"
    );
    assert_eq!(
        explorer["result"]["state"]["documents"][0]["localId"],
        "contact-1"
    );

    let session = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "document-session", "params": { "localId": "contact-1" } }),
    );
    assert_eq!(
        session["result"]["state"]["document"]["documentKind"],
        "contact"
    );

    let history = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "document-history", "params": { "localId": "contact-1" } }),
    );
    assert_eq!(
        history["result"]["state"]["updates"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let calendar = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "calendar" }),
    );
    assert!(calendar["result"]["state"]["items"].is_array());
}

#[test]
fn get_slice_snapshot_reads_org_favorites_contacts_monitor_and_rejects_invalid() {
    let (host, mut state) = seed_slice_fixture();
    let queues = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "sync-queues" }),
    );
    assert!(queues["result"]["state"]["intents"].is_array());

    let org = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "org-manager", "params": { "organizationId": "org-1" } }),
    );
    assert_eq!(
        org["result"]["state"]["readModel"]["organizationId"],
        "org-1"
    );

    let favs = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "favorites", "params": { "containerIds": ["ctr-root", "missing"], "documentLocalIds": ["contact-1"] } }),
    );
    assert_eq!(
        favs["result"]["state"]["containers"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        favs["result"]["state"]["documents"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let contacts = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "contacts" }),
    );
    assert_eq!(
        contacts["result"]["state"]["contacts"][0]["firstName"],
        "Ada"
    );

    let monitor = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "system-monitor" }),
    );
    assert!(monitor["result"]["state"]["tableCount"].as_u64().unwrap() > 0);

    let bad_slice = call_state(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "nonexistent" }),
    );
    assert_eq!(bad_slice["code"], "invalid_params");
    let bad_params = call_state(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "runtime", "params": "wrong" }),
    );
    assert_eq!(bad_params["code"], "invalid_params");
}

#[test]
fn save_document_bumps_contacts_and_calendar_when_projections_change_or_clear() {
    let (host, mut state) = seed_slice_fixture();
    // Updating an existing contact without repeating documentKind still bumps contacts.
    let rev_before_edit = rev_of(
        &call_ok(&host, &mut state, "listSliceRevisions", &json!({})),
        "contacts",
    );
    let edited = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "contact-1",
            "runtimePeerSeed": "s1",
            "fields": { "firstName": "Augusta" }
        }),
    );
    assert_eq!(edited["result"]["contactProjected"], true);
    assert_eq!(edited["result"]["contactChanged"], true);
    assert_eq!(
        rev_of(
            &call_ok(&host, &mut state, "listSliceRevisions", &json!({})),
            "contacts",
        ),
        rev_before_edit + 1
    );

    // A todo_list with a dueDate creates a calendar item; completing it clears calendar rows
    // and MUST still bump SliceId::Calendar even though calendarItemCount drops to 0.
    let added = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "todo-1",
            "containerId": "ctr-root",
            "documentKind": "todo_list",
            "runtimePeerSeed": "s1",
            "rows": [{ "id": "t1", "fields": { "text": "Ship slices", "dueDate": "2026-08-15" } }]
        }),
    );
    assert_eq!(added["result"]["calendarItemCount"], 1);
    assert_eq!(added["result"]["calendarChanged"], true);
    let rev_before_clear = rev_of(
        &call_ok(&host, &mut state, "listSliceRevisions", &json!({})),
        "calendar",
    );
    let cleared = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "todo-1",
            "runtimePeerSeed": "s1",
            "rows": [{ "id": "t1", "fields": { "text": "Ship slices", "dueDate": "2026-08-15", "completedAt": "2026-08-10T00:00:00Z" } }]
        }),
    );
    assert_eq!(cleared["result"]["calendarItemCount"], 0);
    assert_eq!(cleared["result"]["calendarChanged"], true);
    assert_eq!(
        rev_of(
            &call_ok(&host, &mut state, "listSliceRevisions", &json!({})),
            "calendar",
        ),
        rev_before_clear + 1
    );
    let cal_snap = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "calendar" }),
    );
    assert_eq!(cal_snap["result"]["state"]["items"], json!([]));
}

#[test]
fn noop_sync_step_and_timer_do_not_bump_runtime_or_queue_slices() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "syncInit",
        &json!({ "apiOrigin": "https://api.example.test", "userId": "u1", "deviceId": "dev-1" }),
    );
    let _ = call_ok(&host, &mut state, "syncStep", &json!({}));
    let before = call_ok(&host, &mut state, "listSliceRevisions", &json!({}));
    let _ = call_ok(&host, &mut state, "syncStep", &json!({}));
    let _ = call_ok(&host, &mut state, "syncOnTimer", &json!({ "timerId": 999 }));
    let after = call_ok(&host, &mut state, "listSliceRevisions", &json!({}));
    assert_eq!(after, before);
}
