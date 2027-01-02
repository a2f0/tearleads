//! A listing that was on its way while a folder in it lost its false role.
#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::refuted_container_roles::list_parents_seeking_refuted_roles;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, get_container_sync_watermark,
    save_container_sync_watermark,
};
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use crate::auth::derive_system_container_id;
use crate::editing::{EnsureSystemContainerInput, ensure_system_container};
use crate::sync::containers::{ParentLaneBatchEntry, step_container_parent_lanes_batch};
use crate::sync::containers_wire::SyncWatermarkWire;
use crate::sync::refuted_roles_tests::{LATER, NOW, ROLE, open_db, read_head_of};
use crate::sync::tests::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TestRng, seed_container};

const LANE: &str = "parent:root";

fn lane_key() -> ContainerSyncLane {
    ContainerSyncLane::Parent(Some("root".to_owned()))
}

/// The folder that really has the role. The id of a system folder can be predicted.
fn real() -> String {
    derive_system_container_id("root", ROLE)
}

/// A device that has listed the root to its end, and took `looks-real` for `real()`.
fn listed_device() -> NativeSqliteConnection {
    let mut db = open_db();
    seed_container(&mut db, &real(), "org-1", Some("root"), true);
    let mark = ContainerSyncWatermark {
        watermark_updated_at: NOW.to_owned(),
        watermark_id: real(),
        updated_at: NOW.to_owned(),
    };
    let _ = save_container_sync_watermark(&mut db, &lane_key(), &mark, Some(NOW)).unwrap();
    db
}

/// A listing of the root as this device asks for it now.
fn ask(db: &mut NativeSqliteConnection) -> ParentLaneBatchEntry {
    let held = get_container_sync_watermark(db, &lane_key()).unwrap();
    let after = held.map(|mark| SyncWatermarkWire {
        id: mark.watermark_id,
        updated_at: mark.watermark_updated_at,
    });
    let parent = Some("root".to_owned());
    ParentLaneBatchEntry::new(
        parent,
        LANE.to_owned(),
        after,
        "rev".to_owned(),
        StringSet::new(),
    )
}

/// Takes in the answer to `asked`: `listed` folders, up to `mark`.
fn answer(
    db: &mut NativeSqliteConnection,
    asked: &mut ParentLaneBatchEntry,
    listed: &[(&str, Option<&str>)],
    mark: Option<&str>,
) {
    let items: Vec<Value> = listed
        .iter()
        .map(|(id, slot)| {
            json!({
                "id": id, "organizationId": "org-1", "parentId": "root", "systemSlot": slot,
                "metadataDocumentId": format!("meta-{id}"), "effectiveAccessLevel": "write",
                "createdAt": NOW, "updatedAt": NOW,
            })
        })
        .collect();
    let mark = mark.map_or(Value::Null, |id| json!({ "id": id, "updatedAt": LATER }));
    let page = json!({ "results": [{
        "laneId": LANE,
        "page": {
            "items": items, "tombstones": [], "hasMore": false, "nextWatermark": mark,
        },
    }] });
    let mut http = DynamicMockHttp::new(|_| json_resp(200, &page));
    let mut client = authed_mock_client(&mut http, &FixedClock(2_000));
    let mut steps =
        step_container_parent_lanes_batch(db, &mut client, LATER, std::slice::from_mut(asked))
            .unwrap();
    assert!(!steps.remove(0).unwrap().has_more);
}

/// Looks the system folder up as the app does, and returns what it finds.
fn look_up(db: &mut NativeSqliteConnection) -> Result<String, String> {
    let input = EnsureSystemContainerInput {
        local_copy_id: None,
        organization_id: "org-1",
        parent_id: "root",
        system_slot: ROLE,
        name: "Contacts",
        icon: None,
        defer_remote_sync: false,
        promote_local_only: false,
        await_parent_listing: false,
        runtime_seed: "seed",
        user_id: None,
        now_iso: LATER,
    };
    ensure_system_container(db, &mut TestRng(3), &input, None)
        .map(|found| found.container.id)
        .map_err(|err| err.to_string())
}

/// The answer only holds what is new since the old position, so it does not name `real()`.
#[test]
fn a_listing_from_before_the_role_was_lost_does_not_end_the_search_for_its_owner() {
    let real = real();
    for (listed, mark) in [
        (&[][..], None),
        (&[][..], Some(real.as_str())),
        (&[("new", None)][..], Some("new")),
    ] {
        let mut db = listed_device();
        let mut on_its_way = ask(&mut db);
        read_head_of(&mut db, "looks-real", None);
        answer(&mut db, &mut on_its_way, listed, mark);

        let seeking = list_parents_seeking_refuted_roles(&mut db).unwrap();
        assert_eq!(seeking, ["root"], "after a listing up to {mark:?}");
        let mut next = ask(&mut db);
        assert!(next.watermark.is_none(), "the next listing is a full one");

        let folders = [("looks-real", None), (real.as_str(), Some(ROLE))];
        answer(&mut db, &mut next, &folders, Some(&real));
        read_head_of(&mut db, &real, Some(ROLE));
        assert_eq!(look_up(&mut db).as_deref(), Ok(real.as_str()));
    }
}

/// A listing that was asked for afterwards is stored as always.
#[test]
fn a_listing_from_after_the_role_was_lost_ends_the_search() {
    let mut db = listed_device();
    read_head_of(&mut db, "looks-real", None);
    let mut asked = ask(&mut db);
    assert!(asked.watermark.is_none());
    answer(
        &mut db,
        &mut asked,
        &[("looks-real", None)],
        Some("looks-real"),
    );

    let seeking = list_parents_seeking_refuted_roles(&mut db).unwrap();
    assert_eq!(seeking, Vec::<String>::new());
    assert_eq!(ask(&mut db).watermark.unwrap().id, "looks-real");
}
