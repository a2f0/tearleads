#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_core::keying::KeyingRefusalKind;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_kem1024_keygen;
use tearleads_core::verification::KeyingVerificationCode;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::document_stale_heal::plan_stale_document_content_key_heal;
use crate::sync::mutations::{
    AccessEventSignInput, ContainerRotationPlanInput, build_container_rekey_plan,
    build_metadata_document_create_plan, derive_container_manifest_from_state, rekey_container,
    sign_access_event, verify_container_writer_projection,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync_container_security_tests::sign_document_link_manifest;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_ctx, make_root_plan,
    signer_keys_for,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

#[test]
fn forged_direct_grants_on_rekey_leaf_and_mismatched_parent_kek_refused() {
    let dir = TempTestDir::new("ctr-replay-sec");
    let mut db = open_chacha_db(&dir, "client.db", 13);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(103);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let caller_keys = alice.caller_keys();
    let mut user_targets = BTreeMap::new();
    user_targets.insert("alice".to_owned(), alice.target.clone());
    user_targets.insert("bob".to_owned(), bob.target.clone());
    let group_policies = BTreeMap::new();
    let signer_keys = signer_keys_for(&[&alice, &bob]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let mut known_keks = BTreeMap::new();
    let mut held = HeldProjectionCitations::default();
    let clock = FixedClock(13_000);

    // Honest rekey (epoch 1 -> 2) passes full genesis-to-leaf replay.
    let rekeyed = build_container_rekey_plan(
        &crypto,
        &mut rng,
        &ContainerRotationPlanInput {
            projection: &root.writer_projection,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: &caller_keys,
            user_targets: &user_targets,
            group_policies: &group_policies,
            known_keks: &known_keks,
            signed_at: ctx.now_iso,
        },
    )
    .unwrap();
    verify_container_writer_projection(
        &rekeyed.writer_projection,
        &[],
        &signer_keys,
        &group_policies,
    )
    .unwrap();

    // Attack 1: dishonest server injects a direct grant for Bob into the rekey leaf's state
    // and recomputes manifest + manifestHash (leaving Alice's signed rekey event untouched!).
    let mut injected = rekeyed.writer_projection.clone();
    let mut forged_state = injected["path"][0]["state"].clone();
    forged_state["directGrants"] = json!([
        { "subjectType": "user", "subjectId": "alice", "accessLevel": "admin" },
        { "subjectType": "user", "subjectId": "bob", "accessLevel": "admin" },
    ]);
    forged_state["referencedUserDeviceHeads"] = json!([
        alice.target.referenced_user_device_head_json(),
        bob.target.referenced_user_device_head_json(),
    ]);
    let forged_derived = derive_container_manifest_from_state(&forged_state).unwrap();
    injected["path"][0]["state"] = forged_derived.state;
    injected["path"][0]["manifest"] = forged_derived.manifest;
    injected["path"][0]["manifestHash"] = json!(forged_derived.manifest_hash);
    assert!(matches!(
        verify_container_writer_projection(&injected, &[], &signer_keys, &group_policies),
        Err(SyncError::Keying(_))
    ));
    let mut http_unused = DynamicMockHttp::new(|req| panic!("unexpected HTTP {}", req.url));
    let mut client = authed_mock_client(&mut http_unused, &clock);
    assert!(matches!(
        rekey_container(
            &mut db,
            &mut client,
            &crypto,
            &mut rng,
            &mut held,
            &injected,
            None,
            &ctx,
            &mut known_keks,
        ),
        Err(SyncError::Keying(_))
    ));

    // Attack 2: dishonest server tampers level.parentContainerKeyEpochId vs keyEpoch.parentContainerKeyEpochId.
    let mut forged_parent = rekeyed.writer_projection;
    forged_parent["containerKeks"][0]["parentContainerKeyEpochId"] =
        json!("tearleads.container-kek.v2.sha256:forged");
    assert!(matches!(
        verify_container_writer_projection(&forged_parent, &[], &signer_keys, &group_policies),
        Err(SyncError::Crypto(_))
    ));
}

#[test]
fn forged_linked_public_path_key_epoch_refused() {
    let crypto = PureRustBulkCrypto;
    let mut key_rng = TestRng(109);
    let mut rng = SplitMixRng(0xD00D_0000_0000_0003);
    let alice = UserActor::new(&mut key_rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut key_rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(&mut key_rng, "org-1", "ctr-root", &alice);
    let other = make_root_plan(&mut key_rng, "org-1", "ctr-other", &bob);
    let signer_keys = signer_keys_for(&[&alice, &bob]);
    let caller_keys = alice.caller_keys();
    let known_keks = BTreeMap::new();
    let clock = FixedClock(14_000);
    let now = "2026-04-01T00:00:00.000Z";

    let doc_plan =
        build_metadata_document_create_plan(&mut rng, &root, &alice.author, now).unwrap();
    let (doc_v2_manifest, doc_v2_mh) = sign_document_link_manifest(
        &mut rng,
        &doc_plan,
        "ctr-other",
        &other.head.manifest_hash,
        &alice,
        now,
    );
    // Dishonest server claims containerKeyEpoch = 99 on an epoch-1 linkedContainerPublicPaths entry!
    let bad_targets = json!([
        {
            "containerId": "ctr-other",
            "containerManifestHash": other.head.manifest_hash,
            "containerKeyEpochId": other.container_key_epoch_id,
            "containerKeyEpoch": 99,
        },
        {
            "containerId": "ctr-root",
            "containerManifestHash": root.head.manifest_hash,
            "containerKeyEpochId": root.container_key_epoch_id,
            "containerKeyEpoch": 1,
        },
    ]);
    let bad_target_hash = compute_document_content_key_target_hash(&bad_targets).unwrap();
    let mut stale_ckb = doc_plan.request["contentKeyBundle"].clone();
    stale_ckb["documentId"] = Value::String(doc_plan.document_id.clone());
    let forged_proj = json!({
        "documentId": doc_plan.document_id,
        "documentManifest": doc_v2_manifest,
        "documentManifestHistory": [doc_plan.manifest_bundle],
        "authorizingContainerPaths": [root.writer_projection],
        "linkedContainerPublicPaths": [{
            "containerId": "ctr-other",
            "containerKeyEpoch": 99,
            "path": other.writer_projection["path"],
        }],
        "contentKeyBundle": stale_ckb,
        "documentKekTargets": {
            "linkSetManifestHash": doc_v2_mh,
            "documentKeyTargetHash": bad_target_hash,
            "targets": bad_targets,
        },
    });
    let mut http_noop = DynamicMockHttp::new(|req| panic!("unexpected HTTP {}", req.url));
    let mut client = authed_mock_client(&mut http_noop, &clock);
    assert!(matches!(
        plan_stale_document_content_key_heal(
            &mut client,
            &crypto,
            &mut rng,
            &forged_proj,
            &alice.author,
            &caller_keys,
            &known_keks,
            &signer_keys,
            &BTreeMap::new(),
            now,
        ),
        Err(SyncError::Crypto(_))
    ));
}

#[test]
fn trusted_non_admin_self_grant_refused() {
    let mut rng = TestRng(117);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let signer_keys = signer_keys_for(&[&alice, &bob]);
    let group_policies = BTreeMap::new();
    let now = "2026-04-01T00:00:00.000Z";

    // Bob has a trusted org signing key but NO grant on Alice's ctr-root, yet signs a
    // structurally valid `container.grant` self-granting admin on ctr-root.
    let grant_body = json!({
        "eventType": "container.grant",
        "containerKeyEpochId": root.container_key_epoch_id,
        "containerKeyPublicKey": root.head.state["containerKeyPublicKey"],
        "grant": { "subjectType": "user", "subjectId": "bob", "accessLevel": "admin" },
        "referencedPrincipalHead": Value::Null,
        "referencedUserDeviceHead": bob.target.referenced_user_device_head_json(),
    });
    let bob_grant_ev = sign_access_event(
        &mut rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: "ctr-root",
            organization_id: "org-1",
            event_type: "container.grant",
            previous_manifest_hash: Some(&root.head.manifest_hash),
            dependency_manifest_hashes: std::slice::from_ref(&root.head.manifest_hash),
            body: &grant_body,
            event_id: "55555555-5555-4555-8555-555555555551",
            signed_at: now,
        },
        &bob.author,
    )
    .unwrap();
    let mut grant_state = root.head.state.clone();
    grant_state["epoch"] = json!(2);
    grant_state["previousManifestHash"] = json!(root.head.manifest_hash);
    grant_state["eventHash"] = json!(bob_grant_ev.event_hash);
    grant_state["directGrants"] = json!([
        { "subjectType": "user", "subjectId": "alice", "accessLevel": "admin" },
        { "subjectType": "user", "subjectId": "bob", "accessLevel": "admin" },
    ]);
    grant_state["referencedUserDeviceHeads"] = json!([
        alice.target.referenced_user_device_head_json(),
        bob.target.referenced_user_device_head_json(),
    ]);
    let grant_derived = derive_container_manifest_from_state(&grant_state).unwrap();
    let mut forged_grant_proj = root.writer_projection.clone();
    forged_grant_proj["containerKeks"][0]["containerManifestHistory"] =
        json!([root.writer_projection["path"][0]]);
    forged_grant_proj["path"][0] = json!({
        "event": {
            "body": grant_body,
            "event": bob_grant_ev.event,
            "eventHash": bob_grant_ev.event_hash,
        },
        "manifest": grant_derived.manifest,
        "manifestHash": grant_derived.manifest_hash,
        "state": grant_derived.state,
    });
    let grant_err =
        verify_container_writer_projection(&forged_grant_proj, &[], &signer_keys, &group_policies)
            .unwrap_err();
    assert!(
        matches!(
            &grant_err,
            SyncError::Keying(r)
                if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::Unauthorized)
        ),
        "expected Keying(Unauthorized), got {grant_err:?}"
    );
}

#[test]
fn trusted_non_admin_rekey_refused() {
    let mut rng = TestRng(118);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let signer_keys = signer_keys_for(&[&alice, &bob]);
    let group_policies = BTreeMap::new();
    let now = "2026-04-01T00:00:00.000Z";

    // Bob has a trusted org signing key but NO write/admin grant on ctr-root, yet signs a
    // structurally valid `container.rekey` swapping `containerKeyPublicKey`.
    let (bob_pk, _) = ml_kem1024_keygen(&[0x55_u8; 64]).unwrap();
    let next_epoch_id = format!("tearleads.container-kek.v2.sha256:{}", "c".repeat(64));
    let rekey_body = json!({
        "eventType": "container.rekey",
        "parentManifestHash": Value::Null,
        "containerKeyEpochId": next_epoch_id,
        "containerKeyPublicKey": encode_canonical_base64(&bob_pk),
        "keyringHash": "a".repeat(64),
        "predecessorBridgeHash": "b".repeat(64),
        "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": [alice.target.referenced_user_device_head_json()],
    });
    let bob_rekey_ev = sign_access_event(
        &mut rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: "ctr-root",
            organization_id: "org-1",
            event_type: "container.rekey",
            previous_manifest_hash: Some(&root.head.manifest_hash),
            dependency_manifest_hashes: std::slice::from_ref(&root.head.manifest_hash),
            body: &rekey_body,
            event_id: "55555555-5555-4555-8555-555555555552",
            signed_at: now,
        },
        &bob.author,
    )
    .unwrap();
    let mut rekey_state = root.head.state.clone();
    rekey_state["epoch"] = json!(2);
    rekey_state["previousManifestHash"] = json!(root.head.manifest_hash);
    rekey_state["eventHash"] = json!(bob_rekey_ev.event_hash);
    rekey_state["containerKeyEpochId"] = rekey_body["containerKeyEpochId"].clone();
    rekey_state["containerKeyPublicKey"] = rekey_body["containerKeyPublicKey"].clone();
    let rekey_derived = derive_container_manifest_from_state(&rekey_state).unwrap();
    let mut forged_rekey_proj = root.writer_projection.clone();
    forged_rekey_proj["containerKeks"][0]["containerManifestHistory"] =
        json!([root.writer_projection["path"][0]]);
    forged_rekey_proj["path"][0] = json!({
        "event": {
            "body": rekey_body,
            "event": bob_rekey_ev.event,
            "eventHash": bob_rekey_ev.event_hash,
        },
        "manifest": rekey_derived.manifest,
        "manifestHash": rekey_derived.manifest_hash,
        "state": rekey_derived.state,
    });
    let rekey_err =
        verify_container_writer_projection(&forged_rekey_proj, &[], &signer_keys, &group_policies)
            .unwrap_err();
    assert!(
        matches!(
            &rekey_err,
            SyncError::Keying(r)
                if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::Unauthorized)
        ),
        "expected Keying(Unauthorized), got {rekey_err:?}"
    );
}
