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

use super::sync_container_query_helpers::encode_container_query_response;
use super::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_kek::compute_container_kek_material_id;
use crate::sync::crypto_kek_seal::ContainerKekKeyringEntryInput;
use crate::sync::hex_lower;
use crate::sync::mutations::{
    ChildContainerCreateInput, ContainerRotationPlanInput, MovedContainerOutcome,
    build_child_container_create_plan, build_container_move_plan,
    derive_container_manifest_from_state, move_container, recite_container,
    recite_held_descendants, rekey_container, replay_move_container,
};
use crate::sync::projections_wire::{
    HeldProjectionCitations, compute_access_manifest_bundle_digest,
    to_served_access_manifest_bundle,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

#[test]
fn rekey_override_lineage_and_move_replay_depth_guards() {
    let dir = TempTestDir::new("ctr-rekey-move");
    let mut db = open_chacha_db(&dir, "client.db", 3);
    let mut rng = TestRng(37);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let root_a = make_root_plan(&mut rng, "org-1", "ctr-root-a", &alice);
    let root_b = make_root_plan(&mut rng, "org-1", "ctr-root-b", &alice);

    let caller_keys = alice.caller_keys();
    let mut user_targets = StringMap::new();
    user_targets.insert("alice".to_owned(), alice.target.clone());
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let mut known_keks = StringMap::new();
    let mut held = HeldProjectionCitations::default();
    let clock = FixedClock(3_000);

    let rk2 = verify_rekey_override_lineage(
        &mut db,
        &mut rng,
        &mut held,
        &clock,
        &root_a,
        &ctx,
        &mut known_keks,
    );
    verify_move_replay_and_depth_guard(
        &mut db,
        &mut rng,
        &mut held,
        &clock,
        &alice,
        &rk2.writer_projection,
        &root_b.writer_projection,
        &ctx,
        &mut known_keks,
    );
}

#[allow(clippy::too_many_arguments)]
fn verify_rekey_override_lineage(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    rng: &mut TestRng,
    held: &mut HeldProjectionCitations,
    clock: &FixedClock,
    root_a: &crate::sync::mutations::ContainerCreatePlan,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> crate::sync::mutations::RotatedContainerResult {
    let crypto = &PureRustBulkCrypto;
    let s1 = root_a.head.state.clone();
    let mut http1 = DynamicMockHttp::new(move |req| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        json_resp(
            200,
            &ack_from_mutation_request(&body, Some(&s1), None, None, None),
        )
    });
    let rk1 = {
        let mut c1 = authed_mock_client(&mut http1, clock);
        let mut lane = crate::sync::mutations::SyncLanePorts::new(db, &mut c1, crypto, rng, held);
        rekey_container(
            &mut lane,
            crate::sync::mutations::ContainerProjectionWire::from_wire(&root_a.writer_projection),
            None,
            ctx,
            known_keks,
        )
        .unwrap()
    };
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
            Some(&[ContainerKekKeyringEntryInput {
                container_key_epoch_id: rogue_ep,
                key_material: rogue_kek,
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
    let mut http2 = DynamicMockHttp::new(move |req| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        json_resp(
            200,
            &ack_from_mutation_request(&body, Some(&s2), None, None, None),
        )
    });
    let rk2 = {
        let mut c2 = authed_mock_client(&mut http2, clock);
        let mut lane = crate::sync::mutations::SyncLanePorts::new(db, &mut c2, crypto, rng, held);
        rekey_container(
            &mut lane,
            crate::sync::mutations::ContainerProjectionWire::from_wire(&rk1.writer_projection),
            Some(&[ContainerKekKeyringEntryInput {
                container_key_epoch_id: root_a.container_key_epoch_id.clone(),
                key_material: root_a.container_kek.clone(),
            }]),
            ctx,
            known_keks,
        )
        .unwrap()
    };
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
        moved.ack.primary.parent_id.as_deref(),
        Some(expected_parent)
    );
    assert_eq!(
        tearleads_client::repos::listed_places::find_signed_access(
            db,
            &moved.ack.primary.container_id
        )
        .unwrap(),
        Some(expected_level)
    );
    assert_eq!(
        tearleads_client::repos::listed_places::compare_listed_access(
            db,
            &moved.ack.primary.container_id,
            "read",
        )
        .unwrap(),
        Some(expected_level)
    );
}

#[allow(clippy::too_many_arguments)]
fn verify_move_replay_and_depth_guard(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    rng: &mut TestRng,
    held: &mut HeldProjectionCitations,
    clock: &FixedClock,
    alice: &UserActor,
    parent_proj: &Value,
    root_b_proj: &Value,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) {
    let crypto = &PureRustBulkCrypto;
    let child = build_child_container_create_plan(
        crypto,
        rng,
        &ChildContainerCreateInput {
            container_id: Some("ctr-movable"),
            metadata_document_id: Some("meta-movable"),
            system_slot: None,
            parent_projection: parent_proj,
            initial_group_grants: &[],
            author: &alice.author,
            caller_keys: ctx.caller_keys,
            group_policies: ctx.group_policies,
            known_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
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
            false,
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
        replay_move_container(&mut lane, "ctr-movable", "ctr-root-b", ctx, known_keks).unwrap()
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
    let dir = TempTestDir::new("ctr-recite");
    let mut db = open_chacha_db(&dir, "client.db", 7);
    let mut rng = TestRng(71);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
    let root_b = make_root_plan(&mut rng, "org-1", "ctr-root-b", &alice);
    let bob_root = make_root_plan(&mut rng, "org-1", "ctr-bob-only", &bob);
    let other_org_root = make_root_plan(&mut rng, "org-other", "ctr-other-org", &alice);

    let caller_keys = alice.caller_keys();
    let mut user_targets = StringMap::new();
    user_targets.insert("alice".to_owned(), alice.target.clone());
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&alice, &bob]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let clock = FixedClock(7_000);

    let _ = advance_access_manifest_checkpoint(
        &mut db,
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
    let mut c_rec = authed_mock_client(&mut http_rec, &clock);
    let rb_wire =
        crate::sync::mutations::ContainerProjectionWire::from_wire(&root_b.writer_projection);
    let (rec_ack, persisted) =
        recite_container(&mut db, &mut c_rec, &mut rng, rb_wire, &ctx).unwrap();
    assert_eq!(rec_ack.manifest_epoch, 2);
    assert!(persisted);

    // Repeating recite against epoch-1 projection sees local pin at epoch 2 -> persisted = false!
    let (_, persisted_stale) =
        recite_container(&mut db, &mut c_rec, &mut rng, rb_wire, &ctx).unwrap();
    assert!(!persisted_stale);

    // Best-effort recite_held_descendants isolates non-admin AND cross-org (Keying(ObjectMismatch))
    // planning refusals while propagating SyncError::Crypto forgery refusals!
    let candidates = [
        bob_root.writer_projection,
        other_org_root.writer_projection,
        root_b.writer_projection.clone(),
    ];
    let recited_ids = recite_held_descendants(
        &mut db,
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
            &mut db,
            &mut c_rec,
            &mut rng,
            crate::sync::mutations::ContainerProjectionSliceWire::from_slice(&[tampered]),
            &ctx,
        ),
        Err(SyncError::Keying(_) | SyncError::Crypto(_))
    ));

    // HTTP 500 and 401 must propagate out of recite_held_descendants (not silently skipped).
    let mut http_500 = DynamicMockHttp::new(|_| status_resp(500, &json!({ "error": "boom" })));
    let mut c_500 = authed_mock_client(&mut http_500, &clock);
    assert!(matches!(
        recite_held_descendants(
            &mut db,
            &mut c_500,
            &mut rng,
            crate::sync::mutations::ContainerProjectionSliceWire::from_slice(std::slice::from_ref(
                &root_b.writer_projection
            )),
            &ctx,
        ),
        Err(SyncError::HttpStatus(http)) if http.status == 500
    ));
    let mut http_401 = DynamicMockHttp::new(|_| status_resp(401, &json!({ "error": "expired" })));
    let mut c_401 = authed_mock_client(&mut http_401, &clock);
    assert!(matches!(
        recite_held_descendants(
            &mut db,
            &mut c_401,
            &mut rng,
            crate::sync::mutations::ContainerProjectionSliceWire::from_slice(&[
                root_b.writer_projection
            ]),
            &ctx,
        ),
        Err(SyncError::HttpStatus(http)) if http.status == 401
    ));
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
