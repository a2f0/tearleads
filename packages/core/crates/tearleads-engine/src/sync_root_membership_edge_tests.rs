#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::{
    TombstoneReason, get_container, get_container_tombstone, record_container_tombstone,
};

use crate::sync::containers::{ROOT_MEMBERSHIP_FULL_LANE_ID, ROOT_MEMBERSHIP_LANE_ID};
use crate::sync_root_membership_tests::{
    T0, T1, T2, assert_ctr_lvl, crawl_root, full_item, ids_item, paired_resp, save_root_wm,
    seed_ctr,
};
use crate::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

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
    let dir = TempTestDir::new("root-membership-historical-tomb");
    let mut db = open_chacha_db(&dir, "hist.db", 0x56);
    let clock = FixedClock(1_765_000_000_000);

    // Bob previously lost `old-parent` (now fenced & absent), then gained a direct
    // root grant on its child `child-c` (with no `restorationId`).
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
    let dir = TempTestDir::new("root-membership-same-page");
    let mut db = open_chacha_db(&dir, "same.db", 0x57);
    let clock = FixedClock(1_765_000_000_000);

    seed_ctr(&mut db, "parent-p", None, "read", true, None);
    seed_ctr(&mut db, "child-c", Some("parent-p"), "read", false, None);
    seed_ctr(&mut db, "grand-d", Some("child-c"), "read", false, None);
    save_root_wm(&mut db, "parent-p", T0);

    // Watermarked `"root"` revokes `parent-p` while granting direct `"write"` on `child-c`.
    let resp = json!({
        "results": [
            {
                "laneId": "root",
                "page": {
                    "items": [nested_full_item("child-c", "parent-p", "write")],
                    "tombstones": [{
                        "containerId": "parent-p",
                        "parentId": Value::Null,
                        "reason": "access_revoked",
                        "updatedAt": T1
                    }],
                    "hasMore": false,
                    "nextWatermark": { "id": "child-c", "updatedAt": T1 }
                }
            },
            {
                "laneId": ROOT_MEMBERSHIP_LANE_ID,
                "idsPage": {
                    "items": [nested_ids_item("child-c", "parent-p", "write")],
                    "hasMore": false,
                    "nextWatermark": Value::Null
                }
            }
        ]
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &resp)]);
    let _ = crawl_root(&mut db, &mut http, &clock, "r1", T1);

    assert!(get_container(&mut db, "parent-p").unwrap().is_none());
    let child = get_container(&mut db, "child-c").unwrap().unwrap();
    assert!(child.root_lane_member);
    assert_eq!(child.effective_access_level, "write");
    assert_ctr_lvl(&mut db, "grand-d", "write");
}

#[test]
fn later_root_delta_page_grant_survives_earlier_finished_ids_only_sweep() {
    let dir = TempTestDir::new("root-membership-delta-merge");
    let mut db = open_chacha_db(&dir, "delta.db", 0x58);
    let clock = FixedClock(1_765_000_000_000);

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
