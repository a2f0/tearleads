#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;

use super::super::containers::{
    RootMembershipSweepEvent, RootMembershipSweepPhase, crawl_container_document_lane,
    crawl_container_parent_lane, transition_root_membership_sweep,
};
use super::{iso_timestamp_is_strictly_newer, parse_iso8601_utc_nanos};
use crate::editing::container_move::{cancel_container_move, move_container};
use crate::sync_root_membership_tests::{
    T0, T1, T2, assert_ctr_lvl, assert_doc_lvl, full_item, open_test_db, seed_ctr, seed_doc,
};
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::TestRng;

#[test]
fn parse_iso8601_validates_calendar_leap_days_signs_and_fractions() {
    assert!(parse_iso8601_utc_nanos("2024-02-29T23:59:59.123456789123Z").is_some());
    assert_eq!(parse_iso8601_utc_nanos("2026-02-29T00:00:00Z"), None);
    assert_eq!(parse_iso8601_utc_nanos("2026-02-31T00:00:00Z"), None);
    assert_eq!(parse_iso8601_utc_nanos("2026-04-31T00:00:00Z"), None);
    assert_eq!(parse_iso8601_utc_nanos("2026-04-01T+1:00:00Z"), None);
    assert_eq!(
        parse_iso8601_utc_nanos("2026-04-01T02:00:01+02:00"),
        parse_iso8601_utc_nanos("2026-04-01T00:00:01.000Z")
    );
    assert!(!iso_timestamp_is_strictly_newer(
        "2026-04-01T00:00:01.000Z",
        "2026-04-01T02:00:01+02:00"
    ));
    assert!(iso_timestamp_is_strictly_newer(
        "2026-04-01T00:00:01.001Z",
        "2026-04-01T00:00:01Z"
    ));
    assert!(iso_timestamp_is_strictly_newer("not-iso-b", "not-iso-a"));
}

#[test]
fn sweep_state_machine_rejects_complete_from_fallback_needed_or_failed() {
    use RootMembershipSweepEvent::Complete;
    use RootMembershipSweepPhase::{Completed, Failed, FallbackNeeded, FallbackRunning};
    assert_eq!(
        transition_root_membership_sweep(FallbackNeeded, Complete),
        FallbackNeeded
    );
    assert_eq!(transition_root_membership_sweep(Failed, Complete), Failed);
    assert_eq!(
        transition_root_membership_sweep(FallbackRunning, Complete),
        Completed
    );
}

#[test]
fn document_lane_unlink_tombstone_recomputes_multi_linked_access() {
    let (_dir, mut db, clock) = open_test_db("root-membership-unlink", 0x55);
    seed_ctr(&mut db, "c-write", None, "write", true, None);
    seed_ctr(&mut db, "c-read", None, "read", true, None);
    seed_doc(&mut db, "documents", "loc-shared", "srv-shared", "write");
    replace_document_container_links(&mut db, "srv-shared", &["c-write", "c-read"], T0).unwrap();
    let unlink_page = json!({
        "results": [{
            "laneId": "docs:c-write",
            "page": { "items": [], "tombstones": [{ "containerId": "c-write", "documentId": "srv-shared", "updatedAt": T2 }], "hasMore": false, "nextWatermark": Value::Null }
        }]
    });
    let mut http_unlink = ScriptedHttp::new(vec![json_resp(200, &unlink_page)]);
    let mut client_unlink = authed_client(&mut http_unlink, &clock);
    let _ = crawl_container_document_lane(
        &mut db,
        &mut client_unlink,
        "c-write",
        "documents",
        None,
        T2,
    )
    .unwrap();
    assert_doc_lvl(&mut db, "documents", "loc-shared", "read");
}

#[test]
fn remote_move_updates_unsynced_move_source_and_cancel_restores_remote_parent() {
    let (_dir, mut db, clock) = open_test_db("root-membership-remote-move-cancel", 0x5d);

    seed_ctr(&mut db, "parent-a", None, "admin", true, None);
    seed_ctr(&mut db, "parent-b", None, "write", true, None);
    seed_ctr(&mut db, "parent-z", None, "read", true, None);
    seed_ctr(&mut db, "moving-f", Some("parent-a"), "admin", false, None);
    seed_ctr(&mut db, "grand-g", Some("moving-f"), "admin", false, None);
    let mut rng = TestRng(0x5d);
    let moved = move_container(&mut db, &mut rng, "moving-f", "parent-b", T0).unwrap();
    assert!(moved.moved && moved.intent_enqueued);

    // Another device moved `moving-f` from `parent-a` to `parent-z` (`read`).
    let mut moved_item = full_item("moving-f", "read", None);
    moved_item["parentId"] = json!("parent-z");
    let parent_z_page = json!({
        "results": [{
            "laneId": "parent:parent-z",
            "page": {
                "items": [moved_item],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": { "id": "moving-f", "updatedAt": T1 }
            }
        }]
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &parent_z_page)]);
    let mut client = authed_client(&mut http, &clock);
    let _ = crawl_container_parent_lane(&mut db, &mut client, Some("parent-z"), "r1", T1).unwrap();

    // Optimistic local move target stays `parent-b`, while `source_container_id`
    // tracks server truth `parent-z` and derived access reflects `parent-z`.
    assert_eq!(
        get_container(&mut db, "moving-f")
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some("parent-b")
    );
    assert_eq!(
        get_local_intent(&mut db, LocalIntentLane::ContainerMove, "moving-f")
            .unwrap()
            .unwrap()
            .source_container_id
            .as_deref(),
        Some("parent-z")
    );
    assert_ctr_lvl(&mut db, "moving-f", "read");
    assert_ctr_lvl(&mut db, "grand-g", "read");

    // Cancelling the local move restores server truth `parent-z`, not stale `parent-a`.
    let cancelled = cancel_container_move(&mut db, "moving-f", T2).unwrap();
    assert!(cancelled.cancelled);
    assert_eq!(cancelled.restored_parent_id.as_deref(), Some("parent-z"));
    assert_eq!(
        get_container(&mut db, "moving-f")
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some("parent-z")
    );
    assert_ctr_lvl(&mut db, "grand-g", "read");
}
