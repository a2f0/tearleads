//! The parts of the order that take many moves to come about.

#![allow(clippy::unwrap_used)]

use super::*;
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::setup_authed_engine;

const OUTER: &str = "20000000-0000-4000-8000-000000000078";
const INNER: &str = "20000000-0000-4000-8000-000000000079";

fn queued(name: &str, waits: bool, needs: &[&str], leavers: &[&str]) -> QueuedMove {
    let before = |name: &&str| Before {
        name: (*name).to_owned(),
        moves: WaitsFor {
            intent_id: (*name).to_owned(),
            count: 1,
        },
    };
    QueuedMove {
        name: name.to_owned(),
        waits,
        waits_for_user: false,
        needs: needs.iter().map(|name| (*name).to_owned()).collect(),
        leavers: leavers.iter().map(before).collect(),
    }
}

/// First and Second wait for each other. The note also goes to Third, which waits for Fourth
/// and for the creation of a folder, as Fourth does.
#[test]
fn opening_one_circle_does_not_open_another_one() {
    let queue = [
        queued("first", false, &[], &["into second"]),
        queued("into second", true, &["second"], &[]),
        queued("second", false, &[], &["note"]),
        queued("note", true, &["first", "third"], &[]),
        queued("third", true, &[], &["into fourth"]),
        queued("into fourth", true, &["fourth"], &[]),
        queued("fourth", true, &[], &["into third"]),
        queued("into third", true, &["third"], &[]),
    ];
    let kept_back = keep_back(&queue);
    assert!(!kept_back.contains("first"));
    assert!(kept_back.contains("second"));
}

/// Somebody else has moved the new place into the folder meanwhile.
#[test]
fn a_folder_does_not_wait_for_its_own_move() {
    let (host, mut state, _) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, OUTER, Some(ROOT_ID), "Outer", None);
    upsert_synced_ctr(&host, &mut state, INNER, Some(OUTER), "Inner", None);
    let mut storage = HostStoragePort::new(&host);
    let (targets, folders) = ([INNER.to_owned()], StringSet::from_iter([OUTER.to_owned()]));
    let mut needs = |moved| {
        let reasons = find_reasons(&mut storage, &targets, moved, &folders);
        reasons.unwrap().needs
    };
    assert_eq!(needs(None), [OUTER]);
    assert_eq!(needs(Some(OUTER)), [""; 0]);
}
