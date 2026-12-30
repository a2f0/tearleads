//! A removed folder comes back by its signed state, and by nothing else.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::json;
use tearleads_client::repos::container_reconcile::find_container_metadata_revalidation;
use tearleads_client::repos::containers::{
    get_container, get_container_tombstone, quarantine_containers_discovery,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, World};
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, signer_keys_for};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::seed_container;

use super::step_container_restore_fixtures::{Answer, Device, PARENT, Run, Shared, folder_answer};
use crate::sync::crawl::containers_types::ContainerSummaryWire;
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

/// The name and icon that Bob sees for a folder that came back, with `stored` on
/// his device, and the number of name updates that it still has to read.
fn look_after_return(
    listed_updates: i64,
    stored: impl FnOnce(&mut Device),
) -> (Option<String>, Option<String>, Option<i64>) {
    let mut shared = Shared::new();
    let folder = shared.share(&shared.private("ctr-a"), "read");
    let device = &mut shared.device;
    stored(device);
    device.remove(&["ctr-a"]);
    let mut row = device.row("ctr-a", PARENT);
    row.metadata_update_count = listed_updates;
    let _ = device.list(&[row]);
    let found = answers(&[("ctr-a", Ok(folder))]);
    let run = device.run(|request| folder_answer(&found, request));
    assert!(run.shown());
    let shown = get_container(&mut device.db, "ctr-a").unwrap().unwrap();
    let owed = find_container_metadata_revalidation(&mut device.db, "meta-ctr-a").unwrap();
    let name = shown.display_name.filter(|name| !name.is_empty());
    (
        name,
        shown.icon,
        owed.map(|owed| owed.advertised_update_count),
    )
}

/// Nobody sends a name again that has not changed. One that has changed is stored
/// as still to be read, so that closing the app does not lose it.
#[test]
fn a_folder_comes_back_with_the_name_and_icon_that_this_device_has_read() {
    let plans = |device: &mut Device| device.store_name("ctr-a", "Plans", "star");
    let (name, icon) = (Some("Plans".to_owned()), Some("star".to_owned()));
    assert_eq!(
        look_after_return(0, plans),
        (name.clone(), icon.clone(), None)
    );
    assert_eq!(look_after_return(3, plans), (name, icon, Some(3)));
    assert_eq!(look_after_return(0, |_| ()), (None, None, None));
}

#[test]
fn a_name_that_cannot_be_read_does_not_keep_its_folder_hidden() {
    let look = look_after_return(0, |device| {
        device.store_name_document("ctr-a", "no name".to_owned(), "no version".to_owned());
    });
    assert_eq!(look, (None, None, None));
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
    accept_container_projection(
        &mut world.db,
        &world.child_current,
        &world.alice.author,
        &signers,
        &groups,
        NOW,
    )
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

/// What the device commits for a folder that comes back is no excuse for a
/// rollback of the next one in the same answer.
#[test]
fn a_rollback_behind_a_folder_that_comes_back_is_recorded() {
    for good in ["ctr-a", "ctr-z"] {
        let mut world = World::new();
        let signers = signer_keys_for(&[&world.alice]);
        let groups = StringMap::new();
        accept_container_projection(
            &mut world.db,
            &world.child_current,
            &world.alice.author,
            &signers,
            &groups,
            NOW,
        )
        .unwrap();
        let before = world.child_shared.clone();
        let mut shared = Shared::with(world);
        let folder = shared.share(&shared.private(good), "read");
        let mut ids = [good, "ctr-child"];
        ids.sort_unstable();
        shared.remove_and_list(&ids);
        let found = answers(&[(good, Ok(folder)), ("ctr-child", Ok(before))]);
        let device = &mut shared.device;
        let run = device.run(|request| folder_answer(&found, request));
        assert!(device.shows(good) && !device.shows("ctr-child"), "{good}");
        assert_eq!(run.folders_asked(), [ids], "{good}");
        assert_eq!(device.tries(), [("ctr-child".to_owned(), 1)], "{good}");
        let incidents = list_security_incidents(&mut device.db, 10).unwrap();
        assert_eq!(incidents.len(), 1, "{good}: {incidents:?}");
    }
}

/// Alice changes the folder while an answer about it is on its way, and another
/// operation of this device reads the change first, for each of the first `times`
/// answers. The server answers with the states `served`, the newest of which is 2.
fn overtaken(times: usize, served: [usize; 2]) -> (Shared, BTreeMap<String, Answer>, Run) {
    let mut shared = Shared::new();
    let mut states = vec![shared.share(&shared.private("ctr-a"), "read")];
    let mut rng = SplitMixRng(13);
    for _ in 0..2 {
        let removed = shared.world.revoke_bob(states.last().unwrap());
        let World { alice, bob, .. } = &shared.world;
        states.push(share_container_at(&mut rng, &removed, alice, bob, "read", NOW).0);
    }
    shared.remove_and_list(&["ctr-a"]);
    let signers = signer_keys_for(&[&shared.world.alice]);
    let groups = StringMap::new();
    let mut served = served.into_iter();
    let mut step = 0;
    let run = shared.device.run_beside(
        StringSet::new(),
        |request| {
            let state = served.next().expect("at most two queries");
            let found = answers(&[("ctr-a", Ok(states[state].clone()))]);
            folder_answer(&found, request)
        },
        |db, lane| {
            // The first step sends the query, and each later one takes an answer.
            if (1..=times).contains(&step) {
                accept_container_projection(
                    db,
                    &states[step],
                    lane.author(),
                    &signers,
                    &groups,
                    NOW,
                )
                .unwrap();
                lane.note_trust_commit();
            }
            step += 1;
        },
    );
    assert_eq!(run.folders_asked(), [["ctr-a"], ["ctr-a"]]);
    let newest = answers(&[("ctr-a", Ok(states[2].clone()))]);
    (shared, newest, run)
}

/// The server is honest, so that is no incident and costs the folder no try.
#[test]
fn a_folder_that_is_overtaken_is_asked_for_once_more_in_the_run() {
    for times in [1, 2] {
        let (mut shared, newest, run) = overtaken(times, [0, 1]);
        let device = &mut shared.device;
        assert_eq!(run.shown(), times == 1, "{times}");
        assert!(!run.turned_down(), "{times}");
        // After the second time it waits for the next run of the lane.
        assert_eq!(run.outcome.retry.is_some(), times == 2, "{times}");
        let incidents = list_security_incidents(&mut device.db, 10).unwrap();
        assert!(incidents.is_empty(), "{times}: {incidents:?}");
        if times == 2 {
            assert_eq!(device.tries(), [("ctr-a".to_owned(), 0)]);
            let run = device.run(|request| folder_answer(&newest, request));
            assert!(run.shown() && device.shows("ctr-a"));
        }
    }
}

/// Nothing overtook the second answer, so it has no excuse for being older.
#[test]
fn a_second_answer_that_is_still_older_is_a_rollback() {
    let (mut shared, _, run) = overtaken(1, [0, 0]);
    let device = &mut shared.device;
    assert!(run.turned_down() && !device.shows("ctr-a"));
    assert_eq!(device.tries(), [("ctr-a".to_owned(), 1)]);
    let incidents = list_security_incidents(&mut device.db, 10).unwrap();
    assert_eq!(incidents.len(), 1, "{incidents:?}");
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
        StringSet::new(),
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
            StringSet::new(),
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
    assert_eq!(run.folders_asked(), [["ctr-a", "ctr-b"]]);
    assert!(shared.device.shows("ctr-a") && !shared.device.shows("ctr-b"));
    assert_eq!(shared.device.tries(), []);
    // No other operation may use it either.
    let held = &shared.device.lane;
    assert!(held.cached_verified_container_projection("ctr-b").is_none());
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

/// An unsigned future timestamp on a contradicted listing must never prevent a
/// later honest listing with an earlier timestamp from restoring the folder.
#[test]
fn a_skewed_future_listing_does_not_wedge_a_later_honest_listing() {
    let mut shared = Shared::new();
    let folder = shared.share(&shared.private("ctr-a"), "write");
    let found = answers(&[("ctr-a", Ok(folder))]);
    let device = &mut shared.device;
    device.remove(&["ctr-a"]);
    let mut skewed = device.row("ctr-a", "ctr-wrong-parent");
    skewed.updated_at = "9999-12-31T23:59:59Z".to_owned();
    let _ = device.list(&[skewed]);
    let bad_run = device.run(|request| folder_answer(&found, request));
    assert!(!bad_run.shown() && !device.shows("ctr-a"));
    // A later honest listing has an earlier server timestamp and still replaces it.
    let _ = device.list(&[device.row("ctr-a", PARENT)]);
    let good_run = device.run(|request| folder_answer(&found, request));
    assert!(good_run.shown() && device.shows("ctr-a"));
}

#[test]
fn a_folder_of_a_paused_organization_waits_without_a_request() {
    let mut shared = Shared::new();
    shared.remove_and_list(&["ctr-a"]);
    let paused = StringSet::from([shared.device.organization_id.clone()]);
    let run = shared
        .device
        .run_while(paused, |_| panic!("the organization is paused"), |_| ());
    assert!(run.outcome.paused && run.requests.is_empty());
    assert_eq!(shared.device.tries(), [("ctr-a".to_owned(), 0)]);
}
