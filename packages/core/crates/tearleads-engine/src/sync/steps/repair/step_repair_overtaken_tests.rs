//! One repair asks for several things, and what another lane reads meanwhile can
//! overtake each answer. Such an answer is asked for again once, and is no attempt
//! of the server to bring back an older state.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::tests::admin_group_commit_fixtures::{ORG, SIGNED_AT, TEAM};
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{assert_refused, folder_in};
use crate::sync::tests::sync_container_test_helpers::SplitMixRng;
use crate::sync::tests::sync_device_chain_tests::{
    build_device_chain_fixture, pin_fixture_root_identity,
};
use crate::sync::tests::sync_transport_tests::json_resp;

use crate::sync::SyncError;
use crate::sync::mutations::{ContainerShareRecipient, rebase_container_writer_projection};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    AFTER, BEFORE, Repaired, Team, cites_an_older_group, policy_answer, repair_document_while,
};
use crate::sync::steps::repair::step_recipient_refresh_tests::{asks_below, needs_a_key_below};
use crate::sync::steps::repair::step_recipient_refresh_user_tests::{read_on_the_page, target_of};

/// What another lane reads while an answer is on its way.
#[derive(Clone, Copy)]
enum Reads {
    /// This state of the folder below.
    Below(usize),
    /// This version of the group.
    Group(i64),
}

/// Repairs a folder that is shared with the group. The server asks for a key of the
/// folder below too. `below` and `groups` are the states that it answers with, one
/// after the other, and `overtaken` is what another lane reads once so many of those
/// answers were sent. With `cites_older`, the server refuses a write that carries the
/// folder below, because of the group. Returns how often it was asked for that folder.
fn repair(
    below: &[usize],
    groups: &[usize],
    overtaken: &[(usize, Reads)],
    cites_older: bool,
) -> (usize, Repaired) {
    let mut team = Team::new();
    let dana = build_device_chain_fixture();
    pin_fixture_root_identity(&mut team.here.storage, &dana);
    let devices = read_on_the_page(&dana, false, &mut team.here.storage);
    let known = team
        .lane
        .register_synced_user_chain(&dana.root_sign_pk, &devices);
    known.unwrap();
    let target = target_of(&dana);
    let folder = team.folder_shared_with(BEFORE, "ctr-team");
    let above = folder.needs_key;
    let document = team.document_in(&above);
    let rng = &mut SplitMixRng(9);
    let mut states = vec![folder_in(rng, &folder.current, "ctr-below", &team.alice)];
    for access_level in ["read", "write"] {
        let recipient = ContainerShareRecipient::User {
            target: &target,
            access_level,
        };
        let newest = states.last().unwrap();
        let (next, _) = share_container_to(rng, newest, &team.alice, &recipient, SIGNED_AT);
        states.push(next);
    }
    for below in &mut states {
        *below = rebase_container_writer_projection(below, &above).unwrap();
    }

    let (asked, answered) = (Cell::new(0), Cell::new(0));
    let group_asked = Cell::new(0);
    let reads = |request: &HttpRequest| {
        let of_group = format!("/principals/group/{TEAM}/policy");
        if asks_below(request) {
            let nth = asked.replace(asked.get() + 1);
            answered.set(answered.get() + 1);
            return Some(encode_container_query_response(&[&states[below[nth]]]));
        }
        if request.url.contains(&of_group) {
            answered.set(answered.get() + 1);
            group_asked.set(group_asked.get() + 1);
        }
        // The group comes with the one whose members may change it.
        let state = groups[usize::max(group_asked.get(), 1) - 1];
        policy_answer(&team.served[state], request)
    };
    let signers = team.lane.signer_public_keys().clone();
    let author = &team.alice.author;
    let newer = &team.states[AFTER].state_hash;
    let mut left = overtaken.iter().peekable();
    let meanwhile = |storage: &mut NativeSqliteConnection, lane: &mut DefaultSyncLaneExecutor| {
        let Some((_, read)) = left.next_if(|(nth, _)| *nth == answered.get()) else {
            return;
        };
        match *read {
            Reads::Below(state) => {
                let (folder, none) = (&states[state], StringMap::new());
                accept_container_projection(
                    storage,
                    crate::sync::ServedProjectionRef::from_wire(folder),
                    author,
                    &signers,
                    &none,
                    SIGNED_AT,
                )
                .unwrap();
            }
            Reads::Group(version) => {
                let hash = if version == 4 {
                    newer.clone()
                } else {
                    "f".repeat(64)
                };
                advance_principal_policy_checkpoint(
                    storage, "group", TEAM, ORG, version, &hash, SIGNED_AT,
                )
                .unwrap();
            }
        }
        lane.note_trust_commit();
    };
    let writes = |body: &Value| {
        let carried = body["containerRekeys"].as_array();
        if cites_older && carried.is_some_and(|carried| !carried.is_empty()) {
            return cites_an_older_group(&team.states[AFTER]);
        }
        needs_a_key_below(body)
    };
    let storage = &mut team.here.storage;
    let lane = &mut team.lane;
    let done = repair_document_while(lane, storage, document, &above, reads, writes, meanwhile);
    (asked.get(), done)
}

const GROUP: Reads = Reads::Group(4);

#[test]
fn a_folder_below_may_be_overtaken_after_the_group_was() {
    let overtaken = [(0, GROUP), (1, GROUP), (3, Reads::Below(1))];
    let (asked, done) = repair(&[0, 1], &[BEFORE, AFTER], &overtaken, false);
    assert_eq!((asked, done.group_reads()), (2, 2), "{:?}", done.result);
    assert_eq!(done.cited(), [4, 4]);
}

/// The group changes while the folder below is read, so the folder above is read and
/// planned anew.
#[test]
fn a_group_may_be_overtaken_after_the_folder_below_was() {
    let overtaken = [(1, Reads::Below(1)), (2, GROUP), (3, GROUP)];
    let (asked, done) = repair(&[0, 1, 1], &[BEFORE, AFTER], &overtaken, false);
    assert_eq!((asked, done.group_reads()), (3, 2), "{:?}", done.result);
    assert_eq!(done.cited(), [3, 4, 4]);
}

/// Another change comes with each answer. The group is read twice at most, and then the
/// repair waits for the next pass: the server was not at fault.
#[test]
fn a_group_may_be_overtaken_each_time_that_it_is_read() {
    let overtaken = [(0, GROUP), (1, GROUP), (2, Reads::Group(5))];
    let (_, done) = repair(&[0], &[BEFORE, AFTER], &overtaken, false);
    assert_eq!(done.group_reads(), 2, "{:?}", done.result);
    assert_eq!(done.writes.len(), 0, "{:?}", done.result);
    let waits = matches!(done.result, Err(SyncError::RecipientBehind(_)));
    assert!(waits, "{:?}", done.result);
}

/// The server refuses the rekey because the group is newer. That state is overtaken
/// while it is read, and again while it is read for the folder. The server has no
/// newer one, which counts as soon as nothing overtakes the answer.
#[test]
fn a_group_may_be_overtaken_after_a_write_that_carries_a_folder() {
    let newest = Reads::Group(5);
    let overtaken = [(1, Reads::Below(1)), (3, newest), (4, newest)];
    let (asked, done) = repair(&[0, 1], &[AFTER, AFTER, AFTER], &overtaken, true);
    assert_eq!((asked, done.writes.len()), (2, 2), "{:?}", done.result);
    assert_eq!(done.group_reads(), 3, "{:?}", done.result);
    assert_refused("group", done.result, KeyingVerificationCode::Rollback);
}

/// The folder is read only because Dana has a newer key, which nobody depends on. The group
/// is another matter: it changes meanwhile, and the server does not say how. So nothing may
/// be written, also if the folder cannot be read.
#[test]
fn a_group_that_is_overtaken_stops_a_repair_for_somebodys_key() {
    // Which state of the group the server shows if it changes, whether the folder can be read,
    // and how many keys are sent.
    for (changes, is_busy, writes) in [
        (None, false, 1),
        (None, true, 0),
        (Some(BEFORE), false, 0),
        (Some(BEFORE), true, 0),
        (Some(AFTER), false, 1),
        (Some(AFTER), true, 1),
    ] {
        let mut team = Team::new();
        let dana = build_device_chain_fixture();
        pin_fixture_root_identity(&mut team.here.storage, &dana);
        let devices = read_on_the_page(&dana, true, &mut team.here.storage);
        let known = team
            .lane
            .register_synced_user_chain(&dana.root_sign_pk, &devices);
        known.unwrap();
        let recipient = ContainerShareRecipient::User {
            target: &target_of(&dana),
            access_level: "read",
        };
        let folder = team.folder_shared_with(BEFORE, "ctr-team").current;
        let rng = &mut SplitMixRng(9);
        let (folder, _) = share_container_to(rng, &folder, &team.alice, &recipient, SIGNED_AT);
        let document = team.document_in(&folder);

        let (was_read, was_busy) = (Cell::new(false), Cell::new(!is_busy));
        let reads = |request: &HttpRequest| {
            let is_folder = request
                .url
                .ends_with("/containers/writer-projections/query");
            was_read.set(was_read.get() || is_folder);
            if is_folder && !was_busy.replace(true) {
                return Some(json_resp(503, &json!({ "error": "busy" })));
            }
            policy_answer(&team.served[changes.unwrap_or(BEFORE)], request)
        };
        let newer = &team.states[AFTER];
        let newer_version = i64::try_from(newer.version).unwrap();
        let meanwhile = |storage: &mut NativeSqliteConnection,
                         lane: &mut DefaultSyncLaneExecutor| {
            if changes.is_some() && was_read.take() {
                advance_principal_policy_checkpoint(
                    storage,
                    "group",
                    TEAM,
                    ORG,
                    newer_version,
                    &newer.state_hash,
                    SIGNED_AT,
                )
                .unwrap();
                lane.note_trust_commit();
            }
        };
        let lane = &mut team.lane.clone();
        let storage = &mut team.here.storage;
        let refuse = |_: &Value| json_resp(403, &json!({ "error": "no" }));
        let done = repair_document_while(
            lane,
            storage,
            document.clone(),
            &folder,
            reads,
            refuse,
            meanwhile,
        );
        let label = format!("changes: {changes:?}, busy: {is_busy}: {:?}", done.result);
        assert_eq!(done.group_reads() > 0, changes.is_some(), "{label}");
        assert_eq!(done.writes.len(), writes, "{label}");
        assert_eq!(done.result.is_err(), changes.is_some(), "{label}");
        if changes == Some(AFTER) {
            assert_eq!(done.cited(), [newer.version], "{label}");
        }
    }
}
