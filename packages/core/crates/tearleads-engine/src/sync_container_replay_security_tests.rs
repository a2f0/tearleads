#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::document_stale_heal::plan_stale_document_content_key_heal;
use crate::sync::mutations::{
    ContainerRotationPlanInput, build_container_rekey_plan, build_metadata_document_create_plan,
    derive_container_manifest_from_state, rekey_container, verify_container_writer_projection,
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
    verify_container_writer_projection(&rekeyed.writer_projection, &[], &signer_keys).unwrap();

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
        verify_container_writer_projection(&injected, &[], &signer_keys),
        Err(SyncError::Crypto(_))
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
        Err(SyncError::Crypto(_))
    ));

    // Attack 2: dishonest server tampers level.parentContainerKeyEpochId vs keyEpoch.parentContainerKeyEpochId.
    let mut forged_parent = rekeyed.writer_projection;
    forged_parent["containerKeks"][0]["parentContainerKeyEpochId"] =
        json!("tearleads.container-kek.v2.sha256:forged");
    assert!(matches!(
        verify_container_writer_projection(&forged_parent, &[], &signer_keys),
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
            now,
        ),
        Err(SyncError::Crypto(_))
    ));
}
