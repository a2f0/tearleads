//! A folder can change on another device after this one has read it. The server
//! then refuses what this device sends, since it builds on the outdated state.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus};

use crate::blobs::PureRustBulkCrypto;
use crate::editing::{CreateChildContainerInput, create_child_container, move_container};
use crate::sync::tests::fixtures::served_folder::leaf_bundle;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_at,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, World, folder_in};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, authed_mock_client, status_resp,
};
use crate::test_support::{FixedClock, TestRng, seed_container};

use crate::sync::SyncError;
use crate::sync::mutations::wire_types::CODE_CONTAINER_MUTATION_STATE_STALE;
use crate::sync::mutations::{replay_container_create_intent, replay_container_move_intent};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;

const LANES: [LocalIntentLane; 2] = [
    LocalIntentLane::ContainerMove,
    LocalIntentLane::ContainerCreate,
];

struct Replayed {
    /// `ctr-child` as it was read first, and after the other device's change.
    states: [Value; 2],
    requests: Vec<RecordedRequest>,
    result: Result<(), SyncError>,
    left: LocalIntentRecord,
}

impl Replayed {
    fn changes(&self) -> Vec<String> {
        let sent = self.requests.iter().filter(|r| !is_read(&r.url));
        sent.map(|r| r.body.as_ref().unwrap().to_string()).collect()
    }

    fn reads(&self) -> usize {
        self.requests.iter().filter(|r| is_read(&r.url)).count()
    }

    /// The change no longer holds up what was queued after it.
    fn assert_given_up(&self, label: &str) {
        assert!(self.result.is_ok(), "{label}");
        assert_eq!(self.left.sync_status, LocalIntentSyncStatus::Blocked);
        let refusal = self.left.failure_code.as_deref();
        assert_eq!(refusal, Some("server_rejected"), "{label}");
    }

    /// A move stays pending after the second outdated answer: the sync runtime
    /// names it `server_rejected`, lets later moves pass, and tries it again.
    fn assert_left_for_retry(&self, label: &str) {
        let err = self.result.as_ref().expect_err(label);
        assert!(
            err.is_conflict_with_code(CODE_CONTAINER_MUTATION_STATE_STALE),
            "{label}"
        );
        assert_eq!(
            self.left.sync_status,
            LocalIntentSyncStatus::Pending,
            "{label}"
        );
        assert_eq!(self.left.failure_code, None, "{label}");
    }
}

fn is_read(url: &str) -> bool {
    url.ends_with("/containers/writer-projections/query")
}

fn queue(world: &mut World, lane: LocalIntentLane) -> LocalIntentRecord {
    let (storage, rng) = (&mut world.db, &mut TestRng(5));
    seed_container(storage, "ctr-other", "org-1", None, true);
    for id in ["ctr-child", "ctr-next"] {
        seed_container(storage, id, "org-1", Some("ctr-other"), false);
    }
    if lane == LocalIntentLane::ContainerMove {
        move_container(storage, rng, "ctr-child", "ctr-next", NOW).unwrap();
        return get_local_intent(storage, lane, "ctr-child")
            .unwrap()
            .unwrap();
    }
    let input = CreateChildContainerInput {
        parent_id: "ctr-child",
        organization_id: None,
        name: "New",
        icon: None,
        system_slot: None,
        container_id: Some("ctr-new"),
        defer_remote_sync: false,
        await_parent_listing: false,
        runtime_seed: "seed",
        user_id: None,
        now_iso: NOW,
    };
    let _ = create_child_container(storage, rng, &input).unwrap();
    get_local_intent(storage, lane, "ctr-new").unwrap().unwrap()
}

/// Replays a queued change of `ctr-child`, which another device changes before the
/// first request arrives. The server refuses everything with a 409 and `code`.
fn replay(lane: LocalIntentLane, has_copy: bool, code: Option<&str>) -> Replayed {
    let mut world = World::up_to_date();
    let before = world.child_current.clone();
    let rng = &mut SplitMixRng(9);
    let (after, _) = share_container_at(rng, &before, &world.alice, &world.carol, "read", NOW);
    let parent = &world.other.writer_projection;
    let next = folder_in(&mut TestRng(77), parent, "ctr-next", &world.alice);
    let mut exec = lane_of(&world.alice);
    exec.register_user_target(world.carol.target.clone());
    exec.has_asked("org-1", ["carol"]);
    if has_copy {
        for (id, folder) in [("ctr-child", &before), ("ctr-next", &next)] {
            exec.prime_verified_container_projection(id.to_owned(), folder.clone());
        }
    }
    let intent = queue(&mut world, lane);
    let refused = Cell::new(false);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if !is_read(&req.url) {
            refused.set(true);
            return status_resp(409, &json!({ "code": code, "error": "refused" }));
        }
        let child = if refused.get() { &after } else { &before };
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let asked = body["containerIds"].as_array().unwrap().iter();
        let found: Vec<&Value> = asked
            .map(|id| if id == "ctr-next" { &next } else { child })
            .collect();
        encode_container_query_response(&found)
    });
    let clock = FixedClock(2_000);
    let client = &mut authed_mock_client(&mut http, &clock);
    let (storage, crypto) = (&mut world.db, &PureRustBulkCrypto);
    let (rng, held) = (
        &mut SplitMixRng(0x30E),
        &mut HeldProjectionCitations::default(),
    );
    let lane_exec = &mut exec;
    let mut ports = crate::sync::MutationPorts::new(lane_exec, storage, client, crypto, rng, held);
    let result = if lane == LocalIntentLane::ContainerMove {
        replay_container_move_intent(&mut ports, &intent, NOW).map(drop)
    } else {
        replay_container_create_intent(&mut ports, &intent, false, NOW).map(drop)
    };
    let left = get_local_intent(ports.storage, lane, &intent.subject_id).unwrap();
    Replayed {
        requests: http.requests,
        result,
        left: left.unwrap(),
        states: [before, after],
    }
}

#[test]
fn an_outdated_folder_is_read_again_once() {
    for lane in LANES {
        for has_copy in [false, true] {
            let it = replay(lane, has_copy, Some(CODE_CONTAINER_MUTATION_STATE_STALE));
            let label = format!("{lane:?}, has a copy: {has_copy}, {:?}", it.result);
            let changes = it.changes();
            assert_eq!(changes.len(), 2, "{label}");
            assert_eq!(it.reads(), if has_copy { 1 } else { 2 }, "{label}");
            for (change, state) in changes.iter().zip(&it.states) {
                let leaf = leaf_bundle(state);
                let cited = leaf["manifestHash"].as_str().unwrap();
                assert!(change.contains(cited), "{label}");
            }
            if lane == LocalIntentLane::ContainerMove {
                it.assert_left_for_retry(&label);
            } else {
                it.assert_given_up(&label);
            }
        }
    }
}

#[test]
fn another_conflict_after_a_fresh_read_is_a_refusal() {
    for lane in LANES {
        for code in [None, Some("container_update_conflict")] {
            let it = replay(lane, false, code);
            let label = format!("{lane:?}, {code:?}, {:?}", it.result);
            assert_eq!((it.reads(), it.changes().len()), (1, 1), "{label}");
            it.assert_given_up(&label);
        }
    }
}
