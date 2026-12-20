//! A removed folder comes back by its signed state, and by nothing else.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::{BTreeMap, BTreeSet};

use serde_json::json;
use tearleads_client::repos::containers::{
    get_container, get_container_tombstone, quarantine_containers_discovery,
};
use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_core::canonical::StringMap;

use crate::sync_container_stale_projection_helpers::{NOW, World};
use crate::sync_container_test_helpers::signer_keys_for;
use crate::sync_transport_tests::json_resp;
use crate::test_support::seed_container;

use super::step_container_restore_fixtures::{Answer, Device, PARENT, Shared, folder_answer};
use crate::sync::containers_types::ContainerSummaryWire;
use crate::sync::step_projection_checkpoints::accept_container_projection;

fn answers(of: &[(&str, Answer)]) -> BTreeMap<String, Answer> {
    of.iter()
        .map(|(id, answer)| ((*id).to_owned(), answer.clone()))
        .collect()
}

#[test]
fn a_folder_comes_back_at_the_level_that_its_signed_state_gives() {
    let mut shared = Shared::new();
    let folder = shared.share(&shared.private("ctr-a"), "read");
    shared.remove_and_list(&["ctr-a"]);
    let found = answers(&[("ctr-a", Ok(folder))]);
    let device = &mut shared.device;

    let run = device.run(|request| folder_answer(&found, request));
    assert_eq!(run.folders_asked(), [["ctr-a"]]);
    assert_eq!(run.requests.len(), 1);
    assert!(run.shown() && !run.turned_down());
    assert_eq!(run.outcome.retry, None);
    // The listing said "admin".
    let shown = get_container(&mut device.db, "ctr-a").unwrap().unwrap();
    assert_eq!(shown.effective_access_level, "read");
    assert!(shown.root_lane_member);
    let fence = get_container_tombstone(&mut device.db, "ctr-a").unwrap();
    assert!(fence.unwrap().cleared);
    // Its notes and its folders are listed next.
    assert_eq!(run.outcome.listed.hydrated_container_ids, ["ctr-a"]);
    assert_eq!(run.outcome.listed.child_crawl_container_ids, ["ctr-a"]);
    let owed = list_owed_document_lane_containers(&mut device.db).unwrap();
    assert_eq!(owed, ["ctr-a"]);

    let again = device.run(|_| panic!("nothing is owed"));
    assert!(again.requests.is_empty());
}

#[test]
fn a_removed_folder_that_no_listing_names_costs_no_request() {
    let mut shared = Shared::new();
    let ids: Vec<String> = (0..500).map(|n| format!("ctr-{n:03}")).collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    shared.device.remove(&ids);
    let run = shared.device.run(|_| panic!("nothing is owed"));
    assert!(run.requests.is_empty());
    assert!(!run.outcome.more_owed);
}

/// The state is signed and current, but it gives no access or is about something
/// else than what was listed.
#[test]
fn a_state_that_does_not_bear_the_listing_out_shows_nothing() {
    type Relist = fn(ContainerSummaryWire) -> ContainerSummaryWire;
    let private = |shared: &Shared| shared.private("ctr-a");
    let readable = |shared: &Shared| shared.share(&shared.private("ctr-a"), "admin");
    let same: Relist = |row| row;
    let elsewhere: Relist = |row| ContainerSummaryWire {
        parent_id: Some("ctr-elsewhere".to_owned()),
        ..row
    };
    let top_level: Relist = |row| ContainerSummaryWire {
        parent_id: None,
        ..row
    };
    let foreign: Relist = |row| ContainerSummaryWire {
        organization_id: "org-2".to_owned(),
        ..row
    };
    // A refusal settles the question. A contradiction is read again.
    for (case, state, relist, waiting) in [
        ("no access", &private as &dyn Fn(&Shared) -> _, same, vec![]),
        ("other parent", &readable, elsewhere, vec![1]),
        ("no parent", &readable, top_level, vec![1]),
        ("other organization", &readable, foreign, vec![1]),
    ] {
        let mut shared = Shared::new();
        let found = answers(&[("ctr-a", Ok(state(&shared)))]);
        let device = &mut shared.device;
        device.remove(&["ctr-a"]);
        let row = relist(device.row("ctr-a", PARENT));
        let _ = device.list(&[row]);
        let run = device.run(|request| folder_answer(&found, request));
        assert_eq!(run.requests.len(), 1, "{case}");
        assert!(run.turned_down() && !run.shown(), "{case}");
        assert!(!device.shows("ctr-a"), "{case}");
        let tries: Vec<i64> = device.tries().into_iter().map(|(_, tries)| tries).collect();
        assert_eq!(tries, waiting, "{case}");
    }
}

/// Bob's device knows that Alice took `ctr-child` away from him.
#[test]
fn a_state_from_before_the_removal_is_refused_and_a_newer_one_is_not() {
    let mut world = World::new();
    let signers = signer_keys_for(&[&world.alice]);
    let groups = StringMap::new();
    accept_container_projection(&mut world.db, &world.child_current, &signers, &groups, NOW)
        .unwrap();
    let before = world.child_shared.clone();
    let removed = world.child_current.clone();
    let mut shared = Shared::with(world);
    let shared_again = shared.share(&removed, "write");
    shared.remove_and_list(&["ctr-child"]);
    for (state, shown) in [(before, false), (shared_again, true)] {
        let found = answers(&[("ctr-child", Ok(state))]);
        let device = &mut shared.device;
        let run = device.run(|request| folder_answer(&found, request));
        assert_eq!(run.shown(), shown, "{:?}", run.outcome.retry);
        assert_eq!(device.shows("ctr-child"), shown);
    }
}

#[test]
fn a_folder_removed_during_the_read_stays_hidden() {
    let mut shared = Shared::new();
    let folder = shared.share(&shared.private("ctr-a"), "write");
    shared.remove_and_list(&["ctr-a"]);
    let found = answers(&[("ctr-a", Ok(folder))]);
    let device = &mut shared.device;
    let generation = |device: &mut Device| {
        let fence = get_container_tombstone(&mut device.db, "ctr-a").unwrap();
        fence.unwrap().generation
    };
    let before = generation(device);
    let mut step = 0;
    let run = device.run_while(
        BTreeSet::new(),
        |request| folder_answer(&found, request),
        |db| {
            step += 1;
            if step == 2 {
                let _ = quarantine_containers_discovery(db, &[("ctr-a", NOW)]).unwrap();
            }
        },
    );
    assert_eq!((step, run.requests.len()), (2, 1));
    assert!(!run.shown());
    assert!(!device.shows("ctr-a"));
    assert_eq!(generation(device), before + 1);
    // Only a listing after the new removal asks again.
    assert_eq!(device.tries(), []);
}

#[test]
fn a_folder_in_one_that_is_removed_during_the_read_stays_hidden() {
    for removes_parent in [false, true] {
        let mut shared = Shared::new();
        let folder = shared.share(&shared.private("ctr-a"), "write");
        let found = answers(&[("ctr-a", Ok(folder))]);
        let device = &mut shared.device;
        let organization_id = device.organization_id.clone();
        seed_container(&mut device.db, PARENT, &organization_id, None, true);
        device.remove(&["ctr-a"]);
        let row = device.row("ctr-a", PARENT);
        let _ = device.list_in(Some(PARENT), &[row]);
        let mut step = 0;
        let run = device.run_while(
            BTreeSet::new(),
            |request| folder_answer(&found, request),
            |db| {
                step += 1;
                if removes_parent && step == 2 {
                    let _ = quarantine_containers_discovery(db, &[(PARENT, NOW)]).unwrap();
                }
            },
        );
        assert_eq!((step, run.requests.len()), (2, 1), "{removes_parent}");
        assert_eq!(run.shown(), !removes_parent);
        assert_eq!(device.shows("ctr-a"), !removes_parent);
        // It is listed again once the folder around it is back.
        assert_eq!(device.tries(), [], "{removes_parent}");
    }
}

/// The device still holds the state that it verified before the removal. That is
/// no answer for a folder that the server refuses now.
#[test]
fn a_state_read_before_the_removal_shows_nothing_after_it() {
    let mut shared = Shared::new();
    let [first, second] = ["ctr-a", "ctr-b"].map(|id| shared.share(&shared.private(id), "write"));
    shared.remove_and_list(&["ctr-a", "ctr-b"]);
    let found = answers(&[("ctr-a", Ok(first.clone())), ("ctr-b", Ok(second))]);
    let _ = shared.device.run(|request| folder_answer(&found, request));
    assert!(shared.device.shows("ctr-a") && shared.device.shows("ctr-b"));
    let held = &shared.device.lane;
    assert!(held.cached_verified_container_projection("ctr-b").is_some());

    shared.remove_and_list(&["ctr-a", "ctr-b"]);
    let found = answers(&[("ctr-a", Ok(first)), ("ctr-b", Err(403))]);
    let run = shared.device.run(|request| folder_answer(&found, request));
    assert_eq!(run.folders_asked(), [vec!["ctr-a", "ctr-b"], vec!["ctr-b"]]);
    assert!(shared.device.shows("ctr-a") && !shared.device.shows("ctr-b"));
    assert_eq!(shared.device.tries(), []);
}

/// Each folder of a batch gets its own verdict, whichever comes first in it. The
/// server has one folder in a state that it cannot serve, and refuses another.
#[test]
fn folders_come_back_in_the_same_run_as_one_in_conflict_and_one_that_is_refused() {
    for failing_first in [false, true] {
        let (good, later) = if failing_first {
            (["ctr-c", "ctr-d"], ["ctr-a", "ctr-b"])
        } else {
            (["ctr-a", "ctr-b"], ["ctr-c", "ctr-d"])
        };
        let mut shared = Shared::new();
        let [first, second] = good.map(|id| Ok(shared.share(&shared.private(id), "write")));
        let found = answers(&[
            (good[0], first),
            (good[1], second),
            (later[0], Err(409)),
            (later[1], Err(403)),
        ]);
        shared.remove_and_list(&["ctr-a", "ctr-b", "ctr-c", "ctr-d"]);
        let device = &mut shared.device;
        let run = device.run(|request| folder_answer(&found, request));
        assert!(good.iter().all(|id| device.shows(id)), "{failing_first}");
        assert!(!later.iter().any(|id| device.shows(id)));
        assert!(run.shown() && run.outcome.retry.is_some());
        // The refusal is final, and the conflict is asked about again.
        assert_eq!(device.tries(), [(later[0].to_owned(), 1)]);
        let asked = run.folders_asked();
        assert_eq!(asked[0], ["ctr-a", "ctr-b", "ctr-c", "ctr-d"]);
        assert!(asked[1..].iter().all(|ids| ids.len() == 1), "{asked:?}");
        assert!(asked.len() <= 5, "{asked:?}");
    }
}

#[test]
fn a_failed_query_is_asked_once_and_costs_no_folder_a_try() {
    for status in [401, 429, 500, 503] {
        let mut shared = Shared::new();
        shared.remove_and_list(&["ctr-a", "ctr-b"]);
        for _ in 0..6 {
            let run = shared
                .device
                .run(|_| json_resp(status, &json!({ "error": "later" })));
            assert_eq!(run.folders_asked(), [["ctr-a", "ctr-b"]], "{status}");
            assert!(run.outcome.retry.is_some() && !run.turned_down());
        }
        let waiting = [("ctr-a".to_owned(), 0), ("ctr-b".to_owned(), 0)];
        assert_eq!(shared.device.tries(), waiting, "{status}");
    }
}

/// A refusal of the whole query says nothing about one of its folders.
#[test]
fn a_refused_query_forgets_no_folder() {
    let mut shared = Shared::new();
    shared.remove_and_list(&["ctr-a", "ctr-b"]);
    let run = shared
        .device
        .run(|_| json_resp(403, &json!({ "error": "no" })));
    assert_eq!(run.folders_asked().len(), 1);
    assert_eq!(shared.device.tries().len(), 2);
}

#[test]
fn a_folder_that_never_verifies_is_read_five_times_and_once_for_each_new_listing() {
    let mut shared = Shared::new();
    let folder = shared.share(&shared.private("ctr-a"), "write");
    let found = answers(&[("ctr-a", Ok(folder))]);
    let device = &mut shared.device;
    device.remove(&["ctr-a"]);
    let row = device.row("ctr-a", "ctr-elsewhere");
    let _ = device.list(std::slice::from_ref(&row));
    let reads = |device: &mut Device| {
        (0..8)
            .map(|_| {
                let run = device.run(|request| folder_answer(&found, request));
                run.requests.len()
            })
            .sum::<usize>()
    };
    assert_eq!(reads(device), 5);
    for _ in 0..3 {
        let _ = device.list(std::slice::from_ref(&row));
        // The row is replaced, not doubled.
        assert_eq!(device.tries().len(), 1);
        assert_eq!(reads(device), 1);
    }
    // The folder is where a later listing says it is.
    let _ = device.list(&[device.row("ctr-a", PARENT)]);
    assert_eq!(reads(device), 1);
    assert!(device.shows("ctr-a"));
}

#[test]
fn a_folder_of_a_paused_organization_waits_without_a_request() {
    let mut shared = Shared::new();
    shared.remove_and_list(&["ctr-a"]);
    let paused = BTreeSet::from([shared.device.organization_id.clone()]);
    let run = shared
        .device
        .run_while(paused, |_| panic!("the organization is paused"), |_| ());
    assert!(run.outcome.paused && run.requests.is_empty());
    assert_eq!(shared.device.tries(), [("ctr-a".to_owned(), 0)]);
}
