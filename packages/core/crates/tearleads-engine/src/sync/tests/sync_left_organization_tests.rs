//! A folder that left an organization, as when a purged one was recovered into
//! a new one. The old organization can still replay its listing, and the folder's
//! old signed state with it, so neither may show the folder there again.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::containers::{
    TombstoneReason, get_container, is_container_binding_superseded, record_container_tombstone,
    record_superseded_container_binding, upsert_container,
};
use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::sync_root_membership_tests::{
    T0, T1, crawl_root, full_item, ids_item, open_test_db, paired_resp, save_root_wm, seed_ctr,
};
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::sync::containers::{
    ParentLaneBatchEntry, ROOT_MEMBERSHIP_FULL_LANE_ID, crawl_container_parent_lane,
    crawl_root_parent_lane_with_membership_with_fenced_cache, step_container_parent_lanes_batch,
};
use crate::sync::remote_reset::{
    RemoteResetInput, RemoteResetReplacement, clear_remote_sync_state,
};
use crate::sync::{ServedProjectionRef, check_known_organization};
use crate::test_support::{TestRng, seed_container};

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

/// It would lock the user out of all their folders for good.
#[test]
fn an_organization_that_was_left_replaces_none() {
    let (_dir, mut db, _clock) = open_test_db("left-organization-itself", 0x67);
    seed_ctr(&mut db, "held", None, "read", true, None);
    record_superseded_container_binding(&mut db, "org-0", "org-0", T0).unwrap();
    record_superseded_container_binding(&mut db, "left-root", "org-2", T0).unwrap();
    for (organization, root) in [
        ("org-1", "new-root"),
        ("org-0", "new-root"),
        ("org-2", "left-root"),
    ] {
        let input = RemoteResetInput {
            organization_id: "org-1".to_owned(),
            replacement: Some(RemoteResetReplacement {
                organization_id: organization.to_owned(),
                root_container_id: root.to_owned(),
                id_derivation_secret: Zeroizing::new([0x55; 32]),
            }),
        };

        let refused = clear_remote_sync_state(&mut db, &mut TestRng(83), &input, T1).unwrap_err();

        assert!(
            refused.to_string().contains("that was left"),
            "{organization}"
        );
        assert!(!is_container_binding_superseded(&mut db, "held", "org-1").unwrap());
        assert_eq!(organization_of(&mut db, "held").as_deref(), Some("org-1"));
    }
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

// The folder is held where it went. The old row beside it neither costs a full
// listing nor changes what the user may do in the folder.
#[test]
fn a_replayed_row_changes_nothing_about_the_folder_in_its_new_organization() {
    let (_dir, mut db, clock) = open_test_db("left-organization-held", 0x64);
    seed_container(&mut db, "moved", "org-2", None, true);
    let mut moved = get_container(&mut db, "moved").unwrap().unwrap();
    "read".clone_into(&mut moved.effective_access_level);
    upsert_container(&mut db, &moved).unwrap();
    save_root_wm(&mut db, "moved", T0);
    record_superseded_container_binding(&mut db, "moved", "org-1", T0).unwrap();

    let rows = [
        listed_by("org-2", ids_item("moved", "read")),
        ids_item("moved", "admin"),
    ];
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &paired_resp(&rows, false, &Value::Null)),
        json_resp(
            200,
            &full_page(&[listed_by("org-2", full_item("moved", "read", None))]),
        ),
    ]);
    let _ = crawl_root(&mut db, &mut http, &clock, "r1", T1);

    assert_eq!(http.seen.len(), 1);
    let held = get_container(&mut db, "moved").unwrap().unwrap();
    assert_eq!(held.organization_id, "org-2");
    assert_eq!(held.effective_access_level, "read");
}

// The user lost the folder in its new organization and got it back. The old row
// came first, and must not count as the attempt to show the folder.
#[test]
fn a_replayed_row_does_not_keep_the_folder_from_coming_back() {
    let (_dir, mut db, clock) = open_test_db("left-organization-back", 0x65);
    seed_ctr(&mut db, "held", None, "read", true, None);
    save_root_wm(&mut db, "held", T0);
    record_superseded_container_binding(&mut db, "moved", "org-1", T0).unwrap();
    let _ =
        record_container_tombstone(&mut db, "moved", TombstoneReason::AccessRevoked, T0).unwrap();

    let mut attempted = StringMap::new();
    let mut crawl = |db: &mut NativeSqliteConnection, answers: &[Value], revision: &str| {
        let answers = answers.iter().map(|body| json_resp(200, body)).collect();
        let mut http = ScriptedHttp::new(answers);
        let mut client = authed_client(&mut http, &clock);
        let out = crawl_root_parent_lane_with_membership_with_fenced_cache(
            db,
            &mut client,
            &StringSet::new(),
            &mut attempted,
            revision,
            T1,
        )
        .unwrap();
        drop(client);
        (out, http.seen.len())
    };
    let replayed = root_page(&[full_item("moved", "admin", None)]);
    let (out, _) = crawl(&mut db, &[replayed], "r1");
    assert!(!out.owes_restoration);

    let returned = [
        paired_resp(
            &[
                ids_item("held", "read"),
                listed_by("org-2", ids_item("moved", "read")),
            ],
            false,
            &Value::Null,
        ),
        full_page(&[
            full_item("held", "read", None),
            listed_by("org-2", full_item("moved", "read", None)),
        ]),
    ];
    let (out, requests) = crawl(&mut db, &returned, "r2");
    assert_eq!(requests, 2);
    assert!(out.owes_restoration);
}

// A page with a folder that was removed while the page was on its way is asked
// for again. An old row is no reason for that.
#[test]
fn a_replayed_row_does_not_have_the_page_asked_for_again() {
    let (_dir, mut db, clock) = open_test_db("left-organization-late", 0x66);
    record_superseded_container_binding(&mut db, "moved", "org-1", T0).unwrap();
    let _ =
        record_container_tombstone(&mut db, "moved", TombstoneReason::AccessRevoked, T0).unwrap();

    let mut ask = |row: Value| {
        let page = json!({ "results": [root_page(&[row])["results"][0]] });
        let mut http = ScriptedHttp::new(vec![json_resp(200, &page)]);
        let mut client = authed_client(&mut http, &clock);
        let mut entries = [ParentLaneBatchEntry::new(
            None,
            "root".to_owned(),
            None,
            "r1".to_owned(),
            StringSet::new(),
        )];
        entries[0].removals_at_request = Some(0);
        let steps =
            step_container_parent_lanes_batch(&mut db, &mut client, T1, &mut entries).unwrap();
        steps.into_iter().next().unwrap().unwrap().has_more
    };
    assert!(!ask(full_item("moved", "admin", None)));
    assert!(ask(listed_by("org-2", full_item("moved", "admin", None))));
}

// Losing a folder hides the ones in it, except those that are still listed at the
// top. An old row does not make the folder one of those.
#[test]
fn a_replayed_row_does_not_keep_the_folder_when_the_one_around_it_is_lost() {
    for (listed_at_top_by, is_kept) in [("org-1", false), ("org-2", true)] {
        let (_dir, mut db, clock) = open_test_db(listed_at_top_by, 0x67);
        seed_container(&mut db, "around", "org-2", None, true);
        seed_container(&mut db, "moved", "org-2", Some("around"), false);
        save_root_wm(&mut db, "around", T0);
        record_superseded_container_binding(&mut db, "moved", "org-1", T0).unwrap();

        let mut page = paired_resp(
            &[listed_by(listed_at_top_by, ids_item("moved", "read"))],
            false,
            &Value::Null,
        );
        page["results"][0]["page"]["tombstones"] = json!([{
            "containerId": "around",
            "parentId": Value::Null,
            "reason": "access_revoked",
            "updatedAt": T1,
        }]);
        let mut http = ScriptedHttp::new(vec![
            json_resp(200, &page),
            json_resp(
                200,
                &full_page(&[listed_by("org-2", full_item("moved", "read", None))]),
            ),
        ]);
        let _ = crawl_root(&mut db, &mut http, &clock, "r1", T1);

        assert_eq!(organization_of(&mut db, "around"), None);
        assert_eq!(
            organization_of(&mut db, "moved").is_some(),
            is_kept,
            "{listed_at_top_by}"
        );
    }
}

// A child folder comes on the page of its parent, which is crawled by itself.
#[test]
fn a_replayed_child_folder_is_not_shown() {
    let (_dir, mut db, clock) = open_test_db("left-organization-child", 0x68);
    seed_ctr(&mut db, "held", None, "read", true, None);
    record_superseded_container_binding(&mut db, "moved", "org-1", T0).unwrap();

    let mut child = full_item("moved", "admin", None);
    child["parentId"] = json!("held");
    let mut new_child = full_item("new", "admin", None);
    new_child["parentId"] = json!("held");
    let mut page = root_page(&[child, new_child])["results"][0].clone();
    page["laneId"] = json!("parent:held");
    let mut http = ScriptedHttp::new(vec![json_resp(200, &json!({ "results": [page] }))]);
    let mut client = authed_client(&mut http, &clock);
    let out = crawl_container_parent_lane(&mut db, &mut client, Some("held"), "r1", T1).unwrap();

    assert_eq!(out.hydrated_container_ids, ["new"]);
    assert_eq!(organization_of(&mut db, "moved"), None);
}

/// What this device verified before the folder left is no reason to accept it again.
#[test]
fn the_old_signed_state_of_the_folder_is_refused() {
    let (_dir, mut db, _clock) = open_test_db("left-organization-signed", 0x69);
    let verified = AccessManifestCheckpoint {
        object_kind: "container".to_owned(),
        organization_id: "org-1".to_owned(),
        object_id: "moved".to_owned(),
        epoch: 1,
        manifest_hash: "hash-1".to_owned(),
        updated_at: T0.to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(&mut db, &verified).unwrap();
    let folder = json!({ "path": [{ "state": {
        "containerId": "moved", "organizationId": "org-1" } }] });
    let note = json!({
        "documentManifest": { "state": { "documentId": "note", "organizationId": "org-1" } },
        "authorizingContainerPaths": [folder],
    });
    for served in [&folder, &note] {
        check_known_organization(&mut db, ServedProjectionRef::from_wire(served)).unwrap();
    }

    record_superseded_container_binding(&mut db, "moved", "org-1", T1).unwrap();

    for served in [&folder, &note] {
        let refused =
            check_known_organization(&mut db, ServedProjectionRef::from_wire(served)).unwrap_err();
        assert!(refused.to_string().contains("under another organization"));
    }
}
