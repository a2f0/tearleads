//! The runtime releases a document that an import held back for too long.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_engine::editing::MAX_BIRTH_HOLD_MS;

use crate::WasmEngineState;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::{DEV_ID, ORG_ID, RUNTIME_SEED, USER_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::{LiveActor, call_ok, deliver_http_json, find_http_effect};
use crate::tests_mutations::ROOT_ID;

fn setup() -> (NativeCallbackHost, WasmEngineState, LiveActor) {
    let (host, mut state, actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    (host, state, actor)
}

/// A new engine on the database that a killed one left: nothing told the old
/// one to close.
fn start_after_a_kill(
    host: &NativeCallbackHost,
    killed: WasmEngineState,
    actor: &LiveActor,
) -> WasmEngineState {
    drop(killed);
    let mut state = WasmEngineState::new();
    let now = host.now_ms();
    for (method, params) in [
        ("migrateSchema", json!({})),
        (
            "syncInit",
            json!({
                "apiOrigin": "https://api.example",
                "appKind": "documents",
                "userId": USER_ID,
                "deviceId": DEV_ID,
            }),
        ),
        (
            "syncSetSession",
            json!({
                "userId": USER_ID,
                "token": "bearer-live-2",
                "issuedAtMs": now,
                "loginWsTicket": { "ticket": "ws-live-2", "issuedAtMs": now },
            }),
        ),
        ("syncStep", json!({})),
        ("syncOnWsOpen", json!({})),
        (
            "syncInstallCredentials",
            actor.credentials_json(RUNTIME_SEED),
        ),
    ] {
        call_ok(host, &mut state, method, &params);
    }
    state
}

fn open_import(host: &NativeCallbackHost, state: &mut WasmEngineState, local_id: &str) {
    let opened = call_ok(
        host,
        state,
        "openDocumentSession",
        &json!({
            "localId": local_id,
            "runtimePeerSeed": RUNTIME_SEED,
            "userId": USER_ID,
            "containerId": ROOT_ID,
            "organizationId": ORG_ID,
            "documentKind": "file",
            "createIfMissing": true,
            "deferInitialUpdate": true,
            "initialText": "report",
        }),
    );
    assert_eq!(opened["deferInitialUpdate"], true);
}

fn replay(host: &NativeCallbackHost, state: &mut WasmEngineState) -> Value {
    state
        .sync
        .as_mut()
        .unwrap()
        .engine
        .request_local_intents_replay();
    call_ok(host, state, "syncStep", &json!({}))
}

fn queued(host: &NativeCallbackHost, local_id: &str) -> usize {
    let mut storage = HostStoragePort::new(host);
    list_queued_history_updates(&mut storage, "documents", local_id)
        .unwrap()
        .len()
}

fn next_pass_at(state: &mut WasmEngineState) -> Option<u64> {
    let engine = &mut state.sync.as_mut().unwrap().engine;
    engine.scheduler_mut().next_wakeup_ms()
}

#[test]
fn an_import_whose_tab_closed_is_released_by_the_engine_that_goes_on() {
    let (host, mut state, _) = setup();
    replay(&host, &mut state);
    assert_eq!(next_pass_at(&mut state), None, "nothing is planned");
    open_import(&host, &mut state, "doc-import");
    let due_at = host.now_ms() + MAX_BIRTH_HOLD_MS;
    assert_eq!(next_pass_at(&mut state), Some(due_at));
    call_ok(
        &host,
        &mut state,
        "closeDocumentSession",
        &json!({ "localId": "doc-import" }),
    );

    // A pass for something else must not lose the plan.
    host.advance_ms(1_000);
    replay(&host, &mut state);
    assert_eq!(next_pass_at(&mut state), Some(due_at));

    // From here on nothing but the time asks for a pass.
    host.advance_ms(due_at - host.now_ms() - 1);
    call_ok(&host, &mut state, "syncStep", &json!({}));
    assert_eq!(queued(&host, "doc-import"), 0, "the import may still run");
    host.advance_ms(1);
    call_ok(&host, &mut state, "syncStep", &json!({}));
    assert_eq!(queued(&host, "doc-import"), 1);
}

#[test]
fn a_hold_dated_in_the_future_ends_at_once() {
    let (host, mut state, _) = setup();
    open_import(&host, &mut state, "doc-import");
    // The clock was moved back after the import, by years.
    let mut storage = HostStoragePort::new(&host);
    let dated = storage
        .exec(&SqlQuery {
            sql: r#"UPDATE "document_history_updates" SET created_at = ?1 WHERE local_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text("2099-01-01T00:00:00.000Z".to_owned()),
                SqlValue::Text("doc-import".to_owned()),
            ],
        })
        .unwrap();
    assert_eq!(dated.rows_affected, 1);

    replay(&host, &mut state);

    assert_eq!(queued(&host, "doc-import"), 1);
}

#[test]
fn no_pass_is_planned_once_nothing_is_held_back() {
    let (host, mut state, _) = setup();
    open_import(&host, &mut state, "doc-import");
    call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({ "localId": "doc-import", "action": "settleDeferredInitialUpdate" }),
    );
    assert_eq!(queued(&host, "doc-import"), 1);
    // The release would come two minutes later. It finds nothing to do, and
    // plans no other.
    host.advance_ms(MAX_BIRTH_HOLD_MS);
    replay(&host, &mut state);
    assert_eq!(queued(&host, "doc-import"), 1);
    let next = next_pass_at(&mut state);
    assert!(
        next.is_none_or(|at| at != host.now_ms() + MAX_BIRTH_HOLD_MS),
        "no pass for a hold: {next:?}"
    );
}

#[test]
fn a_hold_that_a_killed_app_left_is_released_after_the_next_start() {
    let (host, mut state, actor) = setup();
    open_import(&host, &mut state, "doc-import");

    // A start alone proves nothing: another tab may still run the import.
    let mut state = start_after_a_kill(&host, state, &actor);
    replay(&host, &mut state);
    assert_eq!(queued(&host, "doc-import"), 0);

    host.advance_ms(MAX_BIRTH_HOLD_MS);
    let mut state = start_after_a_kill(&host, state, &actor);
    replay(&host, &mut state);
    assert_eq!(queued(&host, "doc-import"), 1);
}

#[test]
fn an_unreadable_document_neither_stops_the_others_nor_loops() {
    let (host, mut state, _) = setup();
    open_import(&host, &mut state, "doc-broken");
    open_import(&host, &mut state, "doc-import");
    let mut storage = HostStoragePort::new(&host);
    let broken = storage
        .exec(&SqlQuery {
            sql: r#"UPDATE "document_history_updates" SET update_data = '!!' WHERE local_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text("doc-broken".to_owned())],
        })
        .unwrap();
    assert_eq!(broken.rows_affected, 1);
    host.advance_ms(MAX_BIRTH_HOLD_MS);

    let sent = replay(&host, &mut state);

    assert_eq!(queued(&host, "doc-broken"), 0);
    assert_eq!(queued(&host, "doc-import"), 1);
    let next = next_pass_at(&mut state).expect("it is tried again");
    assert!(next > host.now_ms(), "but not at once");
    let failures = |state: &mut WasmEngineState| -> Vec<String> {
        let engine = &state.sync.as_ref().unwrap().engine;
        engine
            .lane_errors()
            .map(|(_, text)| text.to_owned())
            .collect()
    };
    let reported = failures(&mut state);
    assert!(
        reported.iter().any(|text| text.contains("doc-broken")),
        "the sync status names it: {reported:?}"
    );
    let dropped = BTreeSet::from(["another-folder".to_owned()]);
    let sync = state.sync.as_mut().unwrap();
    sync.engine.drop_container_lanes(&dropped);
    assert_eq!(failures(&mut state), reported, "it still cannot be sent");

    let removed = storage
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "documents" WHERE local_id = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text("doc-broken".to_owned())],
        })
        .unwrap();
    assert_eq!(removed.rows_affected, 1);
    // The other document is on its way. Its answer frees the lane, and the
    // planned pass then finds nothing that cannot be sent.
    let (request, _, _, _) = find_http_effect(&sent).unwrap();
    deliver_http_json(&host, &mut state, request, 503, &json!({}));
    host.advance_ms(MAX_BIRTH_HOLD_MS);
    call_ok(&host, &mut state, "syncStep", &json!({}));
    let reported = failures(&mut state);
    assert!(!reported.iter().any(|text| text.contains("doc-broken")));
}
