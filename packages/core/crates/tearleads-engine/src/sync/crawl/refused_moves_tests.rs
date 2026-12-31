//! Regression tests for explicit refused-move wake holds, permission-loss
//! recoding on woken 2FA moves, and missing-destination parking status.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::atomic::{AtomicUsize, Ordering};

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
use crate::sync::SyncError;
use crate::sync::mutations::{ContainerMoveReplayOutcome, replay_container_move_intent};
use crate::sync::refused_moves::{
    RefusedMoveEvent, RefusedMoveState, classify_refused_move, transition_refused_move,
};
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_at,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, World, folder_in};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TestRng, seed_container};

use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;

pub(in crate::sync) fn move_intent(world: &mut World) -> LocalIntentRecord {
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

pub(in crate::sync) fn replay_with<F>(
    world: &mut World,
    exec: &mut DefaultSyncLaneExecutor,
    intent: &LocalIntentRecord,
    handler: F,
) -> Result<ContainerMoveReplayOutcome, SyncError>
where
    F: Fn(&HttpRequest) -> tearleads_client::ports::HttpResponse,
{
    let mut http = DynamicMockHttp::new(handler);
    let clock = FixedClock(2_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let (mut rng, mut held) = (SplitMixRng(14), HeldProjectionCitations::default());
    replay_container_move_intent(
        &mut crate::sync::MutationPorts::new(
            exec,
            &mut world.db,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        ),
        intent,
        NOW,
    )
}

pub(in crate::sync) fn replay_once(
    world: &mut World,
    exec: &mut DefaultSyncLaneExecutor,
    intent: &LocalIntentRecord,
    served: &[&Value],
) -> ContainerMoveReplayOutcome {
    replay_with(world, exec, intent, |req| {
        if !served.is_empty() && req.url.ends_with("/containers/writer-projections/query") {
            return encode_container_query_response(served);
        }
        status_resp(200, &json!({}))
    })
    .unwrap()
}

pub(in crate::sync) fn seed_moved_child(world: &mut World, root: &str, dest: &str, seed: u8) {
    seed_container(&mut world.db, root, "org-1", None, true);
    seed_container(&mut world.db, "ctr-child", "org-1", Some(root), false);
    seed_container(&mut world.db, dest, "org-1", Some(root), false);
    let _ = move_container(&mut world.db, &mut TestRng(seed), "ctr-child", dest, NOW).unwrap();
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
        crate::sync::ServedProjectionRef::from_wire(&other),
        &world.alice.author,
        &exec.signer_public_keys,
        &StringMap::new(),
        NOW,
    )
    .unwrap();
    seed_moved_child(&mut world, "ctr-other", "ctr-next", 79);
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
    seed_moved_child(&mut world, "ctr-root", "ctr-gone", 80);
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

fn replay_woken_err(responses: &[(u16, Value)]) -> (SyncError, usize, RefusedMoveState) {
    let mut world = World::new();
    let mut exec = lane_of(&world.alice);
    seed_moved_child(&mut world, "ctr-root", "ctr-dest", 81);
    let _ = park_move(
        &mut world,
        LocalIntentSyncStatus::Denied,
        "two_factor_required",
        "2fa",
    );
    assert_eq!(
        wake_two_factor_denied_intents(&mut world.db, NOW).unwrap(),
        1
    );
    let woken = move_intent(&mut world);
    let calls = AtomicUsize::new(0);
    let err = replay_with(&mut world, &mut exec, &woken, |_| {
        let idx = calls.fetch_add(1, Ordering::SeqCst);
        let (code, body) = &responses[idx.min(responses.len() - 1)];
        status_resp(*code, body)
    })
    .unwrap_err();
    (
        err,
        calls.load(Ordering::SeqCst),
        classify_refused_move(&move_intent(&mut world)),
    )
}

#[test]
fn woken_move_transient_503_on_batch_or_fallback_keeps_woken_move_pending() {
    let err503 = (503, json!({ "error": "unavailable" }));
    let (err, calls, state) = replay_woken_err(std::slice::from_ref(&err503));
    assert!(matches!(err, SyncError::HttpStatus(http) if http.status == 503));
    assert_eq!(
        (calls, state),
        (1, RefusedMoveState::WokenForRetry),
        "batch 503 must not send a fallback request"
    );

    let err404 = (
        404,
        json!({ "code": "container_not_found", "error": "gone" }),
    );
    let (err, calls, state) = replay_woken_err(&[err404, err503]);
    assert!(matches!(err, SyncError::HttpStatus(http) if http.status == 503));
    assert_eq!(
        (calls, state),
        (2, RefusedMoveState::WokenForRetry),
        "fallback 503 must propagate instead of parking"
    );
}

#[test]
fn refused_move_transition_table_covers_every_state_and_event() {
    use RefusedMoveEvent as E;
    use RefusedMoveState as S;
    let cases = [
        (S::Fresh, E::Wake, None),
        (S::Fresh, E::ParkDenied, Some(S::ParkedDenied)),
        (S::Fresh, E::ParkMissingLocal, Some(S::ParkedMissingLocal)),
        (S::ParkedDenied, E::Wake, Some(S::WokenForRetry)),
        (S::ParkedDenied, E::ParkDenied, Some(S::ParkedDenied)),
        (S::ParkedDenied, E::ParkMissingLocal, None),
        (S::ParkedMissingLocal, E::Wake, Some(S::WokenForRetry)),
        (S::ParkedMissingLocal, E::ParkDenied, Some(S::ParkedDenied)),
        (
            S::ParkedMissingLocal,
            E::ParkMissingLocal,
            Some(S::ParkedMissingLocal),
        ),
        (S::TerminalStructuralLimit, E::Wake, None),
        (S::TerminalStructuralLimit, E::ParkDenied, None),
        (S::TerminalStructuralLimit, E::ParkMissingLocal, None),
        (S::WokenForRetry, E::Wake, None),
        (S::WokenForRetry, E::ParkDenied, Some(S::ParkedDenied)),
        (
            S::WokenForRetry,
            E::ParkMissingLocal,
            Some(S::ParkedMissingLocal),
        ),
        (S::Cancelled, E::Wake, None),
        (S::Cancelled, E::ParkDenied, None),
        (S::Cancelled, E::ParkMissingLocal, None),
    ];
    for (state, event, expected) in cases {
        assert_eq!(
            transition_refused_move(state, event),
            expected,
            "transition({state:?}, {event:?})"
        );
    }
}

#[test]
fn classify_refused_move_distinguishes_missing_local_and_deleted_unavailable_moves() {
    let mut world = World::new();
    seed_moved_child(&mut world, "ctr-root", "ctr-dest", 82);
    let missing = park_move(
        &mut world,
        LocalIntentSyncStatus::Unavailable,
        "missing_local_container",
        "Destination folder is missing locally",
    );
    assert_eq!(
        classify_refused_move(&missing),
        RefusedMoveState::ParkedMissingLocal
    );
    let deleted = park_move(
        &mut world,
        LocalIntentSyncStatus::Unavailable,
        "destination_deleted",
        "Container not found",
    );
    assert_eq!(classify_refused_move(&deleted), RefusedMoveState::Fresh);
    let mut cancelled = missing;
    cancelled.hold = LocalIntentHold::Held {
        kind: tearleads_client::repos::intents::CANCELLED_HOLD_KIND.to_owned(),
        since: NOW.to_owned(),
    };
    assert_eq!(
        classify_refused_move(&cancelled),
        RefusedMoveState::Cancelled
    );
}

#[test]
fn structural_limits_classify_park_and_never_wake() {
    use crate::sync::mutations::wire_types::{
        CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED, CODE_CONTAINER_PATH_TOO_DEEP,
        classify_parkable_intent_http_error,
    };
    use crate::sync::refused_moves::{list_parked_refused_folder_moves, wake_refused_folder_moves};
    use crate::sync::transport::coordinator_types::classify_sync_error;
    use tearleads_client::sync::attention::SyncRefusalCode;

    assert_eq!(
        classify_sync_error(&SyncError::ContainerPathTooDeep),
        Some(SyncRefusalCode::PathTooDeep)
    );
    assert_eq!(
        classify_sync_error(&SyncError::ContainerCarriedRekeyLimit),
        Some(SyncRefusalCode::CarriedRekeyLimitReached)
    );
    assert_eq!(
        classify_sync_error(&SyncError::ContainerMoveCycle),
        Some(SyncRefusalCode::ContainerCycle)
    );
    for (err, expected) in [
        (SyncError::ContainerPathTooDeep, "path_too_deep"),
        (SyncError::ContainerMoveCycle, "container_cycle"),
        (
            SyncError::ContainerCarriedRekeyLimit,
            "carried_rekey_limit_reached",
        ),
        (
            SyncError::http_status(
                409,
                Some(CODE_CONTAINER_PATH_TOO_DEEP.to_owned()),
                "deep".to_owned(),
                None,
                None,
            ),
            "path_too_deep",
        ),
        (
            SyncError::http_status(
                409,
                Some(CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED.to_owned()),
                "too many".to_owned(),
                None,
                None,
            ),
            "carried_rekey_limit_reached",
        ),
    ] {
        assert_eq!(
            classify_parkable_intent_http_error(&err, "write_access_denied"),
            Some((LocalIntentSyncStatus::Blocked, expected)),
            "{err}"
        );
    }

    for code in [
        "path_too_deep",
        "carried_rekey_limit_reached",
        "container_cycle",
    ] {
        let mut world = World::new();
        seed_moved_child(&mut world, "ctr-root", "ctr-dest", 82);
        let parked = park_move(&mut world, LocalIntentSyncStatus::Denied, code, "limit");
        assert_eq!(
            classify_refused_move(&parked),
            RefusedMoveState::TerminalStructuralLimit
        );
        assert_eq!(
            list_parked_refused_folder_moves(&mut world.db)
                .unwrap()
                .len(),
            0
        );
        assert!(!wake_refused_folder_moves(&mut world.db, Some("ctr-child"), NOW).unwrap());
        assert!(!wake_refused_folder_moves(&mut world.db, None, NOW).unwrap());
        let still = move_intent(&mut world);
        assert_eq!(still.sync_status, LocalIntentSyncStatus::Denied);
        assert_eq!(still.failure_code.as_deref(), Some(code));
    }
}
