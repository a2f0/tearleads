//! A listing that was on its way while one of its folders was removed.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::container_restorations::{
    count_container_removals, list_owed_container_restorations,
};
use tearleads_client::repos::containers::{get_container, quarantine_containers_discovery};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::tests::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, seed_container};

use crate::sync::containers::step_container_parent_lanes_batch;

use super::{ContainerLanePageStep, ParentLaneBatchEntry};

const T: &str = "2026-04-01T00:00:00.000Z";

fn device() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    seed_container(&mut db, "ctr-a", "org-1", None, true);
    db
}

fn remove(db: &mut NativeSqliteConnection, id: &str) {
    // Also one that is hidden already: every report counts.
    let _ = quarantine_containers_discovery(db, &[(id, T)]).unwrap();
}

/// The server's answer to a request of the root lane: `ctr-a` and `ctr-b` on the
/// first page, and `ctr-c` on the second.
fn answer(after: Option<&str>) -> Value {
    let (ids, has_more): (&[&str], bool) = match after {
        None => (&["ctr-a", "ctr-b"], true),
        Some("ctr-b") => (&["ctr-c"], false),
        Some(_) => (&[], false),
    };
    let items: Vec<Value> = ids
        .iter()
        .map(|id| {
            json!({
                "id": id, "organizationId": "org-1", "parentId": Value::Null,
                "systemSlot": Value::Null, "metadataDocumentId": format!("meta-{id}"),
                "effectiveAccessLevel": "write", "createdAt": T, "updatedAt": T,
            })
        })
        .collect();
    let next = ids
        .last()
        .map_or(Value::Null, |id| json!({ "id": id, "updatedAt": T }));
    json!({
        "results": [{
            "laneId": "root",
            "page": {
                "items": items, "tombstones": [], "hasMore": has_more, "nextWatermark": next,
            },
        }],
    })
}

/// Takes in the answer to a request that the host sent when `removals` were known.
fn read_page(
    db: &mut NativeSqliteConnection,
    entry: &mut ParentLaneBatchEntry,
    removals: i64,
) -> ContainerLanePageStep {
    let page = answer(entry.watermark.as_ref().map(|after| after.id.as_str()));
    entry.removals_at_request = Some(removals);
    let mut http = DynamicMockHttp::new(|_| json_resp(200, &page));
    let mut client = authed_mock_client(&mut http, &FixedClock(2_000));
    let step = step_container_parent_lanes_batch(db, &mut client, T, std::slice::from_mut(entry))
        .unwrap()
        .remove(0)
        .unwrap();
    entry.watermark.clone_from(&step.next_watermark);
    step
}

/// Reads the lane to its end, with `meanwhile` while each answer is on its way.
/// Returns how many pages that took.
fn crawl(
    db: &mut NativeSqliteConnection,
    entry: &mut ParentLaneBatchEntry,
    meanwhile: impl Fn(&mut NativeSqliteConnection),
) -> usize {
    for pages in 1..20 {
        let known = count_container_removals(db).unwrap();
        meanwhile(db);
        if !read_page(db, entry, known).has_more {
            return pages;
        }
    }
    panic!("the crawl does not end");
}

fn root_lane() -> ParentLaneBatchEntry {
    let paused = StringSet::new();
    ParentLaneBatchEntry::new(None, "root".to_owned(), None, "rev".to_owned(), paused)
}

/// The folders whose signed state is to be read, and after which removal.
fn asked_for(db: &mut NativeSqliteConnection) -> Vec<(String, i64)> {
    let owed = list_owed_container_restorations(db).unwrap();
    owed.into_iter()
        .map(|owed| (owed.container_id, owed.generation))
        .collect()
}

fn position(db: &mut NativeSqliteConnection) -> Option<String> {
    let lane = ContainerSyncLane::Parent(None);
    let held = get_container_sync_watermark(db, &lane).unwrap();
    held.map(|it| it.watermark_id)
}

#[test]
fn a_listing_from_before_the_removal_asks_for_no_read_of_the_folder() {
    let mut db = device();
    let mut entry = root_lane();
    let known = count_container_removals(&mut db).unwrap();
    remove(&mut db, "ctr-a");

    let step = read_page(&mut db, &mut entry, known);
    assert!(step.has_more && step.next_watermark.is_none());
    assert!(!entry.outcome.owes_restoration);
    assert_eq!(asked_for(&mut db), []);
    assert_eq!(position(&mut db), None, "the page is not behind the lane");

    // Asked for again, the same page is from after the removal.
    assert_eq!(crawl(&mut db, &mut entry, |_| ()), 2);
    assert!(entry.outcome.owes_restoration);
    assert_eq!(asked_for(&mut db), [("ctr-a".to_owned(), 1)]);
    assert_eq!(position(&mut db).as_deref(), Some("ctr-c"));
    assert!(get_container(&mut db, "ctr-a").unwrap().is_none());
}

#[test]
fn a_removal_of_another_folder_has_no_page_read_again() {
    let mut db = device();
    let mut entry = root_lane();
    let pages = crawl(&mut db, &mut entry, |db| remove(db, "ctr-z"));
    assert_eq!(pages, 2);
    assert_eq!(entry.outcome.fenced_container_ids, Vec::<String>::new());
    assert_eq!(position(&mut db).as_deref(), Some("ctr-c"));
}

/// A server reports a new removal of `ctr-a` with every answer.
#[test]
fn after_three_repeats_the_crawl_goes_on_without_the_removed_folder() {
    let mut db = device();
    let mut entry = root_lane();
    // The first page four times, and the second.
    let pages = crawl(&mut db, &mut entry, |db| remove(db, "ctr-a"));
    assert_eq!(pages, 5);
    // The other folders are there, also that of the later page.
    assert_eq!(entry.outcome.hydrated_container_ids, ["ctr-b", "ctr-c"]);
    for shown in ["ctr-b", "ctr-c"] {
        assert!(get_container(&mut db, shown).unwrap().is_some(), "{shown}");
    }
    // Nothing is noted about the removed one, and the next crawl starts before it. A
    // full root listing has no position, so the folder must not count as asked for.
    assert_eq!(entry.outcome.fenced_container_ids, Vec::<String>::new());
    assert!(!entry.outcome.owes_restoration);
    assert!(get_container(&mut db, "ctr-a").unwrap().is_none());
    assert_eq!(asked_for(&mut db), []);
    assert_eq!(position(&mut db), None);

    let mut next = root_lane();
    assert_eq!(crawl(&mut db, &mut next, |_| ()), 2);
    assert!(next.outcome.owes_restoration);
    assert_eq!(asked_for(&mut db), [("ctr-a".to_owned(), 5)]);
    assert_eq!(position(&mut db).as_deref(), Some("ctr-c"));
}
