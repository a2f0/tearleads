#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingRefusalKind;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_kem1024_keygen;
use tearleads_core::verification::KeyingVerificationCode;

use super::sync_container_query_helpers::{
    LinkedDocPairFixture, build_linked_public_path_doc_projection, build_single_root_doc_projection,
};
use super::sync_container_stale_projection_helpers::rekeyed;
use super::sync_container_test_helpers::{
    ContainerCtxBundle, ContainerTestDb, DynamicMockHttp, SplitMixRng, UserActor, alice_bob_root,
    authed_mock_client, make_rekey_plan, make_root_plan, signer_keys_for,
};
use super::sync_document_stale_heal_keyring_helpers::{
    push_stale_heal_bundle, push_stale_heal_bundle_with_http, push_stale_heal_for_actor,
};
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_dek::derive_document_content_key_commitment;
use crate::sync::crypto_dek_wrap::{DocumentDekWrapTarget, wrap_document_dek_for_container};
use crate::sync::mutations::projection_verify::parse::ManifestBundleSliceWire;
use crate::sync::mutations::projection_verify::{
    ContainerProjectionWire, verify_container_writer_projection,
};
use crate::sync::mutations::{
    AccessEventSignInput, ContainerCreatePlan, build_metadata_document_create_plan,
    derive_container_manifest_from_state, rekey_container, sign_access_event,
};
use crate::test_support::{FixedClock, TestRng};

#[test]
fn forged_direct_grants_on_rekey_leaf_and_mismatched_parent_kek_refused() {
    let mut env = ContainerTestDb::new("ctr-replay-sec", "client.db", 13, 13_000);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(103);
    let (alice, bob, root) = alice_bob_root(&mut rng);
    let bundle = ContainerCtxBundle::with_extras(alice, &[&bob], &[&bob], StringMap::new());
    let ctx = bundle.ctx();

    let empty = ManifestBundleSliceWire::empty();
    // Honest rekey (epoch 1 -> 2) passes full genesis-to-leaf replay.
    let honest = rekeyed(&root.writer_projection, &bundle.alice);
    verify_container_writer_projection(
        ContainerProjectionWire::from_wire(&honest),
        empty,
        &bundle.signer_keys,
        &bundle.group_policies,
    )
    .unwrap();

    // Attack 1: inject direct grant for Bob into rekey leaf state.
    let mut injected = honest.clone();
    let mut forged_state = injected["path"][0]["state"].clone();
    forged_state["directGrants"] = json!([
        { "subjectType": "user", "subjectId": "alice", "accessLevel": "admin" },
        { "subjectType": "user", "subjectId": "bob", "accessLevel": "admin" },
    ]);
    forged_state["referencedUserDeviceHeads"] = json!([
        bundle.alice.target.referenced_user_device_head_json(),
        bob.target.referenced_user_device_head_json(),
    ]);
    let forged_derived = derive_container_manifest_from_state(&forged_state).unwrap();
    injected["path"][0]["state"] = forged_derived.state;
    injected["path"][0]["manifest"] = forged_derived.manifest;
    injected["path"][0]["manifestHash"] = json!(forged_derived.manifest_hash);
    assert!(matches!(
        verify_container_writer_projection(
            ContainerProjectionWire::from_wire(&injected),
            empty,
            &bundle.signer_keys,
            &bundle.group_policies,
        ),
        Err(SyncError::Keying(_))
    ));
    let mut http_unused = DynamicMockHttp::new(|req| panic!("unexpected HTTP {}", req.url));
    let mut client = authed_mock_client(&mut http_unused, &env.clock);
    let mut lane = crate::sync::mutations::SyncLanePorts::new(
        &mut env.db,
        &mut client,
        &crypto,
        &mut rng,
        &mut env.held,
    );
    assert!(matches!(
        rekey_container(
            &mut lane,
            ContainerProjectionWire::from_wire(&injected),
            None,
            &ctx,
            &mut env.known_keks,
        ),
        Err(SyncError::Keying(_))
    ));

    // Attack 2: tamper level.parentContainerKeyEpochId vs keyEpoch.
    let mut forged_parent = honest;
    forged_parent["containerKeks"][0]["parentContainerKeyEpochId"] =
        json!("tearleads.container-kek.v2.sha256:forged");
    assert!(matches!(
        verify_container_writer_projection(
            ContainerProjectionWire::from_wire(&forged_parent),
            empty,
            &bundle.signer_keys,
            &bundle.group_policies,
        ),
        Err(SyncError::Crypto(_))
    ));
}

#[test]
fn forged_linked_public_path_key_epoch_refused() {
    let mut fx = LinkedDocPairFixture::new(109, 0xD00D_0000_0000_0003, 14_000);

    // Dishonest server claims containerKeyEpoch = 99 on an epoch-1 linked public path.
    let (_, forged_proj) = build_linked_public_path_doc_projection(
        &mut fx.rng,
        (&fx.alice, &fx.bob),
        (&fx.root, &fx.other),
        99,
        fx.now,
    );
    assert!(matches!(
        push_stale_heal_for_actor(
            &mut fx.rng,
            &fx.clock,
            &forged_proj,
            &fx.alice,
            &fx.signer_keys,
            &fx.known_keks,
            Some(("org-1", "bob")),
        ),
        Err(SyncError::Crypto(_))
    ));
}

fn assert_non_admin_root_event_refused(
    rng_seed: u8,
    event_type: &str,
    event_id: &str,
    build_body_and_state: impl FnOnce(&UserActor, &UserActor, &ContainerCreatePlan) -> (Value, Value),
) {
    let mut rng = TestRng(rng_seed);
    let (alice, bob, root) = alice_bob_root(&mut rng);
    let signer_keys = signer_keys_for(&[&alice, &bob]);
    let group_policies = StringMap::new();
    let now = "2026-04-01T00:00:00.000Z";

    let (body, mut next_state) = build_body_and_state(&alice, &bob, &root);
    let bob_ev = sign_access_event(
        &mut rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: "ctr-root",
            organization_id: "org-1",
            event_type,
            previous_manifest_hash: Some(&root.head.manifest_hash),
            dependency_manifest_hashes: std::slice::from_ref(&root.head.manifest_hash),
            body: &body,
            event_id,
            signed_at: now,
        },
        &bob.author,
    )
    .unwrap();
    next_state["epoch"] = json!(2);
    next_state["previousManifestHash"] = json!(root.head.manifest_hash);
    next_state["eventHash"] = json!(bob_ev.event_hash);
    let derived = derive_container_manifest_from_state(&next_state).unwrap();
    let mut forged_proj = root.writer_projection.clone();
    forged_proj["containerKeks"][0]["containerManifestHistory"] =
        json!([root.writer_projection["path"][0]]);
    forged_proj["path"][0] = json!({
        "event": {
            "body": body,
            "event": bob_ev.event,
            "eventHash": bob_ev.event_hash,
        },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let err = verify_container_writer_projection(
        ContainerProjectionWire::from_wire(&forged_proj),
        ManifestBundleSliceWire::empty(),
        &signer_keys,
        &group_policies,
    )
    .unwrap_err();
    assert!(
        matches!(
            &err,
            SyncError::Keying(r)
                if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::Unauthorized)
        ),
        "expected Keying(Unauthorized), got {err:?}"
    );
}

#[test]
fn trusted_non_admin_self_grant_refused() {
    // Bob has a trusted signing key but no grant on ctr-root.
    assert_non_admin_root_event_refused(
        117,
        "container.grant",
        "55555555-5555-4555-8555-555555555551",
        |alice, bob, root| {
            let body = json!({
                "eventType": "container.grant",
                "containerKeyEpochId": root.container_key_epoch_id,
                "containerKeyPublicKey": root.head.state["containerKeyPublicKey"],
                "grant": { "subjectType": "user", "subjectId": "bob", "accessLevel": "admin" },
                "referencedPrincipalHead": Value::Null,
                "referencedUserDeviceHead": bob.target.referenced_user_device_head_json(),
            });
            let mut state = root.head.state.clone();
            state["directGrants"] = json!([
                { "subjectType": "user", "subjectId": "alice", "accessLevel": "admin" },
                { "subjectType": "user", "subjectId": "bob", "accessLevel": "admin" },
            ]);
            state["referencedUserDeviceHeads"] = json!([
                alice.target.referenced_user_device_head_json(),
                bob.target.referenced_user_device_head_json(),
            ]);
            (body, state)
        },
    );
}

#[test]
fn trusted_non_admin_rekey_refused() {
    // Bob has a trusted signing key but no write/admin grant on ctr-root.
    assert_non_admin_root_event_refused(
        118,
        "container.rekey",
        "55555555-5555-4555-8555-555555555552",
        |alice, _bob, root| {
            let (bob_pk, _) = ml_kem1024_keygen(&[0x55_u8; 64]).unwrap();
            let next_epoch_id = format!("tearleads.container-kek.v2.sha256:{}", "c".repeat(64));
            let body = json!({
                "eventType": "container.rekey",
                "parentManifestHash": Value::Null,
                "containerKeyEpochId": next_epoch_id,
                "containerKeyPublicKey": encode_canonical_base64(&bob_pk),
                "keyringHash": "a".repeat(64),
                "predecessorBridgeHash": "b".repeat(64),
                "referencedPrincipalHeads": [],
                "referencedUserDeviceHeads": [alice.target.referenced_user_device_head_json()],
            });
            let mut state = root.head.state.clone();
            state["containerKeyEpochId"] = body["containerKeyEpochId"].clone();
            state["containerKeyPublicKey"] = body["containerKeyPublicKey"].clone();
            (body, state)
        },
    );
}

#[test]
fn dek_log_unauthenticated_target_backstop_refused() {
    let mut key_rng = TestRng(129);
    let mut rng = SplitMixRng(0xF00D_0000_0000_0005);
    let alice = UserActor::new(&mut key_rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut key_rng, "org-1", "ctr-root", &alice);
    let bundle = ContainerCtxBundle::alice_only(alice);
    let ctx = bundle.ctx();
    let known_keks = StringMap::new();
    let clock = FixedClock(16_000);
    let now = ctx.now_iso;
    let doc_plan =
        build_metadata_document_create_plan(&mut rng, &root, &bundle.alice.author, now).unwrap();
    let root_v2 = make_rekey_plan(&mut rng, &root.writer_projection, &ctx, &known_keks);
    let mut ckb1 = doc_plan.request["contentKeyBundle"].clone();
    ckb1["documentId"] = json!(doc_plan.document_id);
    let proj_v2 =
        build_single_root_doc_projection(&doc_plan, &root_v2, 2, &ckb1, &doc_plan.manifest_hash);
    let healed2 =
        push_stale_heal_bundle(&mut rng, &clock, &proj_v2, &ctx, &known_keks, None).unwrap();
    let root_v3 = make_rekey_plan(&mut rng, &root_v2.writer_projection, &ctx, &known_keks);
    // Server omits sealedKeyring + bridge and supplies invented epoch-1 wrap: MUST REFUSE.
    let mut no_kr_ep2 = healed2.response_bundle;
    no_kr_ep2["sealedKeyring"] = Value::Null;
    let proj_v3 = build_single_root_doc_projection(
        &doc_plan,
        &root_v3,
        3,
        &no_kr_ep2,
        &doc_plan.manifest_hash,
    );
    let log_payload = forged_dek_log_payload(
        &mut rng,
        &doc_plan.document_id,
        &root,
        &healed2.content_key_commitment,
    );
    assert!(matches!(
        push_stale_heal_bundle_with_http(
            &mut rng,
            &clock,
            &proj_v3,
            &ctx,
            &known_keks,
            None,
            move |req| {
                assert!(req.url.contains("/dek-log"), "unexpected HTTP {}", req.url);
                json_resp(200, &log_payload)
            },
        ),
        Err(SyncError::Crypto(msg)) if msg.contains("incomplete document DEK history")
    ));
}

fn forged_dek_log_payload(
    rng: &mut SplitMixRng,
    doc_id: &str,
    root: &ContainerCreatePlan,
    ep2_comm: &str,
) -> Value {
    let invented_dek = [0xAB_u8; 32];
    let invented_comm = derive_document_content_key_commitment(doc_id, 1, &invented_dek).unwrap();
    let forged_wrap = wrap_document_dek_for_container(
        rng,
        &DocumentDekWrapTarget {
            document_id: doc_id,
            content_key_epoch: 1,
            container_id: "ctr-root",
            container_manifest_hash: &root.head.manifest_hash,
            container_key_epoch_id: &root.container_key_epoch_id,
            container_key_epoch: 1,
            container_public_key_b64: root.head.state["containerKeyPublicKey"].as_str().unwrap(),
        },
        &invented_dek,
    )
    .unwrap()
    .to_json();
    json!({
        "documentId": doc_id,
        "hasMore": false,
        "epochs": [
            { "contentKeyEpoch": 1, "contentKeyCommitment": invented_comm,
              "predecessorBridge": Value::Null, "sealedKeyring": Value::Null,
              "targets": [forged_wrap] },
            { "contentKeyEpoch": 2, "contentKeyCommitment": ep2_comm,
              "predecessorBridge": Value::Null, "sealedKeyring": Value::Null, "targets": [] },
        ],
    })
}
