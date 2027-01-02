//! Regression and failure-isolation tests for descendant re-citation across
//! container move replay and synchronous ancestor KEK repair.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use std::borrow::Cow;
use std::cell::RefCell;

use serde_json::Value;
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_core::canonical::StringMap;

use crate::admin::granted_folders::{RenewAncestorPorts, renew_returned_ancestor};
use crate::blobs::PureRustBulkCrypto;
use crate::editing::move_container as queue_move_container;
use crate::sync::mutations::VerifiedWriterProjection;
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, World, folder_in};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, ack_from_mutation_request, authed_mock_client, make_ctx,
    signer_keys_for,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TestRng};

use crate::sync::SyncError;
use crate::sync::mutations::ancestor_repair::{
    RotationLeaf, projection_for_rotation, projection_for_wrapping,
};
use crate::sync::mutations::{
    ContainerMoveReplayOutcome, ContainerMutationContext, projection_with_current_ancestors,
    rekey_container, replay_container_move_intent,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::trust::people_with_newer_keys::RESERVED_WORKFLOW_STEPS_AFTER_REPAIR;
use crate::sync::trust::recite_test_fixtures::{
    BudgetedHttp, StaleTreeFixture, assert_denied_leaf_recited_sib, handle_deny_leaf_tree_http,
    handle_leaf_rekey_error_tree_http, handle_tree_http, leaf_bundle, recite_ack_for,
    seed_pinned_projection,
};

fn handle_move_base_request(
    req: &HttpRequest,
    body: &Value,
    next: &Value,
    child_proj: &Value,
    move_hash: Option<&RefCell<Option<String>>>,
) -> Option<HttpResponse> {
    if req.url.ends_with("/containers/writer-projections/query") {
        let asked = body["containerIds"].as_array().unwrap();
        let found: Vec<&Value> = asked
            .iter()
            .map(|id| if id == "ctr-next" { next } else { child_proj })
            .collect();
        return Some(encode_container_query_response(&found));
    }
    if req.url.ends_with("/containers/ctr-child/move") {
        let prev_st = &leaf_bundle(child_proj)["state"];
        let ack = ack_from_mutation_request(body, Some(prev_st), None, Some("ctr-next"), None);
        if let Some(slot) = move_hash {
            *slot.borrow_mut() = Some(
                ack["manifestHead"]["manifestHash"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
            );
        }
        return Some(json_resp(200, &ack));
    }
    None
}

fn run_move_replay_settled<H: HttpPort>(
    world: &mut World,
    exec: &mut DefaultSyncLaneExecutor,
    http: &mut H,
    intent: &tearleads_client::repos::intents::LocalIntentRecord,
    seed: u64,
) {
    let clock = FixedClock(2_000);
    let mut client = authed_mock_client(http, &clock);
    let mut rng = SplitMixRng(seed);
    let mut held = HeldProjectionCitations::default();
    let mut ports = crate::sync::MutationPorts::new(
        exec,
        &mut world.db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    let out = replay_container_move_intent(&mut ports, intent, NOW).unwrap();
    assert_eq!(out, ContainerMoveReplayOutcome::Settled);
}

fn prepare_move_replay(
    world: &mut World,
    seed: u8,
) -> (
    tearleads_client::repos::intents::LocalIntentRecord,
    DefaultSyncLaneExecutor,
) {
    queue_move_container(
        &mut world.db,
        &mut TestRng(seed),
        "ctr-child",
        "ctr-next",
        NOW,
    )
    .unwrap();
    let intent = get_local_intent(&mut world.db, LocalIntentLane::ContainerMove, "ctr-child")
        .unwrap()
        .unwrap();
    let mut exec = lane_of(&world.alice);
    exec.register_user_target(world.alice.target.clone());
    (intent, exec)
}

fn run_move_replay_with_descendant(forge_recite: bool, queue_nested_move: bool) {
    let mut world = World::up_to_date();
    let parent = &world.other.writer_projection;
    let next = folder_in(&mut TestRng(71), parent, "ctr-next", &world.alice);
    let grandchild = folder_in(
        &mut TestRng(72),
        &world.child_current,
        "ctr-grandchild",
        &world.alice,
    );
    seed_pinned_projection(&mut world.db, "org-1", &next);
    seed_pinned_projection(&mut world.db, "org-1", &grandchild);

    let (intent, mut exec) = prepare_move_replay(&mut world, 73);
    if queue_nested_move {
        // Sorts before `ctr-grandchild`: its local `parent_id` moves to `ctr-child` while
        // its signed parent stays `ctr-other`, so naive reciting would record a false incident.
        let moving = folder_in(
            &mut TestRng(78),
            &world.other.writer_projection,
            "ctr-aaa-moving",
            &world.alice,
        );
        seed_pinned_projection(&mut world.db, "org-1", &moving);
        queue_move_container(
            &mut world.db,
            &mut TestRng(79),
            "ctr-aaa-moving",
            "ctr-child",
            NOW,
        )
        .unwrap();
    }
    exec.prime_verified_container_projection("ctr-grandchild".to_owned(), grandchild.clone());

    let child_proj = world.child_current.clone();
    let grandchild_leaf = leaf_bundle(&grandchild).clone();
    let move_hash = RefCell::new(None::<String>);
    let recite_deps = RefCell::new(Vec::<String>::new());
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        if let Some(resp) =
            handle_move_base_request(req, &body, &next, &child_proj, Some(&move_hash))
        {
            return resp;
        }
        if req.url.ends_with("/containers/ctr-grandchild/recite") {
            let deps: Vec<String> = body["event"]["dependencyManifestHashes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_owned())
                .collect();
            *recite_deps.borrow_mut() = deps;
            return json_resp(
                200,
                &recite_ack_for(&body, &grandchild_leaf, NOW, forge_recite),
            );
        }
        panic!("unexpected request {}", req.url);
    });
    run_move_replay_settled(&mut world, &mut exec, &mut http, &intent, 0xA11CE);
    assert!(
        get_local_intent(&mut world.db, LocalIntentLane::ContainerMove, "ctr-child")
            .unwrap()
            .is_none()
    );
    let post_move_hash = move_hash.into_inner().expect("move was sent");
    let deps = recite_deps.into_inner();
    assert!(
        deps.contains(&post_move_hash),
        "missing post-move hash {post_move_hash}: {deps:?}"
    );
    let cp = get_access_manifest_checkpoint(&mut world.db, "container", "org-1", "ctr-grandchild")
        .unwrap()
        .unwrap();
    if forge_recite {
        assert_eq!(cp.epoch, 1, "forged recite must roll back local checkpoint");
        let incidents = list_security_incidents(&mut world.db, 10).unwrap();
        assert!(
            incidents
                .iter()
                .any(|i| i.operation == "container.recite" && i.code == "hash_mismatch"),
            "expected container.recite hash_mismatch incident: {incidents:?}"
        );
    } else {
        assert_eq!(cp.epoch, 2, "recite must advance grandchild checkpoint");
        assert!(
            exec.cached_verified_container_projection("ctr-grandchild")
                .is_none()
        );
        assert_eq!(
            list_security_incidents(&mut world.db, 10).unwrap(),
            Vec::new()
        );
    }
}

#[test]
fn move_replay_recites_pinned_descendant_and_evicts_cached_projection() {
    run_move_replay_with_descendant(false, false);
}

#[test]
fn move_replay_skips_descendant_with_queued_local_move_and_recites_sibling() {
    run_move_replay_with_descendant(false, true);
}

#[test]
fn move_replay_isolates_forged_recite_ack_and_records_incident() {
    run_move_replay_with_descendant(true, false);
}

#[test]
fn move_replay_stops_reciting_at_remaining_workflow_step_budget() {
    let mut world = World::up_to_date();
    let next = folder_in(
        &mut TestRng(74),
        &world.other.writer_projection,
        "ctr-next",
        &world.alice,
    );
    let g1 = folder_in(
        &mut TestRng(75),
        &world.child_current,
        "ctr-g1",
        &world.alice,
    );
    let g2 = folder_in(
        &mut TestRng(76),
        &world.child_current,
        "ctr-g2",
        &world.alice,
    );
    for proj in [&next, &g1, &g2] {
        seed_pinned_projection(&mut world.db, "org-1", proj);
    }
    let (intent, mut exec) = prepare_move_replay(&mut world, 77);
    let child_proj = world.child_current.clone();
    let g1_leaf = leaf_bundle(&g1).clone();
    let recited = RefCell::new(Vec::<String>::new());
    // 1 query + 1 move + 1 recite = 3 total steps; g2 must stop cleanly without exceeding budget.
    let mut http = BudgetedHttp {
        max_steps: 3,
        inner: DynamicMockHttp::new(|req: &HttpRequest| {
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            if let Some(resp) = handle_move_base_request(req, &body, &next, &child_proj, None) {
                return resp;
            }
            if req.url.ends_with("/containers/ctr-g1/recite") {
                recited.borrow_mut().push("ctr-g1".to_owned());
                return json_resp(200, &recite_ack_for(&body, &g1_leaf, NOW, false));
            }
            panic!("budget should have stopped before {}", req.url);
        }),
    };
    run_move_replay_settled(&mut world, &mut exec, &mut http, &intent, 0xB0D6);
    assert_eq!(http.inner.requests.len(), 3);
    drop(http);
    assert_eq!(recited.into_inner(), ["ctr-g1"]);
}

fn with_alice_repair_ctx<R>(
    fx: &mut StaleTreeFixture,
    f: impl FnOnce(
        &mut tearleads_sqlite::NativeSqliteConnection,
        &Value,
        &ContainerMutationContext<'_>,
    ) -> R,
) -> R {
    let caller_keys = fx.world.alice.caller_keys();
    let user_targets = StringMap::from([("alice".to_owned(), fx.world.alice.target.clone())]);
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&fx.world.alice, &fx.world.bob]);
    let ctx = make_ctx(
        &fx.world.alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    f(&mut fx.world.db, &fx.leaf_stale, &ctx)
}

#[derive(Clone, Copy)]
enum SyncRepairMode {
    Wrap,
    RenewAncestor,
    Share,
    Rekey,
    RenewForRotation,
}

fn run_sync_ancestor_repair(mode: SyncRepairMode) -> Vec<String> {
    run_ancestor_repair_within(mode, usize::MAX)
}

fn run_ancestor_repair_within(mode: SyncRepairMode, max_steps: usize) -> Vec<String> {
    let mut fx = StaleTreeFixture::new();
    let state = fx.state_cell();
    let mut http = BudgetedHttp {
        max_steps,
        inner: DynamicMockHttp::new(|req| handle_tree_http(&state, false, req)),
    };
    let clock = FixedClock(4_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut rng = TestRng(88);
    let mut held = HeldProjectionCitations::default();
    let mut known_keks = StringMap::new();
    let crypto = PureRustBulkCrypto;
    let sub = fx.sub.clone();
    with_alice_repair_ctx(&mut fx, |db, leaf_stale, ctx| match mode {
        SyncRepairMode::Wrap => {
            let _ = projection_for_wrapping(
                &mut crate::sync::mutations::SyncLanePorts::new(
                    db,
                    &mut client,
                    &crypto,
                    &mut rng,
                    &mut held,
                ),
                crate::sync::mutations::ContainerProjectionWire::from_wire(leaf_stale),
                ctx,
                &mut known_keks,
            )
            .unwrap()
            .expect("wrap repair should update stale path");
        }
        SyncRepairMode::RenewAncestor => {
            // `sub` has path [ctr-other, ctr-child, ctr-leaf, ctr-sub]; index 2 is ctr-leaf.
            let verified_sub = VerifiedWriterProjection::accept(db, ctx, sub.clone()).unwrap();
            let renewed = renew_returned_ancestor(
                &mut RenewAncestorPorts {
                    storage: db,
                    client: &mut client,
                    crypto: &crypto,
                    rng: &mut rng,
                    held: &mut held,
                },
                &verified_sub,
                2,
                ctx,
                &mut known_keks,
            )
            .unwrap();
            assert!(renewed, "returned ancestor ctr-leaf should be renewed");
        }
        SyncRepairMode::Share => {
            let _ = projection_with_current_ancestors(
                &mut crate::sync::mutations::SyncLanePorts::new(
                    db,
                    &mut client,
                    &crypto,
                    &mut rng,
                    &mut held,
                ),
                "ctr-leaf",
                leaf_stale.clone(),
                ctx,
                &mut known_keks,
            )
            .unwrap();
        }
        SyncRepairMode::Rekey => {
            let _ = rekey_container(
                &mut crate::sync::mutations::SyncLanePorts::new(
                    db,
                    &mut client,
                    &crypto,
                    &mut rng,
                    &mut held,
                ),
                crate::sync::mutations::ContainerProjectionWire::from_wire(leaf_stale),
                None,
                ctx,
                &mut known_keks,
            )
            .unwrap();
        }
        SyncRepairMode::RenewForRotation => {
            let _ = projection_for_rotation(
                &mut crate::sync::mutations::SyncLanePorts::new(
                    db,
                    &mut client,
                    &crypto,
                    &mut rng,
                    &mut held,
                ),
                Cow::Borrowed(leaf_stale),
                RotationLeaf::RenewLeaf,
                ctx,
                &mut known_keks,
            )
            .unwrap();
        }
    });
    state.into_inner().4
}

#[test]
fn ancestor_repair_recites_descendants_respecting_purpose_subtree_scope() {
    let all = [
        "rekey:ctr-child",
        "rekey:ctr-leaf",
        "recite:ctr-sib",
        "recite:ctr-sub",
    ];
    assert_eq!(run_sync_ancestor_repair(SyncRepairMode::Wrap), all);
    assert_eq!(run_sync_ancestor_repair(SyncRepairMode::RenewAncestor), all);
    assert_eq!(
        run_sync_ancestor_repair(SyncRepairMode::Share),
        ["rekey:ctr-child", "rekey:ctr-leaf", "recite:ctr-sib"]
    );
    assert_eq!(
        run_sync_ancestor_repair(SyncRepairMode::RenewForRotation),
        ["rekey:ctr-child", "rekey:ctr-leaf", "recite:ctr-sib"]
    );
    assert_eq!(
        run_sync_ancestor_repair(SyncRepairMode::Rekey),
        ["rekey:ctr-child", "recite:ctr-sib", "rekey:ctr-leaf"]
    );
}

#[test]
fn ancestor_repair_leaves_the_steps_of_the_change_it_is_for() {
    // Two folders are read and get a new key, and the lower one is read again. The change
    // then needs its own steps, and one more read.
    let needed = 5 + RESERVED_WORKFLOW_STEPS_AFTER_REPAIR + 1;
    let keys = ["rekey:ctr-child", "rekey:ctr-leaf"];
    assert_eq!(
        run_ancestor_repair_within(SyncRepairMode::Wrap, needed),
        keys
    );
    assert_eq!(
        run_ancestor_repair_within(SyncRepairMode::Wrap, needed + 1),
        [keys[0], keys[1], "recite:ctr-sib"]
    );
}

fn run_denied_leaf_wrap<H: HttpPort>(fx: &mut StaleTreeFixture, http: &mut H) -> SyncError {
    let clock = FixedClock(4_000);
    let mut client = authed_mock_client(http, &clock);
    let mut rng = TestRng(89);
    let mut held = HeldProjectionCitations::default();
    let mut known_keks = StringMap::new();
    with_alice_repair_ctx(fx, |db, leaf_stale, ctx| {
        projection_for_wrapping(
            &mut crate::sync::mutations::SyncLanePorts::new(
                db,
                &mut client,
                &PureRustBulkCrypto,
                &mut rng,
                &mut held,
            ),
            crate::sync::mutations::ContainerProjectionWire::from_wire(leaf_stale),
            ctx,
            &mut known_keks,
        )
    })
    .unwrap_err()
}

#[test]
fn ancestor_repair_recites_committed_ancestor_before_returning_error() {
    let mut fx = StaleTreeFixture::new();
    let state = fx.state_cell();
    let mut http = DynamicMockHttp::new(|req| handle_deny_leaf_tree_http(&state, req));
    let err = run_denied_leaf_wrap(&mut fx, &mut http);
    assert_denied_leaf_recited_sib(&err, state);
}

#[test]
fn ancestor_repair_error_path_respects_reserved_workflow_step_budget() {
    let mut fx = StaleTreeFixture::new();
    let state = fx.state_cell();
    // 4 steps reach the denied leaf rekey (query child, rekey child, query leaf, 403 leaf);
    // leaving only `RESERVED_WORKFLOW_STEPS_AFTER_REPAIR` must suppress optional recites.
    let mut http = BudgetedHttp {
        max_steps: 4 + RESERVED_WORKFLOW_STEPS_AFTER_REPAIR,
        inner: DynamicMockHttp::new(|req| handle_deny_leaf_tree_http(&state, req)),
    };
    let err = run_denied_leaf_wrap(&mut fx, &mut http);
    assert!(
        matches!(err, SyncError::ContainerKekRepairInaccessible { ref container_id } if container_id == "ctr-leaf"),
        "expected inaccessible leaf error, got {err:?}"
    );
    assert_eq!(state.into_inner().4, ["rekey:ctr-child", "deny:ctr-leaf"]);
}

#[test]
fn ancestor_repair_skips_recite_when_deeper_level_returns_500() {
    let mut fx = StaleTreeFixture::new();
    let state = fx.state_cell();
    let mut http = DynamicMockHttp::new(|req| {
        handle_leaf_rekey_error_tree_http(&state, 500, "err500", "internal", req)
    });
    let err = run_denied_leaf_wrap(&mut fx, &mut http);
    assert!(
        matches!(err, SyncError::HttpStatus(ref http) if http.status == 500),
        "expected HTTP 500 error, got {err:?}"
    );
    assert_eq!(state.into_inner().4, ["rekey:ctr-child", "err500:ctr-leaf"]);
}
