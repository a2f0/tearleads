#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_core::canonical::{
    KeyingHashDomain, StringMap, keying_domain_hash, parse_canonical_json,
};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use zeroize::Zeroizing;

use super::sync_container_query_helpers::{encode_container_query_response, share_container_at};
use super::sync_container_stale_projection_helpers::replay_move;
use super::sync_container_test_helpers::{
    ContainerCtxBundle, ContainerTestDb, ContainerTestEnv, DynamicMockHttp, SplitMixRng, UserActor,
    ack_from_mutation_request, authed_mock_client, make_child_plan, make_root_plan, status_resp,
};
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_kek::compute_container_kek_material_id;
use crate::sync::hex_lower;
use crate::sync::keys::epoch_keys::KeyringEntry;
use crate::sync::mutations::{
    ContainerProjectionWire, ContainerRotationPlan, ContainerRotationPlanInput, MoveMode,
    MovePlanOutcome, MovedContainerOutcome, build_container_move_plan, build_container_rekey_plan,
    build_container_revoke_plan, derive_container_manifest_from_state, move_container,
    recite_container, recite_held_descendants, rekey_container,
};
use crate::sync::projections_wire::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::TestRng;

#[test]
fn rekey_override_lineage_and_move_replay_depth_guards() {
    let mut env = ContainerTestDb::new("ctr-rekey-move", "client.db", 3, 3_000);
    let mut rng = TestRng(37);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let root_a = make_root_plan(&mut rng, "org-1", "ctr-root-a", &alice);
    let root_b = make_root_plan(&mut rng, "org-1", "ctr-root-b", &alice);
    let bundle = ContainerCtxBundle::alice_only(alice);
    let ctx = bundle.ctx();

    let rk2 = verify_rekey_override_lineage(
        ContainerTestEnv::new(&mut env.db, &mut rng, &mut env.held, &env.clock),
        &root_a,
        &ctx,
        &mut env.known_keks,
    );
    verify_move_replay_and_depth_guard(
        ContainerTestEnv::new(&mut env.db, &mut rng, &mut env.held, &env.clock),
        &bundle.alice,
        (&rk2.writer_projection, &root_b.writer_projection),
        &ctx,
        &mut env.known_keks,
    );
}

fn submit_rekey_ack(
    env: ContainerTestEnv<'_>,
    prev_state: Value,
    projection: &Value,
    keyring_override: Option<&[KeyringEntry]>,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> crate::sync::mutations::RotatedContainerResult {
    let (db, rng, held, clock) = env.parts();
    let crypto = &PureRustBulkCrypto;
    let mut http = DynamicMockHttp::new(move |req| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        json_resp(
            200,
            &ack_from_mutation_request(&body, Some(&prev_state), None, None, None),
        )
    });
    let mut client = authed_mock_client(&mut http, clock);
    let mut lane = crate::sync::mutations::SyncLanePorts::new(db, &mut client, crypto, rng, held);
    rekey_container(
        &mut lane,
        crate::sync::mutations::ContainerProjectionWire::from_wire(projection),
        keyring_override,
        ctx,
        known_keks,
    )
    .unwrap()
}

fn verify_rekey_override_lineage(
    env: ContainerTestEnv<'_>,
    root_a: &crate::sync::mutations::ContainerCreatePlan,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> crate::sync::mutations::RotatedContainerResult {
    let (db, rng, held, clock) = env.parts();
    let crypto = &PureRustBulkCrypto;
    let rk1 = submit_rekey_ack(
        ContainerTestEnv::new(db, rng, held, clock),
        root_a.head.state.clone(),
        &root_a.writer_projection,
        None,
        ctx,
        known_keks,
    );
    assert_eq!(rk1.ack.primary.container_kek.container_key_epoch, 2);

    // Stale override omitting epoch 1 -> ContainerKeyringOverrideStale (retryable).
    let mut http_unused = DynamicMockHttp::new(|req| panic!("unexpected HTTP {}", req.url));
    {
        let mut cu = authed_mock_client(&mut http_unused, clock);
        let mut lane = crate::sync::mutations::SyncLanePorts::new(db, &mut cu, crypto, rng, held);
        let rk1_wire =
            crate::sync::mutations::ContainerProjectionWire::from_wire(&rk1.writer_projection);
        assert!(matches!(
            rekey_container(&mut lane, rk1_wire, Some(&[]), ctx, known_keks),
            Err(SyncError::ContainerKeyringOverrideStale)
        ));

        // Forged outside-lineage override -> Keying(ObjectMismatch).
        let rogue_kek = Zeroizing::new([0xEE_u8; 32]);
        let rogue_ep = compute_container_kek_material_id("ctr-root-a", 1, &rogue_kek).unwrap();
        let forged_err = rekey_container(
            &mut lane,
            rk1_wire,
            Some(&[KeyringEntry {
                epoch: 1,
                name: rogue_ep,
                key: rogue_kek,
            }]),
            ctx,
            known_keks,
        )
        .unwrap_err();
        assert!(matches!(
            forged_err,
            SyncError::Keying(r) if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::ObjectMismatch))
        ));
    }

    // Complete valid override advances epoch 2 -> 3.
    let s2 = rk1.writer_projection["path"][0]["state"].clone();
    let rk2 = submit_rekey_ack(
        ContainerTestEnv::new(db, rng, held, clock),
        s2,
        &rk1.writer_projection,
        Some(&[KeyringEntry {
            epoch: 1,
            name: root_a.container_key_epoch_id.clone(),
            key: root_a.container_kek.clone(),
        }]),
        ctx,
        known_keks,
    );
    assert_eq!(rk2.ack.primary.container_kek.container_key_epoch, 3);
    rk2
}

fn assert_verified_move_access(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    moved: &crate::sync::mutations::RotatedContainerResult,
    expected_parent: &str,
    expected_level: &str,
) {
    assert_eq!(
        moved.ack.primary.head.parent_id.as_deref(),
        Some(expected_parent)
    );
    assert_eq!(
        tearleads_client::repos::listed_places::find_signed_access(
            db,
            &moved.ack.primary.head.container_id
        )
        .unwrap(),
        Some(expected_level)
    );
    assert_eq!(
        tearleads_client::repos::listed_places::compare_listed_access(
            db,
            &moved.ack.primary.head.container_id,
            "read",
        )
        .unwrap(),
        Some(expected_level)
    );
}

fn verify_move_replay_and_depth_guard(
    env: ContainerTestEnv<'_>,
    alice: &UserActor,
    (parent_proj, root_b_proj): (&Value, &Value),
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) {
    let (db, rng, held, clock) = env.parts();
    let crypto = &PureRustBulkCrypto;
    let child = make_child_plan(
        rng,
        parent_proj,
        ("ctr-movable", "meta-movable"),
        ctx,
        known_keks,
    )
    .unwrap();
    let mv_prev_state = child.head.state.clone();
    let mut http_mv = DynamicMockHttp::new(move |req| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        json_resp(
            200,
            &ack_from_mutation_request(&body, Some(&mv_prev_state), None, Some("ctr-root-b"), None),
        )
    });
    let moved = {
        let mut c_mv = authed_mock_client(&mut http_mv, clock);
        let mut lane = crate::sync::mutations::SyncLanePorts::new(db, &mut c_mv, crypto, rng, held);
        match move_container(
            &mut lane,
            crate::sync::mutations::ContainerProjectionWire::from_wire(&child.writer_projection),
            crate::sync::mutations::ContainerProjectionWire::from_wire(root_b_proj),
            MoveMode::Direct,
            ctx,
            known_keks,
        )
        .unwrap()
        {
            MovedContainerOutcome::Moved(r) => r,
            MovedContainerOutcome::AlreadyApplied(_) => panic!("expected fresh move"),
        }
    };
    assert_verified_move_access(db, &moved, "ctr-root-b", "admin");

    // Replay move against already-moved projection -> AlreadyApplied with ZERO POST /move!
    let moved_proj = moved.writer_projection.clone();
    let rb_proj = root_b_proj.clone();
    let mut http_replay = DynamicMockHttp::new(move |req| {
        assert!(req.url.ends_with("/containers/writer-projections/query"));
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let id = body["containerIds"][0].as_str().unwrap();
        if id == "ctr-movable" {
            encode_container_query_response(&[&moved_proj])
        } else {
            encode_container_query_response(&[&rb_proj])
        }
    });
    let replayed = {
        let mut c_rep = authed_mock_client(&mut http_replay, clock);
        let mut lane =
            crate::sync::mutations::SyncLanePorts::new(db, &mut c_rep, crypto, rng, held);
        replay_move(&mut lane, ["ctr-movable", "ctr-root-b"], ctx, known_keks).unwrap()
    };
    assert!(matches!(replayed, MovedContainerOutcome::AlreadyApplied(_)));

    // Depth-100 move refused with ContainerPathTooDeep!
    let mut deep_dest = root_b_proj.clone();
    let leaf_m = deep_dest["path"][0].clone();
    let leaf_k = deep_dest["containerKeks"][0].clone();
    deep_dest["path"] = Value::Array(vec![leaf_m; 100]);
    deep_dest["containerKeks"] = Value::Array(vec![leaf_k; 100]);
    let deep_err = build_container_move_plan(
        crypto,
        rng,
        &ContainerRotationPlanInput {
            projection: &child.writer_projection,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            known_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
        crate::sync::mutations::ContainerProjectionWire::from_wire(&deep_dest),
        false,
    )
    .unwrap_err();
    assert!(matches!(deep_err, SyncError::ContainerPathTooDeep));
}

#[test]
fn recite_container_pin_race_and_best_effort_descendants() {
    let mut env = ContainerTestDb::new("ctr-recite", "client.db", 7, 7_000);
    let mut rng = TestRng(71);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
    let root_b = make_root_plan(&mut rng, "org-1", "ctr-root-b", &alice);
    let bob_root = make_root_plan(&mut rng, "org-1", "ctr-bob-only", &bob);
    let other_org_root = make_root_plan(&mut rng, "org-other", "ctr-other-org", &alice);
    let bundle = ContainerCtxBundle::with_extras(alice, &[], &[&bob], StringMap::new());
    let ctx = bundle.ctx();

    let _ = advance_access_manifest_checkpoint(
        &mut env.db,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: "org-1".to_owned(),
            object_id: "ctr-root-b".to_owned(),
            epoch: 1,
            manifest_hash: root_b.head.manifest_hash.clone(),
            updated_at: ctx.now_iso.to_owned(),
        },
    )
    .unwrap();

    let rb_state = root_b.head.state.clone();
    let mut http_rec = DynamicMockHttp::new(move |req| respond_recite_request(&rb_state, req));
    let mut c_rec = authed_mock_client(&mut http_rec, &env.clock);
    let rb_wire =
        crate::sync::mutations::ContainerProjectionWire::from_wire(&root_b.writer_projection);
    let (rec_ack, persisted) =
        recite_container(&mut env.db, &mut c_rec, &mut rng, rb_wire, &ctx).unwrap();
    assert_eq!(rec_ack.manifest_epoch, 2);
    assert!(persisted);

    // Repeating recite against epoch-1 projection sees local pin at epoch 2 -> persisted = false!
    let (_, persisted_stale) =
        recite_container(&mut env.db, &mut c_rec, &mut rng, rb_wire, &ctx).unwrap();
    assert!(!persisted_stale);

    // Best-effort recite_held_descendants isolates non-admin AND cross-org (Keying(ObjectMismatch))
    // planning refusals while propagating SyncError::Crypto forgery refusals!
    let candidates = [
        bob_root.writer_projection,
        other_org_root.writer_projection,
        root_b.writer_projection.clone(),
    ];
    let recited_ids = recite_held_descendants(
        &mut env.db,
        &mut c_rec,
        &mut rng,
        crate::sync::mutations::ContainerProjectionSliceWire::from_slice(&candidates),
        &ctx,
    )
    .unwrap();
    assert_eq!(recited_ids, vec!["ctr-root-b".to_owned()]);

    let mut tampered = root_b.writer_projection.clone();
    tampered["path"][0]["state"]["epoch"] = json!(512);
    assert!(matches!(
        recite_held_descendants(
            &mut env.db,
            &mut c_rec,
            &mut rng,
            crate::sync::mutations::ContainerProjectionSliceWire::from_slice(&[tampered]),
            &ctx,
        ),
        Err(SyncError::Keying(_) | SyncError::Crypto(_))
    ));

    // HTTP 500 and 401 must propagate out of recite_held_descendants (not silently skipped).
    for (status, error_msg) in [(500_u16, "boom"), (401_u16, "expired")] {
        let mut http_err =
            DynamicMockHttp::new(move |_| status_resp(status, &json!({ "error": error_msg })));
        let mut c_err = authed_mock_client(&mut http_err, &env.clock);
        assert!(matches!(
            recite_held_descendants(
                &mut env.db,
                &mut c_err,
                &mut rng,
                crate::sync::mutations::ContainerProjectionSliceWire::from_slice(
                    std::slice::from_ref(&root_b.writer_projection)
                ),
                &ctx,
            ),
            Err(SyncError::HttpStatus(http)) if http.status == status
        ));
    }
}

fn respond_recite_request(
    rb_state: &Value,
    req: &tearleads_client::ports::HttpRequest,
) -> tearleads_client::ports::HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let ev = &body["event"];
    let ev_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&serde_json::to_string(ev).unwrap()).unwrap(),
    ));
    let mut st = rb_state.clone();
    st["epoch"] = json!(2);
    st["previousManifestHash"] = ev["previousManifestHash"].clone();
    st["eventHash"] = json!(ev_hash);
    let derived = derive_container_manifest_from_state(&st).unwrap();
    let full = json!({
        "event": { "body": body["body"], "event": ev, "eventHash": ev_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let digest =
        compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(&full).unwrap())
            .unwrap();
    json_resp(
        200,
        &json!({
            "bundleDigest": digest,
            "containerId": "ctr-root-b",
            "organizationId": "org-1",
            "parentId": Value::Null,
            "systemSlot": Value::Null,
            "manifestHead": { "epoch": 2, "manifestHash": derived.manifest_hash },
            "eventHash": ev_hash,
            "createdAt": "2026-04-01T00:00:00.000Z",
            "updatedAt": "2026-04-01T00:00:00.000Z",
        }),
    )
}

/// A rekey, a revocation and a move of a folder that Alice and Bob can use, all three
/// planned with the keyring `entries`.
fn plan_each_rotation(
    entries: Option<&[KeyringEntry]>,
) -> [Result<ContainerRotationPlan, SyncError>; 3] {
    let mut rng = TestRng(38);
    let [alice, bob] = [("alice", "dev-a"), ("bob", "dev-b")]
        .map(|(user, device)| UserActor::new(&mut rng, "org-1", user, device));
    let [root_a, root_b] =
        ["ctr-root-a", "ctr-root-b"].map(|id| make_root_plan(&mut rng, "org-1", id, &alice));
    let bundle = ContainerCtxBundle::with_extras(alice, &[&bob], &[], StringMap::new());
    let (ctx, known_keks) = (bundle.ctx(), StringMap::new());
    let ids = ("ctr-folder", "meta-folder");
    let folder = make_child_plan(&mut rng, &root_a.writer_projection, ids, &ctx, &known_keks);
    let (shared, _) = share_container_at(
        &mut SplitMixRng(39),
        &folder.unwrap().writer_projection,
        &bundle.alice,
        &bob,
        "write",
        ctx.now_iso,
    );
    let (crypto, checkpoints) = (&PureRustBulkCrypto, RecipientCheckpoints::none());
    let input = ContainerRotationPlanInput {
        projection: &shared,
        keyring_entries_override: entries,
        author: ctx.author,
        caller_keys: ctx.caller_keys,
        user_targets: ctx.user_targets,
        group_policies: ctx.group_policies,
        known_keks: &known_keks,
        signed_at: ctx.now_iso,
        checkpoints: &checkpoints,
    };
    let destination = ContainerProjectionWire::from_wire(&root_b.writer_projection);
    let moved = build_container_move_plan(crypto, &mut rng, &input, destination, false);
    [
        build_container_rekey_plan(crypto, &mut rng, &input),
        build_container_revoke_plan(crypto, &mut rng, &input, "user", "bob"),
        moved.map(|outcome| match outcome {
            MovePlanOutcome::Plan(plan) => *plan,
            MovePlanOutcome::AlreadyApplied(_) => panic!("the folder is not there yet"),
        }),
    ]
}

#[test]
fn a_rotation_notes_the_access_that_its_author_was_checked_for() {
    let noted = plan_each_rotation(None).map(|plan| plan.unwrap().head.effective_access_level);
    assert_eq!(noted, ["write", "admin", "admin"]);
}

#[test]
fn only_a_rekey_takes_a_rebuilt_keyring() {
    let key = Zeroizing::new([0xEE_u8; 32]);
    let foreign = [KeyringEntry {
        epoch: 1,
        name: compute_container_kek_material_id("ctr-folder", 1, &key).unwrap(),
        key,
    }];
    let [rekeyed, revoked, moved] = plan_each_rotation(Some(&foreign));
    assert!(matches!(rekeyed, Err(SyncError::Keying(_))), "{rekeyed:?}");
    revoked.unwrap();
    moved.unwrap();
}
