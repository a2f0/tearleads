//! One repair asks for several things, and what another lane reads meanwhile can
//! overtake each answer. Such an answer is asked for again once, and is no attempt
//! of the server to bring back an older state.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::Value;
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin_group_commit_fixtures::{ORG, SIGNED_AT, TEAM};
use crate::sync_container_query_helpers::{encode_container_query_response, share_container_to};
use crate::sync_container_stale_projection_helpers::{assert_refused, folder_in};
use crate::sync_container_test_helpers::SplitMixRng;

use super::executor::DefaultSyncLaneExecutor;
use super::mutations::ContainerShareRecipient;
use super::step_projection_checkpoints::accept_container_projection;
use super::step_recipient_refresh_fixtures::{
    AFTER, BEFORE, Repaired, Team, cites_an_older_group, policy_answer, repair_while,
};
use super::step_recipient_refresh_tests::{asks_below, needs_a_key_below};

/// What another lane reads while an answer is on its way.
#[derive(Clone, Copy)]
enum Reads {
    /// This state of the folder below.
    Below(usize),
    /// This version of the group.
    Group(i64),
}

/// Repairs a folder shared with the group. The server also wants a key for the
/// folder below, and answers with one after the other of `served`, which are states
/// of that folder. `overtaken` says what is read during which answer about that
/// folder or the group. With `cites_older`, the server refuses a write that carries
/// the folder below because of the group. Returns how often it was asked for that
/// folder.
fn repair(served: &[usize], overtaken: &[(usize, Reads)], cites_older: bool) -> (usize, Repaired) {
    let mut team = Team::new();
    let carol = team.here.carol.actor();
    team.lane.register_user_target(carol.target.clone());
    let above = team.folder_shared_with(BEFORE, "ctr-team").needs_key;
    let rng = &mut SplitMixRng(9);
    let mut below = vec![folder_in(rng, &above, "ctr-below", &team.alice)];
    for access_level in ["read", "write"] {
        let recipient = ContainerShareRecipient::User {
            target: &carol.target,
            access_level,
        };
        let newest = below.last().unwrap();
        let (next, _) = share_container_to(rng, newest, &team.alice, &recipient, SIGNED_AT);
        below.push(next);
    }

    let (asked, answered) = (Cell::new(0), Cell::new(0));
    let groups = &team.served[AFTER];
    let reads = |request: &HttpRequest| {
        let of_group = format!("/principals/group/{TEAM}/policy");
        if asks_below(request) {
            let nth = asked.replace(asked.get() + 1);
            answered.set(answered.get() + 1);
            return Some(encode_container_query_response(&[&below[served[nth]]]));
        }
        // The group comes with the one whose members may change it.
        answered.set(answered.get() + usize::from(request.url.contains(&of_group)));
        policy_answer(groups, request)
    };
    let signers = team.lane.signer_public_keys().clone();
    let newer = &team.states[AFTER].state_hash;
    let mut left = overtaken.iter().peekable();
    let meanwhile = |storage: &mut NativeSqliteConnection, lane: &mut DefaultSyncLaneExecutor| {
        let Some((_, read)) = left.next_if(|(nth, _)| *nth == answered.get()) else {
            return;
        };
        match *read {
            Reads::Below(state) => {
                let none = StringMap::new();
                accept_container_projection(storage, &below[state], &signers, &none, SIGNED_AT)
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
    let done = repair_while(&mut team.lane, storage, &above, reads, writes, meanwhile);
    (asked.get(), done)
}

/// The folder below is overtaken, and again once the folder above had to be planned
/// anew.
#[test]
fn a_folder_below_may_be_overtaken_again_after_a_write() {
    let overtaken = [
        (1, Reads::Below(1)),
        (2, Reads::Group(4)),
        (4, Reads::Below(2)),
    ];
    let (asked, done) = repair(&[0, 1, 1, 2], &overtaken, false);
    assert_eq!((asked, done.group_reads()), (4, 1), "{:?}", done.result);
    assert_eq!(done.cited(), [3, 4, 4]);
}

/// The folder below is overtaken, and then the group that the server says is newer.
/// It serves no state as new as the one read meanwhile, so the second answer counts.
#[test]
fn a_group_may_be_overtaken_after_a_write_that_carries_a_folder() {
    let overtaken = [(1, Reads::Below(1)), (3, Reads::Group(5))];
    let (asked, done) = repair(&[0, 1], &overtaken, true);
    assert_eq!((asked, done.writes.len()), (2, 2), "{:?}", done.result);
    assert_eq!(done.group_reads(), 2, "{:?}", done.result);
    assert_refused("group", done.result, KeyingVerificationCode::Rollback);
}
