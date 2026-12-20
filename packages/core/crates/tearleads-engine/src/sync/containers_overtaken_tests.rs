//! A listing that was on its way while one of its folders was removed.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::repos::container_restorations::{
    count_container_removals, list_owed_container_restorations,
};
use tearleads_client::repos::containers::{get_container, quarantine_containers_discovery};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, seed_container};

use super::containers::{
    ContainerLanePageStep, ParentLaneBatchEntry, step_container_parent_lanes_batch,
};

const T: &str = "2026-04-01T00:00:00.000Z";

fn device() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    seed_container(&mut db, "ctr-a", "org-1", None, true);
    db
}

fn remove(db: &mut NativeSqliteConnection, id: &str) {
    let _ = quarantine_containers_discovery(db, &[(id, T)]).unwrap();
}

/// One page of the root lane that names `ctr-a`, for a request that the host sent
/// when `removals` were known.
fn read_page(
    db: &mut NativeSqliteConnection,
    entry: &mut ParentLaneBatchEntry,
    removals: i64,
) -> ContainerLanePageStep {
    let page = json!({
        "results": [{
            "laneId": "root",
            "page": {
                "items": [{
                    "id": "ctr-a", "organizationId": "org-1", "parentId": Value::Null,
                    "systemSlot": Value::Null, "metadataDocumentId": "meta-ctr-a",
                    "effectiveAccessLevel": "write", "createdAt": T, "updatedAt": T,
                }],
                "tombstones": [], "hasMore": false,
                "nextWatermark": { "id": "ctr-a", "updatedAt": T },
            },
        }],
    });
    entry.removals_at_request = Some(removals);
    let mut http = DynamicMockHttp::new(|_| json_resp(200, &page));
    let mut client = authed_mock_client(&mut http, &FixedClock(2_000));
    step_container_parent_lanes_batch(db, &mut client, T, std::slice::from_mut(entry))
        .unwrap()
        .remove(0)
        .unwrap()
}

fn root_lane() -> ParentLaneBatchEntry {
    let paused = BTreeSet::new();
    ParentLaneBatchEntry::new(None, "root".to_owned(), None, "rev".to_owned(), paused)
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
    assert!(
        list_owed_container_restorations(&mut db)
            .unwrap()
            .is_empty()
    );
    assert_eq!(position(&mut db), None, "the page is not behind the lane");

    // Asked for again, the same page is from after the removal.
    let known = count_container_removals(&mut db).unwrap();
    let step = read_page(&mut db, &mut entry, known);
    assert!(step.applied && !step.has_more);
    assert!(entry.outcome.owes_restoration);
    assert_eq!(list_owed_container_restorations(&mut db).unwrap().len(), 1);
    assert_eq!(position(&mut db).as_deref(), Some("ctr-a"));
    assert!(get_container(&mut db, "ctr-a").unwrap().is_none());
}

#[test]
fn a_removal_of_another_folder_has_no_page_read_again() {
    let mut db = device();
    seed_container(&mut db, "ctr-b", "org-1", None, true);
    let mut entry = root_lane();
    let known = count_container_removals(&mut db).unwrap();
    remove(&mut db, "ctr-b");
    let step = read_page(&mut db, &mut entry, known);
    assert!(step.applied && !step.has_more);
    assert_eq!(entry.outcome.fenced_container_ids, Vec::<String>::new());
}

/// A server reports a new removal with every answer.
#[test]
fn a_page_is_asked_for_again_three_times_at_most() {
    let mut db = device();
    let mut entry = root_lane();
    let mut pages = 0;
    loop {
        let known = count_container_removals(&mut db).unwrap();
        remove(&mut db, "ctr-a");
        pages += 1;
        assert!(pages < 10, "the crawl does not end");
        if !read_page(&mut db, &mut entry, known).has_more {
            break;
        }
    }
    assert_eq!(pages, 4);
    // The folder stays hidden, and its signed state is read after the last removal.
    assert!(get_container(&mut db, "ctr-a").unwrap().is_none());
    let owed = list_owed_container_restorations(&mut db).unwrap();
    assert_eq!(owed.len(), 1);
    assert_eq!(owed[0].generation, 4);
    assert_eq!(position(&mut db).as_deref(), Some("ctr-a"));
}
