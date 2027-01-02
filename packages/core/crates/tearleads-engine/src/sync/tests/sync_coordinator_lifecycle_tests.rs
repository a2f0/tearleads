#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::documents::{
    list_document_container_links, replace_document_container_links,
};
use tearleads_core::canonical::StringSet;

use super::sync_coordinator_tests::{RecordingExecutor, notes_engine};
use super::sync_document_voids_tests::{
    lane_page, lane_results, test_doc_lane_item, test_lane_page_resp,
};
use super::sync_realtime_tests::MockWs;
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::SyncError;
use crate::sync::auth::AuthenticateOptions;
use crate::sync::containers::crawl_container_document_lane;
use crate::sync::coordinator::{SyncEngineDeps, SyncEngineLifecycle};
use crate::sync::http::SessionContext;
use crate::test_support::{
    AttachmentTestFixture, FixedClock, TempTestDir, TestRng, open_chacha_db,
};

#[test]
#[allow(clippy::too_many_lines)]
fn coordinator_pauses_fail_closed_when_unread_or_org_unresolved_and_replay() {
    let dir = TempTestDir::new("sync-coord-pause-closed");
    let mut db = open_chacha_db(&dir, "coord.db", 0x65);
    let clock = FixedClock(100_000);
    let mut rng = TestRng(0x66);
    let crypto = PureRustBulkCrypto;
    let mut blob_store = MemoryBlobStore::new();
    let mut ws = MockWs::new();
    let mut exec = RecordingExecutor::default();

    // doc-missing-ctr links to ctr-missing which is NOT cached in `containers`;
    // doc-unlinked has NO rows in `document_container_projection`.
    replace_document_container_links(
        &mut db,
        "doc-missing-ctr",
        &["ctr-missing"],
        "2026-04-01T00:00:00Z",
    )
    .unwrap();

    let mut engine = notes_engine("user-test", "dev-1");
    // Without a session, step() must NOT admit queued lanes or trigger auth backoff.
    engine.request_document_sync("loc-unlinked".to_owned(), "doc-unlinked".to_owned());
    let mut http_no_sess = ScriptedHttp::new(vec![]);
    {
        let mut no_sess_deps = SyncEngineDeps::new(
            &mut db,
            &mut http_no_sess,
            &mut ws,
            &mut blob_store,
            &crypto,
            &clock,
            &mut rng,
        );
        let r_unauth = engine
            .step(&mut no_sess_deps, &mut exec, "2026-04-01T00:00:00Z")
            .unwrap();
        assert_eq!(r_unauth.executed_lane_key, None);
        assert!(r_unauth.has_more_work);
        assert_eq!(r_unauth.primary_attention, None);
    }

    assert!(engine.is_organization_sync_blocked("org-any"));
    engine
        .set_session(SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-test".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: Some(crate::sync::http::LoginWsTicket {
                ticket: "ws-tkt-pause".to_owned(),
                issued_at_ms: clock.0,
            }),
        })
        .unwrap();

    let mut http = ScriptedHttp::new(vec![json_resp(
        200,
        &test_lane_page_resp("docs:ctr-missing", &json!([]), &json!([])),
    )]);
    let mut deps = SyncEngineDeps::new(
        &mut db,
        &mut http,
        &mut ws,
        &mut blob_store,
        &crypto,
        &clock,
        &mut rng,
    );

    // 1. While Unread, structural AND document lanes MUST park fail-closed.
    engine.request_document_lane_crawl("ctr-missing".to_owned());
    engine.request_document_sync("loc-unlinked".to_owned(), "doc-unlinked".to_owned());
    engine.request_document_sync("loc-missing".to_owned(), "doc-missing-ctr".to_owned());
    for _ in 0..3 {
        let r = engine
            .step(&mut deps, &mut exec, "2026-04-01T00:00:01Z")
            .unwrap();
        assert_eq!(r.lane_succeeded, None);
    }
    assert_eq!(exec.synced_docs.len(), 0);
    assert_eq!(deps.http.seen.len(), 0);

    // 2. When at least one org is paused, unresolved container/links STILL park fail-closed!
    let mut paused = StringSet::new();
    paused.insert("org-paused".to_owned());
    engine.load_organization_pauses(paused);
    for _ in 0..3 {
        let r = engine
            .step(&mut deps, &mut exec, "2026-04-01T00:00:02Z")
            .unwrap();
        assert_eq!(r.lane_succeeded, None);
    }
    assert_eq!(exec.synced_docs.len(), 0);
    assert_eq!(deps.http.seen.len(), 0);

    // 3. Clearing all pauses replays every parked lane!
    engine.load_organization_pauses(StringSet::new());
    for _ in 0..3 {
        let r = engine
            .step(&mut deps, &mut exec, "2026-04-01T00:00:03Z")
            .unwrap();
        assert_eq!(r.lane_succeeded, Some(true));
    }
    assert_eq!(deps.http.seen.len(), 1);
    assert_eq!(exec.synced_docs.len(), 2);
}

#[test]
fn document_lane_tombstone_compares_iso8601_instants_not_lexicographic_strings() {
    let dir = TempTestDir::new("sync-iso-instant");
    let mut db = open_chacha_db(&dir, "iso.db", 0x62);
    let clock = FixedClock(1_765_000_000_000);
    // Same UTC instant formatted differently: "2026-04-01T02:00:01+02:00" == "2026-04-01T00:00:01.000Z".
    // Tombstone is NOT strictly newer, so it MUST NOT wipe the same-page relinked document!
    let mut http = ScriptedHttp::new(vec![json_resp(
        200,
        &lane_results(&[lane_page(
            "docs:ctr-iso",
            &json!([test_doc_lane_item(
                "doc-iso-1",
                1,
                "a",
                "write",
                &["ctr-iso"],
                "2026-04-01T02:00:01+02:00"
            )]),
            &json!([{
                "documentId": "doc-iso-1",
                "containerId": "ctr-iso",
                "reason": "unlinked",
                "updatedAt": "2026-04-01T00:00:01.000Z",
            }]),
            &json!({ "updatedAt": "2026-04-01T00:00:01Z", "id": "doc-iso-1" }),
        )]),
    )]);
    let mut client = authed_client(&mut http, &clock);
    let out = crawl_container_document_lane(
        &mut db,
        &mut TestRng(7),
        &mut client,
        "ctr-iso",
        "notes",
        None,
        "2026-04-01T00:00:05Z",
    )
    .unwrap();
    assert_eq!(out.discovered_document_ids, vec!["doc-iso-1"]);
    assert_eq!(
        list_document_container_links(&mut db, "doc-iso-1").unwrap(),
        vec!["ctr-iso"]
    );
}

#[test]
#[allow(clippy::too_many_lines)]
fn coordinator_authenticate_pins_actor_and_logout_enters_terminal_logged_out_state() {
    let dir = TempTestDir::new("sync-coord-auth-logout");
    let mut db = open_chacha_db(&dir, "coord.db", 0x63);
    let clock = FixedClock(100_000);
    let mut rng = TestRng(0x64);
    let fx = AttachmentTestFixture::new(&mut rng);
    let crypto = PureRustBulkCrypto;
    let mut blob_store = MemoryBlobStore::new();
    let mut ws = MockWs::new();
    let mut exec = RecordingExecutor::default();
    let mut engine = notes_engine("user-expected", "dev-1");
    assert_eq!(engine.lifecycle(), SyncEngineLifecycle::Active);

    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &json!({ "challenge": "a".repeat(64) })),
        json_resp(
            200,
            &json!({ "authenticated": true, "token": "tok-rogue", "userId": "user-rogue" }),
        ),
        json_resp(200, &json!({ "ok": true })),
        json_resp(200, &json!({ "challenge": "b".repeat(64) })),
        json_resp(
            200,
            &json!({ "authenticated": true, "token": "tok-good", "userId": "user-expected" }),
        ),
        json_resp(200, &json!({ "ok": true })),
    ]);
    let mut deps = SyncEngineDeps::new(
        &mut db,
        &mut http,
        &mut ws,
        &mut blob_store,
        &crypto,
        &clock,
        &mut rng,
    );
    let wrong_opt = engine
        .authenticate(
            &mut deps,
            &fx.dsa_pk,
            &fx.dsa_sk,
            &AuthenticateOptions {
                user_id: Some("user-other"),
                ..AuthenticateOptions::default()
            },
        )
        .unwrap_err();
    assert!(matches!(wrong_opt, SyncError::SessionActorChanged(_)));
    assert_eq!(deps.http.seen.len(), 0);

    let wrong_srv = engine
        .authenticate(
            &mut deps,
            &fx.dsa_pk,
            &fx.dsa_sk,
            &AuthenticateOptions::default(),
        )
        .unwrap_err();
    assert!(matches!(wrong_srv, SyncError::SessionActorChanged(_)));
    assert!(engine.session().is_none());
    // Mismatched /auth/verify token MUST be revoked best-effort via /auth/logout!
    assert_eq!(
        deps.http.seen[2].url,
        "https://api.tearleads.test/auth/logout"
    );

    let authed = engine
        .authenticate(
            &mut deps,
            &fx.dsa_pk,
            &fx.dsa_sk,
            &AuthenticateOptions::default(),
        )
        .unwrap();
    assert_eq!(authed.session.user_id, "user-expected");
    engine.logout(&mut deps).unwrap();
    assert_eq!(engine.lifecycle(), SyncEngineLifecycle::LoggedOut);
    assert!(engine.session().is_none());
    assert!(
        engine
            .step(&mut deps, &mut exec, "2026-04-01T00:00:09Z")
            .is_err()
    );
    assert!(
        engine
            .authenticate(
                &mut deps,
                &fx.dsa_pk,
                &fx.dsa_sk,
                &AuthenticateOptions::default()
            )
            .is_err()
    );
    assert!(
        engine
            .set_session(SessionContext {
                user_id: "user-expected".to_owned(),
                token: "tok-new".to_owned(),
                issued_at_ms: clock.0,
                login_ws_ticket: None,
            })
            .is_err()
    );
}

#[test]
fn coordinator_step_surfaces_realtime_connect_error_and_clears_on_recovery() {
    let dir = TempTestDir::new("sync-coord-rt-err");
    let mut db = open_chacha_db(&dir, "coord.db", 0x67);
    let mut rng = TestRng(0x68);
    let crypto = PureRustBulkCrypto;
    let mut blob_store = MemoryBlobStore::new();
    let mut ws = MockWs::new();
    let mut exec = RecordingExecutor::default();
    let mut engine = notes_engine("user-test", "dev-1");
    engine
        .set_session(SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-test".to_owned(),
            issued_at_ms: 100_000,
            login_ws_ticket: None,
        })
        .unwrap();

    let mut http = ScriptedHttp::new(vec![
        json_resp(400, &json!({ "error": "ws ticket request malformed" })),
        json_resp(200, &json!({ "ticket": "ws-tkt-recovered" })),
    ]);

    // Tick 1 at 100_000: POST /auth/ws-ticket fails (400) -> surfaced in report + primary_attention!
    let clock1 = FixedClock(100_000);
    let mut deps1 = SyncEngineDeps::new(
        &mut db,
        &mut http,
        &mut ws,
        &mut blob_store,
        &crypto,
        &clock1,
        &mut rng,
    );
    let r1 = engine
        .step(&mut deps1, &mut exec, "2026-04-01T00:00:00Z")
        .unwrap();
    assert!(!r1.realtime_connect_started);
    assert_eq!(
        r1.realtime_connect_error,
        Some(tearleads_client::sync::attention::SyncRefusalCode::ServerRejected)
    );
    assert_eq!(r1.primary_attention, r1.realtime_connect_error);

    // Tick 2 after 1s reconnect backoff at 101_000: ticket minting succeeds -> refusal clears!
    let clock2 = FixedClock(101_000);
    let mut deps2 = SyncEngineDeps::new(
        &mut db,
        &mut http,
        &mut ws,
        &mut blob_store,
        &crypto,
        &clock2,
        &mut rng,
    );
    let r2 = engine
        .step(&mut deps2, &mut exec, "2026-04-01T00:00:01Z")
        .unwrap();
    assert!(r2.realtime_connect_started);
    assert_eq!(r2.realtime_connect_error, None);
    assert_eq!(r2.primary_attention, None);
}

#[test]
fn lane_scheduler_backs_off_exponentially_caps_at_max_and_re_admits_after_expiry() {
    use crate::sync::coordinator_lanes::{MAX_LANE_BACKOFF_MS, SyncLaneKind, SyncLaneScheduler};

    let mut sched = SyncLaneScheduler::new();
    sched.request_immediate(
        SyncLaneKind::DocumentSync {
            local_id: "loc-b".to_owned(),
            document_id: "doc-b".to_owned(),
        },
        None,
    );
    let mut now = 10_000_u64;
    // Drive 7 consecutive failures -> backoff hits MAX_LANE_BACKOFF_MS (60_000 ms).
    for attempt in 0..7_u32 {
        let admitted = sched.admit_next(now).unwrap();
        assert_eq!(admitted.key, "doc:doc-b");
        let _ = sched.settle_failure(&admitted.key, admitted.token, now, None);
        let expected_delay = (2_000_u64 << attempt.min(6)).min(MAX_LANE_BACKOFF_MS);
        // Strictly before deadline -> MUST NOT re-admit.
        assert!(sched.admit_next(now + expected_delay - 1).is_none());
        now += expected_delay;
    }
    // Exactly at MAX_LANE_BACKOFF_MS expiry -> lane is re-admitted and settles cleanly.
    let recovered = sched.admit_next(now).unwrap();
    assert_eq!(recovered.key, "doc:doc-b");
    sched.settle_success(&recovered.key, recovered.token);
    assert!(sched.admit_next(now + 1).is_none());
}

#[test]
fn reconnect_retries_failed_lanes_first_and_keeps_interrupted_failure_counts() {
    use crate::sync::coordinator_lanes::{SyncLaneKind, SyncLaneScheduler};

    let doc = |id: &str| SyncLaneKind::DocumentSync {
        local_id: format!("loc-{id}"),
        document_id: id.to_owned(),
    };
    let mut sched = SyncLaneScheduler::new();
    sched.request_immediate(doc("failed"), None);
    let failed = sched.admit_next(1_000).unwrap();
    let _ = sched.settle_failure(&failed.key, failed.token, 1_000, None);
    sched.request_immediate(doc("new"), None);

    // Reconnect one millisecond into the backoff: the failed lane is due now and
    // runs before the lane that has never run.
    sched.retry_failed_lanes_first();
    let retried = sched.admit_next(1_001).unwrap();
    assert_eq!(retried.key, "doc:failed");

    // Going offline mid-retry is not a success: the next failure backs off longer.
    sched.settle_interrupted(&retried.key, retried.token);
    sched.request_immediate(doc("failed"), None);
    assert_eq!(sched.admit_next(1_002).unwrap().key, "doc:new");
    let again = sched.admit_next(1_003).unwrap();
    let _ = sched.settle_failure(&again.key, again.token, 1_003, None);
    assert!(sched.admit_next(1_003 + 3_999).is_none());
    assert_eq!(sched.admit_next(1_003 + 4_000).unwrap().key, "doc:failed");
}

#[test]
fn clear_reconnect_backoff_allows_immediate_reconnect_attempt() {
    use crate::sync::realtime::{RealtimeConnectionState, RealtimeController};

    let mut rt = RealtimeController::new();
    rt.record_connect_failure(10_000);
    assert_eq!(
        rt.connection_state(),
        &RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms: 11_000,
            attempts: 1,
        }
    );
    rt.clear_reconnect_backoff();
    assert_eq!(
        rt.connection_state(),
        &RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms: 0,
            attempts: 0,
        }
    );
}

/// A server that is still preparing asks for a short pause. Anything else gets the general one.
#[test]
fn a_lane_waits_as_long_as_a_preparing_server_asks() {
    use crate::sync::coordinator_lanes::SyncLaneKind;

    let preparing = |asked_ms| SyncError::preparation_exhausted(1, None, Some(asked_ms));
    let unavailable = SyncError::http_status(503, None, "no".to_owned(), None, None);
    let preparing_pauses = [
        250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000,
    ];
    let general_pauses = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
    for (error, pauses) in [
        (preparing(250), &preparing_pauses[..]),
        // No pause at all would make the device ask without end.
        (preparing(0), &preparing_pauses[..]),
        (preparing(10_000), &[10_000, 20_000, 40_000, 60_000, 60_000]),
        (unavailable, &general_pauses[..]),
    ] {
        let mut engine = notes_engine("user-test", "dev-1");
        let lanes = engine.scheduler_mut();
        lanes.request_immediate(SyncLaneKind::LocalIntents, None);
        let mut now_ms = 1_000;
        for pause_ms in pauses {
            let lane = engine.scheduler_mut().admit_next(now_ms).unwrap();
            engine.settle_failed_lane(&lane.key, lane.token, now_ms, &error);
            let next_ms = engine.scheduler_mut().next_wakeup_ms().unwrap();
            assert_eq!(next_ms - now_ms, *pause_ms);
            now_ms = next_ms;
        }
    }
}
