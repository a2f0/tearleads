#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    TombstoneReason, get_container, get_container_tombstone, record_container_tombstone,
};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_core::canonical::StringSet;

use crate::sync::containers::{
    ROOT_MEMBERSHIP_FULL_LANE_ID, ROOT_MEMBERSHIP_LANE_ID, crawl_root_parent_lane_with_membership,
    crawl_root_parent_lane_with_membership_with_fenced_cache,
};
use crate::sync_root_membership_tests::{
    T0, T1, T2, assert_ctr_lvl, crawl_root, full_item, ids_item, open_test_db, paired_resp,
    save_root_wm, seed_ctr, seed_org_root_and_roster,
};
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};

fn nested_ids_item(id: &str, parent_id: &str, level: &str) -> Value {
    let mut item = ids_item(id, level);
    item["parentId"] = json!(parent_id);
    item
}

fn nested_full_item(id: &str, parent_id: &str, level: &str) -> Value {
    let mut item = full_item(id, level, None);
    item["parentId"] = json!(parent_id);
    item
}

#[test]
fn warm_fallback_skips_historical_ancestor_tombstone_preserving_direct_child_across_pages() {
    let (_dir, mut db, clock) = open_test_db("root-membership-historical-tomb", 0x56);

    // Bob previously lost `old-parent` (now fenced & absent), then gained a direct
    // root grant on its child `child-c`.
    let _ = record_container_tombstone(&mut db, "old-parent", TombstoneReason::AccessRevoked, T0)
        .unwrap();
    seed_ctr(&mut db, "child-c", Some("old-parent"), "write", true, None);
    seed_ctr(&mut db, "grand-d", Some("child-c"), "write", false, None);
    save_root_wm(&mut db, "child-c", T0);

    // A new root `new-root` in `idsOnly` triggers `root:membership-full`.
    let pass1 = paired_resp(
        &[
            nested_ids_item("child-c", "old-parent", "write"),
            ids_item("new-root", "read"),
        ],
        false,
        &Value::Null,
    );
    // Page 1 of unwatermarked fallback replays `old-parent`'s historical tombstone
    // while `child-c` appears on page 2.
    let fb_p1 = json!({
        "results": [{
            "laneId": ROOT_MEMBERSHIP_FULL_LANE_ID,
            "page": {
                "items": [full_item("new-root", "read", None)],
                "tombstones": [{
                    "containerId": "old-parent",
                    "parentId": Value::Null,
                    "reason": "access_revoked",
                    "updatedAt": T0
                }],
                "hasMore": true,
                "nextWatermark": { "id": "new-root", "updatedAt": T1 }
            }
        }]
    });
    let fb_p2 = json!({
        "results": [{
            "laneId": ROOT_MEMBERSHIP_FULL_LANE_ID,
            "page": {
                "items": [nested_full_item("child-c", "old-parent", "write")],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": { "id": "child-c", "updatedAt": T1 }
            }
        }]
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &pass1),
        json_resp(200, &fb_p1),
        json_resp(200, &fb_p2),
    ]);
    let _ = crawl_root(&mut db, &mut http, &clock, "r1", T1);

    // `child-c` and `grand-d` stay live and unfenced, and `new-root` is hydrated.
    assert!(get_container(&mut db, "child-c").unwrap().is_some());
    assert!(get_container(&mut db, "grand-d").unwrap().is_some());
    assert!(get_container(&mut db, "new-root").unwrap().is_some());
    assert!(
        get_container_tombstone(&mut db, "child-c")
            .unwrap()
            .is_none()
    );
    assert_ctr_lvl(&mut db, "child-c", "write");
    assert_ctr_lvl(&mut db, "grand-d", "write");

    // Next warm catch-up must NOT trigger another fallback.
    let quiet = paired_resp(
        &[
            nested_ids_item("child-c", "old-parent", "write"),
            ids_item("new-root", "read"),
        ],
        false,
        &Value::Null,
    );
    let mut http2 = ScriptedHttp::new(vec![json_resp(200, &quiet)]);
    let _ = crawl_root(&mut db, &mut http2, &clock, "r2", T2);
    assert_eq!(http2.seen.len(), 1);
}

#[test]
fn same_page_ancestor_tombstone_preserves_newly_granted_child_and_its_subtree() {
    let (_dir, mut db, clock) = open_test_db("root-membership-same-page", 0x57);

    seed_ctr(&mut db, "parent-p", None, "read", true, None);
    seed_ctr(&mut db, "child-c", Some("parent-p"), "read", false, None);
    seed_ctr(&mut db, "grand-d", Some("child-c"), "read", false, None);
    // Already-held directly granted child not republished on `"root"`, only live in `idsPage`.
    seed_ctr(&mut db, "child-live", Some("parent-p"), "write", true, None);
    save_root_wm(&mut db, "parent-p", T0);

    // Round 1: `idsPage` observes live `child-live` AND a missing root (starting
    // `ROOT_MEMBERSHIP_FULL_LANE_ID` fallback!) while `"root"` has `hasMore: true`.
    // Round 2: `"root"` page 2 revokes `parent-p` alongside the fallback page;
    // `child-live` MUST survive `start_fallback()` without getting quarantined!
    let round1 = json!({
        "results": [
            { "laneId": "root", "page": { "items": [], "tombstones": [], "hasMore": true, "nextWatermark": { "id": "parent-p", "updatedAt": T1 } } },
            { "laneId": ROOT_MEMBERSHIP_LANE_ID, "idsPage": { "items": [nested_ids_item("child-c", "parent-p", "write"), nested_ids_item("child-live", "parent-p", "write"), ids_item("missing-root", "read")], "hasMore": false, "nextWatermark": Value::Null } }
        ]
    });
    let round2 = json!({
        "results": [
            {
                "laneId": "root",
                "page": {
                    "items": [nested_full_item("child-c", "parent-p", "write")],
                    "tombstones": [{ "containerId": "parent-p", "parentId": Value::Null, "reason": "access_revoked", "updatedAt": T2 }],
                    "hasMore": false, "nextWatermark": { "id": "child-c", "updatedAt": T2 }
                }
            },
            {
                "laneId": ROOT_MEMBERSHIP_FULL_LANE_ID,
                "page": {
                    "items": [nested_full_item("child-c", "parent-p", "write"), nested_full_item("child-live", "parent-p", "write"), full_item("missing-root", "read", None)],
                    "tombstones": [], "hasMore": false, "nextWatermark": { "id": "missing-root", "updatedAt": T2 }
                }
            }
        ]
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &round1), json_resp(200, &round2)]);
    let _ = crawl_root(&mut db, &mut http, &clock, "r1", T2);

    assert_eq!(http.seen.len(), 2);
    assert!(get_container(&mut db, "parent-p").unwrap().is_none());
    assert!(
        get_container_tombstone(&mut db, "child-live")
            .unwrap()
            .is_none()
    );
    let child = get_container(&mut db, "child-c").unwrap().unwrap();
    assert!(child.root_lane_member && child.effective_access_level == "write");
    assert_ctr_lvl(&mut db, "grand-d", "write");
    assert_ctr_lvl(&mut db, "child-live", "write");
    assert_ctr_lvl(&mut db, "missing-root", "read");
}

#[test]
fn later_root_delta_page_grant_survives_earlier_finished_ids_only_sweep() {
    let (_dir, mut db, clock) = open_test_db("root-membership-delta-merge", 0x58);

    seed_ctr(&mut db, "root-f", None, "read", true, None);
    seed_ctr(&mut db, "sub-new", Some("root-f"), "read", false, None);
    save_root_wm(&mut db, "root-f", T0);

    // Round 1: `root:membership` finishes with only `root-f`, while `"root"` has a 2nd page.
    let round1 = json!({
        "results": [
            {
                "laneId": "root",
                "page": {
                    "items": [full_item("root-f", "read", None)],
                    "tombstones": [],
                    "hasMore": true,
                    "nextWatermark": { "id": "root-f", "updatedAt": T1 }
                }
            },
            {
                "laneId": ROOT_MEMBERSHIP_LANE_ID,
                "idsPage": {
                    "items": [ids_item("root-f", "read")],
                    "hasMore": false,
                    "nextWatermark": Value::Null
                }
            }
        ]
    });
    // Round 2: `"root"` page 2 delivers a mid-crawl direct `"write"` grant on `sub-new`.
    let round2 = json!({
        "results": [{
            "laneId": "root",
            "page": {
                "items": [nested_full_item("sub-new", "root-f", "write")],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": { "id": "sub-new", "updatedAt": T2 }
            }
        }]
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &round1), json_resp(200, &round2)]);
    let _ = crawl_root(&mut db, &mut http, &clock, "r1", T2);

    let sub = get_container(&mut db, "sub-new").unwrap().unwrap();
    assert!(sub.root_lane_member);
    assert_eq!(sub.effective_access_level, "write");
}

#[test]
fn queued_local_move_is_not_reverted_by_ids_only_sweep_or_full_root_page() {
    let (_dir, mut db, clock) = open_test_db("root-membership-pending-move", 0x59);

    seed_ctr(&mut db, "old-parent", None, "admin", true, None);
    seed_ctr(&mut db, "new-parent", None, "write", true, None);
    // Cover pending, denied (403/2FA), and unavailable (404) unsynced move statuses.
    seed_ctr(&mut db, "moving", Some("new-parent"), "admin", true, None);
    seed_ctr(
        &mut db,
        "moving-inh",
        Some("new-parent"),
        "admin",
        false,
        None,
    );
    seed_ctr(
        &mut db,
        "moving-unav",
        Some("new-parent"),
        "admin",
        false,
        None,
    );
    save_root_wm(&mut db, "moving", T0);
    for (iid, sub, status) in [
        ("intent-move-1", "moving", "denied"),
        ("intent-move-2", "moving-inh", "pending"),
        ("intent-move-3", "moving-unav", "unavailable"),
    ] {
        let _ = db
            .exec(&SqlQuery {
                sql: r#"INSERT INTO "local_intents" (
                          id, lane, intent_type, subject_id, target_container_id,
                          source_container_id, replace_linked_containers, sync_status,
                          created_at, updated_at
                        ) VALUES (?1, 'container.move', 'container.move', ?2,
                                  'new-parent', 'old-parent', 0, ?3, ?4, ?4)"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(iid.to_owned()),
                    SqlValue::Text(sub.to_owned()),
                    SqlValue::Text(status.to_owned()),
                    SqlValue::Text(T0.to_owned()),
                ],
            })
            .unwrap();
    }

    // Server still reports `moving.parentId = old-parent` in `idsOnly` -> MUST NOT fallback,
    // and pending/denied/unavailable moves MUST derive from `source_container_id` (`admin`).
    let ids_resp = paired_resp(
        &[
            ids_item("old-parent", "admin"),
            ids_item("new-parent", "write"),
            nested_ids_item("moving", "old-parent", "write"),
        ],
        false,
        &Value::Null,
    );
    let mut http = ScriptedHttp::new(vec![json_resp(200, &ids_resp)]);
    let _ = crawl_root(&mut db, &mut http, &clock, "r1", T1);
    assert_eq!(
        http.seen.len(),
        1,
        "unsynced move must not trigger fallback"
    );
    assert_ctr_lvl(&mut db, "moving-inh", "admin");
    assert_ctr_lvl(&mut db, "moving-unav", "admin");
    assert_eq!(
        get_container(&mut db, "moving")
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some("new-parent")
    );

    // Even a full `"root"` delta item for `moving` must preserve optimistic local `parent_id`.
    let delta_resp = json!({
        "results": [
            {
                "laneId": "root",
                "page": {
                    "items": [nested_full_item("moving", "old-parent", "admin")],
                    "tombstones": [], "hasMore": false, "nextWatermark": { "id": "moving", "updatedAt": T2 }
                }
            },
            {
                "laneId": ROOT_MEMBERSHIP_LANE_ID,
                "idsPage": {
                    "items": [ids_item("old-parent", "write"), ids_item("new-parent", "write"), nested_ids_item("moving", "old-parent", "admin")],
                    "hasMore": false, "nextWatermark": Value::Null
                }
            }
        ]
    });
    let mut http2 = ScriptedHttp::new(vec![json_resp(200, &delta_resp)]);
    let _ = crawl_root(&mut db, &mut http2, &clock, "r2", T2);
    let moved = get_container(&mut db, "moving").unwrap().unwrap();
    assert_eq!(moved.parent_id.as_deref(), Some("new-parent"));
    assert_eq!(moved.effective_access_level, "admin");
}

#[test]
fn unclearable_access_revoked_fence_skips_repeat_fallback_on_next_warm_crawl() {
    let (_dir, mut db, clock) = open_test_db("root-membership-fenced-cache", 0x5a);

    seed_ctr(&mut db, "held-root", None, "read", true, None);
    let _ =
        record_container_tombstone(&mut db, "stuck-revoked", TombstoneReason::AccessRevoked, T0)
            .unwrap();
    save_root_wm(&mut db, "held-root", T0);

    let pass1 = paired_resp(
        &[
            ids_item("held-root", "read"),
            ids_item("stuck-revoked", "write"),
        ],
        false,
        &Value::Null,
    );
    // Fallback returns `stuck-revoked`, which stays fenced until its state is read.
    let fb = json!({
        "results": [{
            "laneId": ROOT_MEMBERSHIP_FULL_LANE_ID,
            "page": {
                "items": [
                    full_item("held-root", "read", None),
                    full_item("stuck-revoked", "write", None),
                ],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": { "id": "stuck-revoked", "updatedAt": T1 }
            }
        }]
    });
    let mut fenced_cache = tearleads_core::canonical::StringMap::new();
    let run_cached = |db: &mut tearleads_sqlite::NativeSqliteConnection,
                      http: &mut ScriptedHttp,
                      cache: &mut tearleads_core::canonical::StringMap<i64>,
                      rev: &str,
                      ts: &str| {
        let mut client = authed_client(http, &clock);
        let _ = crawl_root_parent_lane_with_membership_with_fenced_cache(
            db,
            &mut client,
            &StringSet::new(),
            cache,
            rev,
            ts,
        )
        .unwrap();
    };
    let mut http1 = ScriptedHttp::new(vec![json_resp(200, &pass1), json_resp(200, &fb)]);
    run_cached(&mut db, &mut http1, &mut fenced_cache, "r1", T1);
    assert_eq!(http1.seen.len(), 2);
    assert!(fenced_cache.contains_key("stuck-revoked"));

    // Next quiet warm crawl sees same fence generation -> zero fallback!
    let mut http2 = ScriptedHttp::new(vec![json_resp(200, &pass1)]);
    run_cached(&mut db, &mut http2, &mut fenced_cache, "r2", T2);
    assert_eq!(http2.seen.len(), 1);
}

#[test]
fn paused_org_root_access_change_is_deferred_until_resume() {
    let (_dir, mut db, clock) = open_test_db("root-membership-paused-defer", 0x5b);
    seed_org_root_and_roster(&mut db);

    let full_upgrade = json!({
        "results": [{
            "laneId": "root",
            "page": {
                "items": [full_item("org-root", "admin", None)],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": { "id": "org-root", "updatedAt": T1 }
            }
        }]
    });
    // While org-1 is paused, full root listing defers the access-level write.
    let paused = StringSet::from(["org-1".to_owned()]);
    let mut http1 = ScriptedHttp::new(vec![json_resp(200, &full_upgrade)]);
    {
        let mut client = authed_client(&mut http1, &clock);
        let out = crawl_root_parent_lane_with_membership(&mut db, &mut client, &paused, "r1", T1)
            .unwrap();
        assert_eq!(out.roster_profile_admin_promoted_ids, Vec::<String>::new());
    }
    assert_ctr_lvl(&mut db, "org-root", "read");
    assert_ctr_lvl(&mut db, "roster-ctr", "read");
    assert!(
        get_container_sync_watermark(
            &mut db,
            &ContainerSyncLane::Documents("roster-ctr".to_owned())
        )
        .unwrap()
        .is_some()
    );

    // After resume, warm sweep observes `org-root = admin`, promotes `roster-ctr`, and resets its watermark.
    let warm_resume = paired_resp(&[ids_item("org-root", "admin")], false, &Value::Null);
    let mut http2 = ScriptedHttp::new(vec![json_resp(200, &warm_resume)]);
    let out = crawl_root(&mut db, &mut http2, &clock, "r2", T2);
    assert_eq!(
        out.roster_profile_admin_promoted_ids,
        vec!["roster-ctr".to_owned()]
    );
    assert_ctr_lvl(&mut db, "org-root", "admin");
    assert_ctr_lvl(&mut db, "roster-ctr", "admin");
    assert!(
        get_container_sync_watermark(
            &mut db,
            &ContainerSyncLane::Documents("roster-ctr".to_owned())
        )
        .unwrap()
        .is_none()
    );
}

#[test]
fn native_sweep_protocol_error_returns_err_without_reconciling() {
    let (_dir, mut db, clock) = open_test_db("root-membership-proto-err", 0x5c);

    seed_ctr(&mut db, "root-f", None, "write", true, None);
    seed_ctr(&mut db, "sub-g", Some("root-f"), "write", false, None);
    save_root_wm(&mut db, "root-f", T0);

    // Return a self-parenting item on `ROOT_MEMBERSHIP_LANE_ID` so the batch decode
    // succeeds, `"root"` succeeds, and the auxiliary sweep fails with `SyncError::Protocol`.
    let bad_sweep = paired_resp(
        &[nested_ids_item("bad-self", "bad-self", "read")],
        false,
        &Value::Null,
    );
    let mut http = ScriptedHttp::new(vec![json_resp(200, &bad_sweep)]);
    let mut client = authed_client(&mut http, &clock);
    let err =
        crawl_root_parent_lane_with_membership(&mut db, &mut client, &StringSet::new(), "r1", T1)
            .unwrap_err();
    assert!(matches!(err, crate::sync::SyncError::Protocol(_)));
    assert_ctr_lvl(&mut db, "root-f", "write");
    assert_ctr_lvl(&mut db, "sub-g", "write");
}
