//! The runtime releases a document that an import held back for too long.

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_core::canonical::StringSet;
use tearleads_engine::editing::MAX_BIRTH_HOLD_MS;
use tearleads_engine::sync::SyncError;
use tearleads_proto::engine::v1::{
    SyncDeliverHttpErrorRequest, SyncDeliverHttpErrorResponse, SyncOnTimerRequest,
    SyncOnTimerResponse, SyncOnWsOpenRequest, SyncOnWsOpenResponse, SyncRefreshRootLaneRequest,
    SyncRefreshRootLaneResponse, SyncSetOnlineRequest, SyncSetOnlineResponse,
};

use crate::WasmEngineState;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_http_slots::timer;
use crate::sync::tests_live_sync::{
    DEV_ID, ORG_ID, RUNTIME_SEED, USER_ID, setup_acknowledged_engine,
};
use crate::sync::tests_live_sync_fixtures::{
    LiveActor, call_ok, deliver_http_json, find_http_effect,
};
use crate::sync::tests_proto_sync_unwrap::sync_rpc;
use crate::test_host::NativeCallbackHost;
use crate::tests_proto_dispatch::ProtoHarness;

fn setup() -> (NativeCallbackHost, WasmEngineState, LiveActor) {
    let (host, mut state, actor) = setup_acknowledged_engine();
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

fn exec(host: &NativeCallbackHost, sql: &str, texts: &[&str]) -> u64 {
    let bindings = texts
        .iter()
        .map(|&text| SqlValue::Text(text.to_owned()))
        .collect();
    HostStoragePort::new(host)
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings,
        })
        .unwrap()
        .rows_affected
}

/// Adds 300 documents that only differ from `local_id` in their ids.
fn copy_document(host: &NativeCallbackHost, local_id: &str) {
    for (table, ids) in [
        ("documents", "local_id = ?1"),
        ("document_history_updates", "local_id = ?1, id = ?1"),
    ] {
        exec(
            host,
            &format!(
                r#"CREATE TEMP TABLE "copied" AS SELECT * FROM "{table}" WHERE local_id = ?1"#
            ),
            &[local_id],
        );
        for copy in 0..300 {
            exec(
                host,
                &format!(r#"UPDATE "copied" SET {ids}"#),
                &[&format!("{local_id}-{copy}")],
            );
            exec(
                host,
                &format!(r#"INSERT INTO "{table}" SELECT * FROM "copied""#),
                &[],
            );
        }
        exec(host, r#"DROP TABLE "copied""#, &[]);
    }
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
    // The clock was moved back after the import, by years or by a second.
    for ahead_ms in [70 * 365 * 24 * 60 * 60 * 1000, 1_000] {
        let (host, mut state, _) = setup();
        open_import(&host, &mut state, "doc-import");
        let dated = exec(
            &host,
            r#"UPDATE "document_history_updates" SET created_at = ?1 WHERE local_id = ?2"#,
            &[&format_epoch_ms_iso(host.now_ms() + ahead_ms), "doc-import"],
        );
        assert_eq!(dated, 1);

        replay(&host, &mut state);

        assert_eq!(queued(&host, "doc-import"), 1, "{ahead_ms} ms ahead");
    }
}

#[test]
fn a_release_tells_the_views_that_a_change_waits() {
    let (host, mut state, _) = setup();
    open_import(&host, &mut state, "doc-import");
    let told = |sent: &Value| {
        sent["effects"].as_array().unwrap().iter().any(|effect| {
            effect["type"] == "invalidateSlices"
                && effect["sliceKeys"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("sync-queues"))
        })
    };
    assert!(!told(&replay(&host, &mut state)), "nothing was released");
    host.advance_ms(MAX_BIRTH_HOLD_MS);
    assert!(told(&replay(&host, &mut state)));
}

#[test]
fn one_pass_releases_so_many_and_asks_for_the_next() {
    let (host, mut state, _) = setup();
    open_import(&host, &mut state, "doc-import");
    copy_document(&host, "doc-import");
    host.advance_ms(MAX_BIRTH_HOLD_MS);

    replay(&host, &mut state);

    let released = (0..300)
        .filter(|copy| queued(&host, &format!("doc-import-{copy}")) == 1)
        .count();
    assert_eq!(released + queued(&host, "doc-import"), 256);
    // Not now, or the rest would follow in this same turn.
    assert_eq!(next_pass_at(&mut state), Some(host.now_ms() + 1));
}

/// Nothing but one event runs, and the importing tab still shows the document.
#[test]
fn an_open_document_knows_of_its_release_whatever_started_it() {
    for event in ["timer", "connected", "online"] {
        let (host, mut state, _) = setup();
        open_import(&host, &mut state, "doc-import");
        let planned = call_ok(&host, &mut state, "syncStep", &json!({}));
        let (timer_id, delay_ms) = timer(&planned);
        let mut engine = ProtoHarness { host, state };
        let go_online = |engine: &mut ProtoHarness, online| {
            let request = SyncSetOnlineRequest { online };
            let _: SyncSetOnlineResponse =
                engine.call(&sync_rpc("SyncSetOnline"), &request).unwrap();
        };
        if event == "online" {
            go_online(&mut engine, false);
        }
        engine.host.advance_ms(delay_ms.max(MAX_BIRTH_HOLD_MS));
        if event == "online" {
            // With the ticket of a new session nothing has to be fetched first.
            let now = engine.host.now_ms();
            let session = json!({
                "userId": USER_ID,
                "token": "bearer-live-2",
                "issuedAtMs": now,
                "loginWsTicket": { "ticket": "ws-live-2", "issuedAtMs": now },
            });
            call_ok(&engine.host, &mut engine.state, "syncSetSession", &session);
        }
        assert_eq!(queued(&engine.host, "doc-import"), 0, "{event}");

        match event {
            "timer" => {
                let request = SyncOnTimerRequest { timer_id };
                let _: SyncOnTimerResponse =
                    engine.call(&sync_rpc("SyncOnTimer"), &request).unwrap();
            }
            "connected" => {
                let _: SyncOnWsOpenResponse = engine
                    .call(&sync_rpc("SyncOnWsOpen"), &SyncOnWsOpenRequest {})
                    .unwrap();
            }
            _ => go_online(&mut engine, true),
        }

        assert_open_document_knows(&engine, event);
    }
}

fn assert_open_document_knows(engine: &ProtoHarness, event: &str) {
    assert_eq!(queued(&engine.host, "doc-import"), 1, "{event}");
    let session = engine.state.editing_sessions.get("doc-import").unwrap();
    let (_, queued_up_to, current) = session.persistence_fingerprint();
    assert_eq!(queued_up_to, current, "{event}");
}

/// The listing goes first, so a refresh reaches the held document only while the
/// listing pauses after a failure.
#[test]
fn an_open_document_knows_of_its_release_by_a_root_refresh() {
    let (host, mut state, _) = setup();
    open_import(&host, &mut state, "doc-import");
    let listing = call_ok(&host, &mut state, "syncRefreshRootLane", &json!({}));
    let (request, ..) = find_http_effect(&listing).expect("the listing is asked for");
    host.advance_ms(MAX_BIRTH_HOLD_MS - 1);
    deliver_http_json(&host, &mut state, request, 503, &json!({}));
    assert_eq!(queued(&host, "doc-import"), 0);
    host.advance_ms(1);
    let mut engine = ProtoHarness { host, state };

    let request = SyncRefreshRootLaneRequest {
        confirm_root_child_listing: false,
        include_active_root_child_lane: false,
        organization_id: None,
        clear_principal_policy_caches: false,
    };
    let _: SyncRefreshRootLaneResponse = engine
        .call(&sync_rpc("SyncRefreshRootLane"), &request)
        .unwrap();

    assert_open_document_knows(&engine, "refreshed");
}

#[test]
fn an_open_document_knows_of_its_release_after_a_failed_request() {
    let (host, mut state, _) = setup();
    open_import(&host, &mut state, "doc-import");
    let read = json!({ "operation": "listSessions" });
    let sent = call_ok(&host, &mut state, "remoteAuthWorkflow", &read);
    let (request_id, ..) = find_http_effect(&sent).expect("a request on its way");
    host.advance_ms(MAX_BIRTH_HOLD_MS);
    let mut engine = ProtoHarness { host, state };

    let request = SyncDeliverHttpErrorRequest {
        request_id,
        message: "net down".to_owned(),
        response_rejected: false,
    };
    let _: SyncDeliverHttpErrorResponse = engine
        .call(&sync_rpc("SyncDeliverHttpError"), &request)
        .unwrap();

    assert_open_document_knows(&engine, "failed");
}

#[test]
fn many_unreadable_documents_do_not_keep_a_newer_one_waiting() {
    let (host, mut state, _) = setup();
    open_import(&host, &mut state, "doc-broken");
    exec(
        &host,
        r#"UPDATE "document_history_updates" SET update_data = '!!' WHERE local_id = ?1"#,
        &["doc-broken"],
    );
    copy_document(&host, "doc-broken");
    host.advance_ms(1_000);
    open_import(&host, &mut state, "doc-import");
    host.advance_ms(MAX_BIRTH_HOLD_MS);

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

    // The start itself looks for what is due; nobody asks for a pass.
    host.advance_ms(MAX_BIRTH_HOLD_MS);
    let mut state = start_after_a_kill(&host, state, &actor);
    call_ok(&host, &mut state, "syncStep", &json!({}));
    assert_eq!(queued(&host, "doc-import"), 1);
}

#[test]
fn an_unreadable_document_neither_stops_the_others_nor_loops() {
    let (host, mut state, _) = setup();
    open_import(&host, &mut state, "doc-broken");
    open_import(&host, &mut state, "doc-import");
    let broken = exec(
        &host,
        r#"UPDATE "document_history_updates" SET update_data = '!!' WHERE local_id = ?1"#,
        &["doc-broken"],
    );
    assert_eq!(broken, 1);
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
    let dropped = StringSet::from(["another-folder".to_owned()]);
    let sync = state.sync.as_mut().unwrap();
    // Nothing looks at this one again, so it must not stay in the status.
    let once = SyncError::Protocol("failed once at the start".to_owned());
    sync.engine
        .record_lane_failure("local_intents:startup_wake", &once);
    sync.engine.drop_container_lanes(&dropped);
    assert_eq!(failures(&mut state), reported, "it still cannot be sent");

    let removed = exec(
        &host,
        r#"DELETE FROM "documents" WHERE local_id = ?1"#,
        &["doc-broken"],
    );
    assert_eq!(removed, 1);
    // The other document is on its way. Its answer frees the lane, and the
    // planned pass then finds nothing that cannot be sent.
    let (request, _, _, _) = find_http_effect(&sent).unwrap();
    deliver_http_json(&host, &mut state, request, 503, &json!({}));
    host.advance_ms(MAX_BIRTH_HOLD_MS);
    call_ok(&host, &mut state, "syncStep", &json!({}));
    let reported = failures(&mut state);
    assert!(!reported.iter().any(|text| text.contains("doc-broken")));
}
