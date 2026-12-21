//! Regression tests for explicit refused-move wake holds, permission-loss
//! recoding on woken 2FA moves, and missing-destination parking status.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::intent_ops::{
    RecordIntentErrorCas, get_local_intent, record_local_intent_error_cas,
    wake_two_factor_denied_intents,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    WOKEN_REFUSED_MOVE_HOLD_KIND,
};
use tearleads_core::canonical::StringMap;

use crate::blobs::PureRustBulkCrypto;
use crate::editing::move_container;
use crate::sync::mutations::{ContainerMoveReplayOutcome, replay_container_move_intent};
use crate::sync::refused_moves::{
    RefusedMoveEvent, RefusedMoveState, classify_refused_move, transition_refused_move,
};
use crate::sync_container_query_helpers::{encode_container_query_response, share_container_at};
use crate::sync_container_stale_projection_helpers::{NOW, World, folder_in};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TestRng, seed_container};

use super::executor::DefaultSyncLaneExecutor;
use super::projections_wire::HeldProjectionCitations;
use super::step_projection_checkpoints::accept_container_projection;
use super::step_repair_stale_tests::lane_of;

fn move_intent(world: &mut World) -> LocalIntentRecord {
    get_local_intent(&mut world.db, LocalIntentLane::ContainerMove, "ctr-child")
        .unwrap()
        .unwrap()
}

fn park_move(
    world: &mut World,
    status: LocalIntentSyncStatus,
    code: &str,
    err: &str,
) -> LocalIntentRecord {
    let cur = move_intent(world);
    let rec = RecordIntentErrorCas {
        lane: LocalIntentLane::ContainerMove,
        subject_id: "ctr-child",
        expected_id: &cur.id,
        expected_updated_at: &cur.updated_at,
        sync_status: status,
        failure_code: Some(code),
        last_error: err,
        hold: Some(&LocalIntentHold::None),
        now_iso: NOW,
    };
    assert!(record_local_intent_error_cas(&mut world.db, &rec).unwrap());
    move_intent(world)
}

fn replay_once(
    world: &mut World,
    exec: &mut DefaultSyncLaneExecutor,
    intent: &LocalIntentRecord,
    served: &[&Value],
) -> ContainerMoveReplayOutcome {
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if !served.is_empty() && req.url.ends_with("/containers/writer-projections/query") {
            return encode_container_query_response(served);
        }
        status_resp(200, &json!({}))
    });
    let clock = FixedClock(2_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    replay_container_move_intent(
        exec,
        &mut world.db,
        &mut client,
        &PureRustBulkCrypto,
        &mut SplitMixRng(14),
        &mut held,
        intent,
        NOW,
    )
    .unwrap()
}

#[test]
fn permission_loss_on_a_2fa_move_replaces_its_code_with_move_access_denied() {
    let mut world = World::new();
    let writer = world.child_shared.clone();
    let other = world.other.writer_projection.clone();
    let raw_next = folder_in(&mut TestRng(78), &other, "ctr-next", &world.alice);
    let (next, _) = share_container_at(
        &mut SplitMixRng(13),
        &raw_next,
        &world.alice,
        &world.bob,
        "write",
        NOW,
    );
    let mut exec = lane_of(&world.bob);
    exec.signer_public_keys = signer_keys_for(&[&world.alice, &world.bob]);
    exec.register_user_target(world.alice.target.clone());
    exec.register_user_target(world.bob.target.clone());
    accept_container_projection(
        &mut world.db,
        &other,
        &world.alice.author,
        &exec.signer_public_keys,
        &StringMap::new(),
        NOW,
    )
    .unwrap();
    seed_container(&mut world.db, "ctr-other", "org-1", None, true);
    seed_container(
        &mut world.db,
        "ctr-child",
        "org-1",
        Some("ctr-other"),
        false,
    );
    seed_container(&mut world.db, "ctr-next", "org-1", Some("ctr-other"), false);
    let _ = move_container(
        &mut world.db,
        &mut TestRng(79),
        "ctr-child",
        "ctr-next",
        NOW,
    )
    .unwrap();
    assert_eq!(
        classify_refused_move(&move_intent(&mut world)),
        RefusedMoveState::Fresh
    );
    let parked = park_move(
        &mut world,
        LocalIntentSyncStatus::Denied,
        "two_factor_required",
        "2fa",
    );
    assert_eq!(
        classify_refused_move(&parked),
        RefusedMoveState::ParkedDenied
    );
    assert_eq!(
        transition_refused_move(RefusedMoveState::ParkedDenied, RefusedMoveEvent::Wake),
        Some(RefusedMoveState::WokenForRetry)
    );
    assert_eq!(
        wake_two_factor_denied_intents(&mut world.db, NOW).unwrap(),
        1
    );
    let woken = move_intent(&mut world);
    assert_eq!(
        classify_refused_move(&woken),
        RefusedMoveState::WokenForRetry
    );
    assert!(matches!(
        woken.hold,
        LocalIntentHold::Held { ref kind, .. } if kind == WOKEN_REFUSED_MOVE_HOLD_KIND
    ));

    assert_eq!(
        replay_once(&mut world, &mut exec, &woken, &[&writer, &next]),
        ContainerMoveReplayOutcome::Parked
    );
    let denied = move_intent(&mut world);
    assert_eq!(
        (
            denied.sync_status,
            denied.failure_code.as_deref(),
            denied.hold
        ),
        (
            LocalIntentSyncStatus::Denied,
            Some("move_access_denied"),
            LocalIntentHold::None
        )
    );
    assert_eq!(
        wake_two_factor_denied_intents(&mut world.db, NOW).unwrap(),
        0
    );
}

#[test]
fn non_woken_move_with_prior_error_and_missing_destination_parks_unavailable() {
    let mut world = World::new();
    let mut exec = lane_of(&world.alice);
    seed_container(&mut world.db, "ctr-root", "org-1", None, true);
    seed_container(&mut world.db, "ctr-child", "org-1", Some("ctr-root"), false);
    seed_container(&mut world.db, "ctr-gone", "org-1", Some("ctr-root"), false);
    let _ = move_container(
        &mut world.db,
        &mut TestRng(80),
        "ctr-child",
        "ctr-gone",
        NOW,
    )
    .unwrap();
    let pending = park_move(
        &mut world,
        LocalIntentSyncStatus::Pending,
        "transient_retry",
        "retry",
    );
    assert_eq!(classify_refused_move(&pending), RefusedMoveState::Fresh);
    let del = SqlQuery {
        sql: r#"DELETE FROM "containers" WHERE id = ?1"#.to_owned(),
        bindings: vec![SqlValue::Text("ctr-gone".to_owned())],
    };
    let _ = world.db.exec(&del).unwrap();

    assert_eq!(
        replay_once(&mut world, &mut exec, &pending, &[]),
        ContainerMoveReplayOutcome::Parked
    );
    let parked = move_intent(&mut world);
    assert_eq!(
        (parked.sync_status, parked.failure_code.as_deref()),
        (
            LocalIntentSyncStatus::Unavailable,
            Some("missing_local_container")
        )
    );
}
