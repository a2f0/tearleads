//! When the lane that reads the heads of hidden notes runs.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::tombstone_holds::{
    list_tombstone_holds_of_document, save_tombstone_hold,
};
use tearleads_core::canonical::{StringMap, StringSet};

use super::super::fixtures::{Device, HOME, Note, OTHER, heads_of, refuses, shown};
use super::super::step_held_placements::HeldPlacementOutcome;
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::coordinator::{SyncEngine, SyncEngineConfig, SyncEngineDeps};
use crate::sync::coordinator_types::SyncStepReport;
use crate::sync::document_link_set::DocumentLinkSetOp::{Link, Unlink};
use crate::sync::http::{LoginWsTicket, SessionContext};
use crate::sync_container_test_helpers::DynamicMockHttp;
use crate::sync_realtime_tests::MockWs;
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TestRng};

const LANE: &str = "held:placements";
const MINUTE_MS: u64 = 60 * 1000;
/// 2026-04-01T00:00:00Z, when the notes of the fixtures were stored.
const NOW_MS: u64 = 1_775_001_600_000;

fn engine() -> SyncEngine {
    SyncEngine::new(SyncEngineConfig {
        api_origin: "https://api.tearleads.test".to_owned(),
        app_kind: "documents".to_owned(),
        user_id: "alice".to_owned(),
        device_id: "dev-a".to_owned(),
    })
}

fn signed_in() -> SyncEngine {
    let mut engine = engine();
    let ticket = LoginWsTicket {
        ticket: "ticket".to_owned(),
        issued_at_ms: NOW_MS,
    };
    engine
        .set_session(SessionContext {
            user_id: "alice".to_owned(),
            token: "token".to_owned(),
            issued_at_ms: NOW_MS,
            login_ws_ticket: Some(ticket),
        })
        .unwrap();
    engine.load_organization_pauses(StringSet::new(), StringMap::new());
    engine
}

/// The lanes that the engine starts at `now_ms`, each of which ends at once.
fn started(engine: &mut SyncEngine, now_ms: u64) -> Vec<String> {
    let mut keys = Vec::new();
    while let Some(admitted) = engine.scheduler_mut().admit_next(now_ms) {
        engine.settle_lane(&admitted.key, admitted.token);
        keys.push(admitted.key);
    }
    keys
}

fn hide(device: &mut Device, note: &Note, attempts: i64) {
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 1)]);
    let db = &mut device.world.db;
    let mut hold = list_tombstone_holds_of_document(db, &note.id)
        .unwrap()
        .remove(0);
    hold.attempts = attempts;
    save_tombstone_hold(db, &hold).unwrap();
}

#[test]
fn the_lane_is_requested_only_while_a_head_may_still_be_read() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    let mut engine = engine();
    engine.request_held_placements(&mut device.world.db);
    assert_eq!(started(&mut engine, NOW_MS), [] as [&str; 0]);
    for (attempts, expected) in [(0, &[LANE][..]), (7, &[LANE]), (8, &[])] {
        hide(&mut device, &note, attempts);
        engine.request_held_placements(&mut device.world.db);
        assert_eq!(started(&mut engine, NOW_MS), expected, "{attempts}");
    }
}

#[test]
fn the_next_run_starts_when_the_next_head_is_due() {
    let mut engine = engine();
    let outcome = |next_due_in_ms| HeldPlacementOutcome {
        next_due_in_ms,
        ..HeldPlacementOutcome::default()
    };
    engine.record_held_placements(&outcome(None), NOW_MS);
    assert_eq!(engine.scheduler_mut().next_wakeup_ms(), None);
    engine.record_held_placements(&outcome(Some(15 * MINUTE_MS)), NOW_MS);
    let due = NOW_MS + 15 * MINUTE_MS;
    assert_eq!(engine.scheduler_mut().next_wakeup_ms(), Some(due));
    assert_eq!(started(&mut engine, due - 1), [] as [&str; 0]);
    assert_eq!(started(&mut engine, due), [LANE]);
}

/// Lets the engine work until nothing is left to do now.
fn work(
    engine: &mut SyncEngine,
    device: &mut Device,
    answer: impl FnMut(&HttpRequest) -> HttpResponse,
) -> (Vec<String>, Vec<SyncStepReport>) {
    let mut http = DynamicMockHttp::new(answer);
    let (mut ws, mut blobs) = (MockWs::new(), MemoryBlobStore::new());
    let mut deps = SyncEngineDeps {
        storage: &mut device.world.db,
        http: &mut http,
        ws: &mut ws,
        blob_store: &mut blobs,
        crypto: &PureRustBulkCrypto,
        clock: &FixedClock(NOW_MS),
        rng: &mut TestRng(9),
    };
    let mut reports = Vec::new();
    while engine.scheduler_mut().has_runnable_work(NOW_MS) {
        let now = "2026-04-01T00:00:00.000Z";
        reports.push(engine.step(&mut deps, &mut device.lane, now).unwrap());
        assert!(reports.len() < 10, "{reports:?}");
    }
    let asked = http.requests.into_iter().map(|request| {
        let path = request.url.split_once(".test").unwrap().1;
        path.to_owned()
    });
    (asked.collect(), reports)
}

/// The listing and the head are the only requests, in one go.
#[test]
fn a_listed_removal_is_settled_by_the_head_right_after_the_listing() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    device.relinked(&mut note, Link, OTHER);
    device.relinked(&mut note, Unlink, HOME);
    let mut engine = signed_in();
    engine.request_document_lane_crawl(HOME.to_owned());

    let head = heads_of(&[&note]);
    let listing = json!({
        "results": [{ "laneId": format!("docs:{HOME}"), "page": {
            "items": [],
            "tombstones": [{
                "containerId": HOME, "documentId": note.id,
                "updatedAt": "2026-04-01T00:00:00.000Z",
            }],
            "hasMore": false, "nextWatermark": null,
        }}],
    });
    let (asked, reports) = work(&mut engine, &mut device, |request| {
        if request.url.ends_with("/containers/documents/query") {
            return json_resp(200, &listing);
        }
        head(request)
    });
    assert!(
        reports
            .iter()
            .all(|report| report.lane_succeeded == Some(true))
    );
    assert_eq!(
        asked,
        [
            "/containers/documents/query",
            "/documents/writer-projections/query"
        ]
    );
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
}

/// Without an answer, the lane backs off like every other, and the note stays due.
#[test]
fn a_run_without_an_answer_fails_and_starts_again_soon() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    let mut engine = signed_in();
    engine.request_held_placements(&mut device.world.db);
    let (asked, reports) = work(&mut engine, &mut device, refuses(503));
    assert_eq!(asked.len(), 1);
    assert_eq!(reports[0].lane_succeeded, Some(false));
    let next = engine.scheduler_mut().next_wakeup_ms().unwrap();
    assert!(next > NOW_MS && next < NOW_MS + MINUTE_MS, "{next}");
}
