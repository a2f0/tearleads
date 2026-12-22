//! A folder that left an organization, as when a purged one was recovered into
//! a new one. The old organization can still replay its listing, and the folder's
//! old signed state with it, so neither may show the folder there again.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::{
    TombstoneReason, get_container, record_container_tombstone, record_superseded_container_binding,
};
use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::containers::ROOT_MEMBERSHIP_FULL_LANE_ID;
use crate::sync_root_membership_tests::{
    T0, T1, crawl_root, full_item, ids_item, open_test_db, paired_resp, save_root_wm, seed_ctr,
};
use crate::sync_transport_tests::{ScriptedHttp, json_resp};

/// The listing row of a root folder, as `organization_id` serves it.
fn listed_by(organization_id: &str, mut row: Value) -> Value {
    row["organizationId"] = json!(organization_id);
    row
}

fn root_page(items: &[Value]) -> Value {
    json!({
        "results": [
            {
                "laneId": "root",
                "page": {
                    "items": items,
                    "tombstones": [],
                    "hasMore": false,
                    "nextWatermark": { "id": "moved", "updatedAt": T1 },
                },
            },
            {
                "laneId": "root:membership",
                "idsPage": { "items": [], "hasMore": false, "nextWatermark": Value::Null },
            },
        ]
    })
}

fn full_page(items: &[Value]) -> Value {
    json!({
        "results": [{
            "laneId": ROOT_MEMBERSHIP_FULL_LANE_ID,
            "page": {
                "items": items,
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": Value::Null,
            },
        }]
    })
}

fn organization_of(db: &mut NativeSqliteConnection, id: &str) -> Option<String> {
    get_container(db, id)
        .unwrap()
        .map(|held| held.organization_id)
}

#[test]
fn an_organization_that_a_folder_left_cannot_list_it_again() {
    let (_dir, mut db, clock) = open_test_db("left-organization-listing", 0x61);
    seed_ctr(&mut db, "held", None, "read", true, None);
    save_root_wm(&mut db, "held", T0);
    record_superseded_container_binding(&mut db, "moved", "org-1", T0).unwrap();
    record_superseded_container_binding(&mut db, "removed", "org-1", T0).unwrap();
    let _ =
        record_container_tombstone(&mut db, "removed", TombstoneReason::AccessRevoked, T0).unwrap();

    let replayed = root_page(&[
        full_item("moved", "admin", None),
        full_item("removed", "admin", None),
    ]);
    let mut http = ScriptedHttp::new(vec![json_resp(200, &replayed)]);
    let out = crawl_root(&mut db, &mut http, &clock, "r1", T1);

    assert_eq!(organization_of(&mut db, "moved"), None);
    assert_eq!(organization_of(&mut db, "removed"), None);
    let nothing: [String; 0] = [];
    assert_eq!(out.hydrated_container_ids, nothing);
    // The old signed state would agree with the listing, so nobody asks for it.
    assert!(!out.owes_restoration);
    assert_eq!(
        list_owed_document_lane_containers(&mut db).unwrap(),
        nothing
    );
}

#[test]
fn another_organization_can_list_the_folder() {
    let (_dir, mut db, clock) = open_test_db("left-organization-elsewhere", 0x62);
    seed_ctr(&mut db, "held", None, "read", true, None);
    save_root_wm(&mut db, "held", T0);
    record_superseded_container_binding(&mut db, "moved", "org-1", T0).unwrap();

    let listed = root_page(&[listed_by("org-2", full_item("moved", "admin", None))]);
    let mut http = ScriptedHttp::new(vec![json_resp(200, &listed)]);
    let out = crawl_root(&mut db, &mut http, &clock, "r1", T1);

    assert_eq!(out.hydrated_container_ids, ["moved"]);
    assert_eq!(organization_of(&mut db, "moved").as_deref(), Some("org-2"));
}

// A root folder that this device does not hold makes it list every root folder in
// full. For a folder that is never shown, that would happen on every pass.
#[test]
fn a_replayed_root_folder_does_not_cost_a_full_listing() {
    let (_dir, mut db, clock) = open_test_db("left-organization-sweep", 0x63);
    seed_ctr(&mut db, "held", None, "read", true, None);
    save_root_wm(&mut db, "held", T0);
    record_superseded_container_binding(&mut db, "moved", "org-1", T0).unwrap();
    let held = ids_item("held", "read");

    let replayed = paired_resp(
        &[held.clone(), ids_item("moved", "admin")],
        false,
        &Value::Null,
    );
    for revision in ["r1", "r2"] {
        let mut http = ScriptedHttp::new(vec![
            json_resp(200, &replayed),
            json_resp(200, &full_page(&[full_item("held", "read", None)])),
        ]);
        let _ = crawl_root(&mut db, &mut http, &clock, revision, T1);
        assert_eq!(http.seen.len(), 1, "{revision}");
    }

    let moved = listed_by("org-2", ids_item("moved", "admin"));
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &paired_resp(&[held, moved], false, &Value::Null)),
        json_resp(
            200,
            &full_page(&[
                full_item("held", "read", None),
                listed_by("org-2", full_item("moved", "admin", None)),
            ]),
        ),
    ]);
    let _ = crawl_root(&mut db, &mut http, &clock, "r3", T1);
    assert_eq!(http.seen.len(), 2);
    assert_eq!(organization_of(&mut db, "moved").as_deref(), Some("org-2"));
}
