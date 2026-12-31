#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_kem1024_keygen;
use zeroize::Zeroizing;

use super::sync_container_query_helpers::{
    encode_container_query_response, share_container_with_writer, sign_document_link_manifest,
};
use super::sync_container_stale_projection_helpers::folder_in;
use super::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_ctx, make_root_plan,
    signer_keys_for,
};
use super::sync_document_stale_heal_keyring_helpers::push_stale_heal_for_actor;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::document_sync_wire::WriterKeyMap;
use crate::sync::mutations::projection_verify::parse::{
    ContainerProjectionWire, ManifestBundleSliceWire,
};
use crate::sync::mutations::{
    ChildContainerCreateInput, ContainerCreatePlan, ContainerRotationPlanInput,
    ContainerShareRecipient, build_child_container_create_plan, build_container_rekey_plan,
    build_container_share_plan, build_metadata_document_create_plan,
    derive_container_manifest_from_state, plan_carried_descendant_rekeys, rekey_container,
    replay_move_container, unwrap_container_kek_path_for_mutation,
    verify_container_writer_projection,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

#[test]
fn forged_linked_public_path_key_duplicate_and_known_kek_mismatch_refused() {
    let mut key_rng = TestRng(83);
    let mut rng = SplitMixRng(0xA11C_E000_0000_0001);
    let alice = UserActor::new(&mut key_rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut key_rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(&mut key_rng, "org-1", "ctr-root", &alice);
    let other = make_root_plan(&mut key_rng, "org-1", "ctr-other", &bob);
    let signer_keys = signer_keys_for(&[&alice, &bob]);
    let known_keks = StringMap::new();
    let clock = FixedClock(8_000);
    let now = "2026-04-01T00:00:00.000Z";

    let doc_plan =
        build_metadata_document_create_plan(&mut rng, &root, &alice.author, now).unwrap();
    // Alice grants Bob `write` on ctr-root so Bob legitimately links doc into Bob's ctr-other
    // (leaving Alice without access to ctr-other, so ctr-other is a linked public path).
    let (root_shared, root_shared_mh) =
        share_container_with_writer(&mut rng, &root.writer_projection, &alice, &bob, now);
    let (doc_v2_manifest, doc_v2_mh) = sign_document_link_manifest(
        &mut rng,
        &doc_plan,
        &root_shared_mh,
        "ctr-other",
        &other.head.manifest_hash,
        &bob,
        now,
    );
    let targets = json!([
        {
            "containerId": "ctr-other",
            "containerManifestHash": other.head.manifest_hash,
            "containerKeyEpochId": other.container_key_epoch_id,
            "containerKeyEpoch": 1,
        },
        {
            "containerId": "ctr-root",
            "containerManifestHash": root_shared_mh,
            "containerKeyEpochId": root.container_key_epoch_id,
            "containerKeyEpoch": 1,
        },
    ]);
    let target_hash = compute_document_content_key_target_hash(&targets).unwrap();
    let mut stale_ckb = doc_plan.request["contentKeyBundle"].clone();
    stale_ckb["documentId"] = json!(doc_plan.document_id);
    let honest_proj = json!({
        "documentId": doc_plan.document_id,
        "documentManifest": doc_v2_manifest,
        "documentManifestHistory": [doc_plan.manifest_bundle],
        "authorizingContainerPaths": [root_shared],
        "linkedContainerPublicPaths": [{
            "containerId": "ctr-other",
            "containerKeyEpoch": 1,
            "path": other.writer_projection["path"],
        }],
        "contentKeyBundle": stale_ckb,
        "documentKekTargets": {
            "linkSetManifestHash": doc_v2_mh,
            "documentKeyTargetHash": target_hash,
            "targets": targets,
        },
    });

    let healed = push_stale_heal_for_actor(
        &mut rng,
        &clock,
        &honest_proj,
        &alice,
        &signer_keys,
        &known_keks,
        Some(("org-1", "bob")),
    )
    .unwrap();
    let unwrap_for = |plan: &ContainerCreatePlan| {
        let keks = StringMap::from([(
            plan.container_key_epoch_id.clone(),
            plan.container_kek.clone(),
        )]);
        unwrap_document_dek_from_targets(
            &doc_plan.document_id,
            2,
            &healed.content_key_commitment,
            healed.response_bundle["targets"].as_array(),
            &keks,
        )
        .unwrap()
        .unwrap()
    };
    assert_eq!(*unwrap_for(&other), *unwrap_for(&root));

    assert_forged_public_path_variants_refused(
        &clock,
        &mut rng,
        &alice,
        &root,
        &honest_proj,
        &signer_keys,
    );
}

fn assert_forged_public_path_variants_refused(
    clock: &FixedClock,
    rng: &mut SplitMixRng,
    alice: &UserActor,
    root: &ContainerCreatePlan,
    honest_proj: &Value,
    signer_keys: &WriterKeyMap,
) {
    let empty_keks = StringMap::new();

    // 1. Server swaps linkedContainerPublicPaths containerKeyPublicKey (even recomputing manifestHash!).
    let mut forged = honest_proj.clone();
    let mut seed = [0_u8; 64];
    tearleads_client::ports::RngPort::fill_bytes(rng, &mut seed).unwrap();
    let (attacker_pk, _) = ml_kem1024_keygen(&seed).unwrap();
    let mut bad_state = forged["linkedContainerPublicPaths"][0]["path"][0]["state"].clone();
    bad_state["containerKeyPublicKey"] = json!(encode_canonical_base64(&attacker_pk));
    let rederived = derive_container_manifest_from_state(&bad_state).unwrap();
    forged["linkedContainerPublicPaths"][0]["path"][0]["state"] = rederived.state;
    forged["linkedContainerPublicPaths"][0]["path"][0]["manifest"] = rederived.manifest;
    forged["linkedContainerPublicPaths"][0]["path"][0]["manifestHash"] =
        json!(rederived.manifest_hash);
    forged["documentKekTargets"]["targets"][0]["containerManifestHash"] =
        json!(rederived.manifest_hash);
    forged["documentKekTargets"]["documentKeyTargetHash"] = json!(
        compute_document_content_key_target_hash(&forged["documentKekTargets"]["targets"]).unwrap()
    );
    assert!(matches!(
        push_stale_heal_for_actor(
            rng,
            clock,
            &forged,
            alice,
            signer_keys,
            &empty_keks,
            Some(("org-1", "bob")),
        ),
        Err(SyncError::Keying(_) | SyncError::Crypto(_))
    ));

    // 2. Untrusted signer on linkedContainerPublicPaths is refused.
    let alice_only_keys = signer_keys_for(&[alice]);
    assert!(matches!(
        push_stale_heal_for_actor(
            rng,
            clock,
            honest_proj,
            alice,
            &alice_only_keys,
            &empty_keks,
            Some(("org-1", "bob")),
        ),
        Err(SyncError::Crypto(_))
    ));

    // 3. Duplicate container in linkedContainerPublicPaths duplicating authorizingContainerPaths is refused.
    let mut dup = honest_proj.clone();
    dup["linkedContainerPublicPaths"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "containerId": "ctr-root",
            "containerKeyEpoch": 1,
            "path": root.writer_projection["path"],
        }));
    assert!(matches!(
        push_stale_heal_for_actor(
            rng,
            clock,
            &dup,
            alice,
            signer_keys,
            &empty_keks,
            Some(("org-1", "bob")),
        ),
        Err(SyncError::Crypto(_))
    ));

    // 4. Mismatched known_keks propagates SyncError::Crypto (never silently swallowed).
    let mut bad_keks = StringMap::new();
    bad_keks.insert(
        root.container_key_epoch_id.clone(),
        Zeroizing::new([0xFF_u8; 32]),
    );
    assert!(matches!(
        push_stale_heal_for_actor(
            rng,
            clock,
            honest_proj,
            alice,
            signer_keys,
            &bad_keks,
            Some(("org-1", "bob")),
        ),
        Err(SyncError::Crypto(_))
    ));
}

fn forge_container_public_key(proj: &Value) -> Value {
    let (attacker_pk, _) = ml_kem1024_keygen(&[0x77_u8; 64]).unwrap();
    let mut forged = proj.clone();
    let last = forged["path"].as_array().unwrap().len() - 1;
    let mut forged_state = forged["path"][last]["state"].clone();
    forged_state["containerKeyPublicKey"] = json!(encode_canonical_base64(&attacker_pk));
    let forged_derived = derive_container_manifest_from_state(&forged_state).unwrap();
    forged["path"][last]["state"] = forged_derived.state;
    forged["path"][last]["manifest"] = forged_derived.manifest;
    forged["path"][last]["manifestHash"] = json!(forged_derived.manifest_hash);
    forged
}

#[test]
fn forged_container_public_key_and_grant_history_refused_across_workflows() {
    let dir = TempTestDir::new("ctr-sec-forged");
    let mut db = open_chacha_db(&dir, "client.db", 9);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(91);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::from([("alice".to_owned(), alice.target.clone())]);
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
    let clock = FixedClock(9_000);
    let forged_root = forge_container_public_key(&root.writer_projection);

    let forged_wire = crate::sync::mutations::ContainerProjectionWire::from_wire(&forged_root);
    assert!(matches!(
        unwrap_container_kek_path_for_mutation(&crypto, forged_wire, &caller_keys, &known_keks),
        Err(SyncError::Crypto(_))
    ));
    assert!(matches!(
        build_child_container_create_plan(
            &crypto,
            &mut rng,
            &ChildContainerCreateInput {
                container_id: Some("ctr-c"),
                metadata_document_id: Some("meta-c"),
                system_slot: None,
                parent_projection: &forged_root,
                initial_group_grants: &[],
                author: &alice.author,
                caller_keys: &caller_keys,
                group_policies: &group_policies,
                known_keks: &known_keks,
                signed_at: ctx.now_iso,
                checkpoints: &RecipientCheckpoints::none(),
            },
        ),
        Err(SyncError::Crypto(_))
    ));

    let mut http_unused = DynamicMockHttp::new(|req| panic!("unexpected HTTP {}", req.url));
    {
        let mut cu = authed_mock_client(&mut http_unused, &clock);
        let mut lane = crate::sync::mutations::SyncLanePorts::new(
            &mut db, &mut cu, &crypto, &mut rng, &mut held,
        );
        assert!(matches!(
            rekey_container(
                &mut lane,
                ContainerProjectionWire::from_wire(&forged_root),
                None,
                &ctx,
                &mut known_keks,
            ),
            Err(SyncError::Keying(_) | SyncError::Crypto(_))
        ));
    }
    let fr_replay = forged_root.clone();
    let mut http_replay =
        DynamicMockHttp::new(move |_| encode_container_query_response(&[&fr_replay]));
    {
        let mut cr = authed_mock_client(&mut http_replay, &clock);
        let mut lane = crate::sync::mutations::SyncLanePorts::new(
            &mut db, &mut cr, &crypto, &mut rng, &mut held,
        );
        assert!(matches!(
            replay_move_container(&mut lane, "ctr-root", "ctr-dest", &ctx, &mut known_keks),
            Err(SyncError::Keying(_) | SyncError::Crypto(_))
        ));
    }

    assert_forged_carried_and_missing_grant_history_refused(
        &mut db,
        &mut rng,
        &mut held,
        &clock,
        &alice,
        &bob,
        &root,
        forged_root,
        &ctx,
        &known_keks,
    );
}

#[allow(clippy::too_many_arguments)]
fn assert_forged_carried_and_missing_grant_history_refused(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    rng: &mut TestRng,
    held: &mut HeldProjectionCitations,
    clock: &FixedClock,
    alice: &UserActor,
    bob: &UserActor,
    root: &ContainerCreatePlan,
    forged_root: Value,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &StringMap<Zeroizing<[u8; 32]>>,
) {
    let crypto = PureRustBulkCrypto;
    let primary = build_container_rekey_plan(
        &crypto,
        rng,
        &ContainerRotationPlanInput {
            projection: &root.writer_projection,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            known_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    let child = folder_in(
        &mut SplitMixRng(92),
        &root.writer_projection,
        "ctr-child",
        alice,
    );
    let forged_child = forge_container_public_key(&child);
    let mut http_carried =
        DynamicMockHttp::new(move |_| encode_container_query_response(&[&forged_child]));
    let mut cc = authed_mock_client(&mut http_carried, clock);
    assert!(matches!(
        plan_carried_descendant_rekeys(
            &mut crate::sync::mutations::CarriedRekeyPorts::new(db, &mut cc, &crypto, rng, held),
            &primary,
            &["ctr-child".to_owned()],
            ctx,
            known_keks,
        ),
        Err(SyncError::Keying(_) | SyncError::Crypto(_))
    ));
    let mut http_self =
        DynamicMockHttp::new(move |_| encode_container_query_response(&[&forged_root]));
    let mut cc_self = authed_mock_client(&mut http_self, clock);
    assert!(matches!(
        plan_carried_descendant_rekeys(
            &mut crate::sync::mutations::CarriedRekeyPorts::new(
                db,
                &mut cc_self,
                &crypto,
                rng,
                held
            ),
            &primary,
            &["ctr-root".to_owned()],
            ctx,
            known_keks,
        ),
        Err(SyncError::Protocol(ref msg)) if msg.contains("does not sit below")
    ));

    let share_recipient = ContainerShareRecipient::User {
        target: &bob.target,
        access_level: "read",
    };
    let checkpoints = RecipientCheckpoints::none();
    let share_plan = build_container_share_plan(
        &crypto,
        rng,
        &crate::sync::mutations::ContainerSharePlanInput::from_context(
            crate::sync::mutations::ContainerProjectionWire::from_wire(&root.writer_projection),
            &share_recipient,
            ctx,
            &checkpoints,
            known_keks,
        ),
    )
    .unwrap();
    let mut grant_proj = root.writer_projection.clone();
    grant_proj["path"][0] = json!({
        "event": {
            "body": share_plan.head.body,
            "event": share_plan.head.event,
            "eventHash": share_plan.head.event_hash,
        },
        "manifest": share_plan.head.manifest,
        "manifestHash": share_plan.head.manifest_hash,
        "state": share_plan.head.state,
    });
    let verify = |p| {
        let (w, e) = (
            ContainerProjectionWire::from_wire(p),
            ManifestBundleSliceWire::empty(),
        );
        verify_container_writer_projection(w, e, ctx.signer_public_keys, ctx.group_policies)
    };
    assert!(
        matches!(verify(&grant_proj), Err(SyncError::Crypto(m)) if m.contains("missing container manifest bundle"))
    );
    let mut bad_wraps = root.writer_projection.clone();
    bad_wraps["containerKeks"][0]["wraps"] = json!([]);
    assert!(
        matches!(verify(&bad_wraps), Err(SyncError::Keying(r)) if r.message.contains("keyTargetHash"))
    );
}
