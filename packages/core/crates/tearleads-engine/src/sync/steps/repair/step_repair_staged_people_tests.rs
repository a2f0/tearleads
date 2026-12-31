//! Tests proving optional (`NeededBy::People`) staged carried-rekey failures
//! caused by budget exhaustion or transient stage conflicts do not permanently
//! exclude the folder in `kept_folder_keys`, and that terminal auth errors skip
//! stage abandonment.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::{Arc, Mutex};

use serde_json::Value;
use tearleads_core::canonical::StringSet;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::share_container_to;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, World};
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor, authed_mock_client};
use crate::test_support::{FixedClock, TestRng};

use super::{Mode, StagedRepairTree, Trace, build_staged_repair_tree_from, make_repair_http};
use crate::sync::mutations::{ContainerShareRecipient, MAX_ROTATION_CONTAINER_REKEYS};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_chains::TrustedUserChainHistory;
use crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::trust::people_with_newer_keys::SpentOnKeys;

struct PeopleStagedFixture {
    tree: StagedRepairTree,
    exec: DefaultSyncLaneExecutor,
}

fn build_people_staged_fixture(seed: u64, count: usize) -> PeopleStagedFixture {
    let world = World::up_to_date();
    let mut rng = SplitMixRng(seed);
    let carol_old = UserActor::new(&mut TestRng(21), "org-1", "carol", "dev-c1");
    let mut carol_new = UserActor::new(&mut TestRng(22), "org-1", "carol", "dev-c2");
    carol_new.target.user_key_epoch = 2;
    carol_new.target.user_device_state_hash = "22".repeat(32);
    let recipient = ContainerShareRecipient::User {
        target: &carol_old.target,
        access_level: "read",
    };
    let (folder, _) = share_container_to(
        &mut rng,
        &world.child_current,
        &world.alice,
        &recipient,
        NOW,
    );
    let mut exec = lane_of(&world.alice);
    exec.register_user_target(world.alice.target.clone());
    exec.register_user_target(carol_new.target.clone());
    let history = TrustedUserChainHistory {
        user_id: "carol".to_owned(),
        root_signing_key_fingerprint: carol_new.target.user_device_state_hash.clone(),
        root_signing_public_key: Vec::new(),
        state_hashes_by_version: vec![
            (1, carol_old.target.user_device_state_hash.clone()),
            (2, carol_new.target.user_device_state_hash.clone()),
        ],
        devices: Vec::new(),
        head_version: 2,
    };
    let _ = exec
        .trusted_chain_histories
        .insert("carol".to_owned(), history);
    assert!(
        !exec
            .folder_keys_owed_to_people(
                crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef::from_verified(&folder)
            )
            .is_empty(),
        "fixture must make ctr-child owed to carol's newer key"
    );
    let tree = build_staged_repair_tree_from(world, rng, folder, count);
    PeopleStagedFixture { tree, exec }
}

fn run_people_step(
    fx: &mut PeopleStagedFixture,
    mode: Mode,
    keys_can_wait: bool,
    initial_requests_spent: usize,
) -> (Result<Value, crate::sync::SyncError>, Trace) {
    let trace = Arc::new(Mutex::new(Trace::default()));
    let mut http = make_repair_http(&fx.tree, mode, Arc::clone(&trace));
    let clock = FixedClock(3_000);
    let mut step =
        RepairDocumentAncestorsStep::of_folder("ctr-child".to_owned(), fx.tree.stale.clone());
    step.keys_can_wait = keys_can_wait;
    step.spent = SpentOnKeys::default().with_at_least_requests(initial_requests_spent);
    let mut warmed = StringSet::new();
    let res = run_step_machine_blocking(
        &mut fx.exec,
        &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
            &mut fx.tree.world.db,
            &mut authed_mock_client(&mut http, &clock),
            &PureRustBulkCrypto,
            &mut fx.tree.rng,
            &mut HeldProjectionCitations::default(),
        ),
        NOW,
        |deps, incoming| step.step(deps, incoming, &mut warmed),
    );
    let snapshot = std::mem::take(&mut *trace.lock().unwrap());
    (res, snapshot)
}

#[test]
fn optional_budget_exhaustion_does_not_permanently_exclude_folder() {
    let mut fx = build_people_staged_fixture(0x57A6_1001, MAX_ROTATION_CONTAINER_REKEYS + 1);
    let (first, first_trace) = run_people_step(&mut fx, Mode::Succeed, true, 40);
    assert!(first.is_ok(), "{first:?}");
    assert!(
        first_trace
            .events
            .contains(&"rekey:409-descendants".to_owned()),
        "must reach handle_rekey_post 409 budget check: {:?}",
        first_trace.events
    );
    assert_eq!(first_trace.query_batches, Vec::<usize>::new());
    assert_stale_owed_and_promotes(
        &mut fx,
        "budget exhaustion must not permanently record ctr-child in kept_folder_keys",
        "follow-up repair must rekey ctr-child",
    );
}

fn assert_stale_owed_and_promotes(fx: &mut PeopleStagedFixture, owed_msg: &str, promote_msg: &str) {
    let stale_ref =
        crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef::from_verified(
            &fx.tree.stale,
        );
    assert!(
        !fx.exec.folder_keys_owed_to_people(stale_ref).is_empty(),
        "{owed_msg}"
    );
    let (second, second_trace) = run_people_step(fx, Mode::Succeed, false, 0);
    assert!(second.is_ok(), "{second:?}");
    assert!(
        second_trace.events.contains(&"promote:ok".to_owned()),
        "{promote_msg}: {:?}",
        second_trace.events
    );
}

#[test]
fn temporary_stage_conflicts_do_not_permanently_exclude_folder() {
    for (label, mode, initial_spent, expect_delete) in [
        ("quota_limit", Mode::StageLimitOnCreate, 0, false),
        ("stage_expired", Mode::StageExpiredOnChunk1, 0, true),
        (
            "stage_not_found_404",
            Mode::StageNotFound404OnChunk1,
            0,
            true,
        ),
        (
            "stale_without_retry_budget",
            Mode::StaleOnFirstStageChunk1,
            25,
            true,
        ),
    ] {
        let mut fx = build_people_staged_fixture(0x57A6_2002, MAX_ROTATION_CONTAINER_REKEYS + 1);
        let (first, first_trace) = run_people_step(&mut fx, mode, true, initial_spent);
        assert!(first.is_ok(), "{label}: {first:?}");
        if expect_delete {
            assert!(
                first_trace.events.contains(&"create:stage-1".to_owned()),
                "{label}: must have opened stage-1"
            );
            assert_eq!(first_trace.deleted_stages, vec!["stage-1"], "{label}");
        }
        assert_stale_owed_and_promotes(
            &mut fx,
            &format!("{label}: temporary stage conflict must not permanently exclude ctr-child"),
            &format!("{label}: follow-up repair must rekey ctr-child"),
        );
    }
}

#[test]
fn step_repair_skips_stage_abandon_on_401_unauthorized() {
    let mut fx = build_people_staged_fixture(0x57A6_3003, MAX_ROTATION_CONTAINER_REKEYS + 1);
    let (_res, trace) = run_people_step(&mut fx, Mode::UnauthorizedOnChunk2, false, 0);
    assert!(
        trace.events.contains(&"create:stage-1".to_owned()),
        "must have opened stage-1 before 401 on chunk 2"
    );
    assert_eq!(
        trace.deleted_stages,
        Vec::<String>::new(),
        "401 unauthorized must skip stage DELETE abandonment"
    );
}
