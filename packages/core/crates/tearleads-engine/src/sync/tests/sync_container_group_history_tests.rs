#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::pqc::ml_kem1024_keygen;

use super::sync_container_test_helpers::{
    SplitMixRng, UserActor, ack_from_mutation_request, make_group_policy, make_root_plan,
    signer_keys_for,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::document_sync_wire::WriterKeyMap;
use crate::sync::hex_lower;
use crate::sync::mutations::{
    AccessEventSignInput, ContainerRotationPlanInput, ContainerSharePlan, ContainerShareRecipient,
    GroupPrincipalPolicyRef, HistoricalGroupPrincipalHead, build_container_rekey_plan,
    build_container_share_plan, derive_container_manifest_from_state, sign_access_event,
    verify_container_writer_projection,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::TestRng;

fn rotate_group_policy_v2(
    rng: &mut SplitMixRng,
    v1: &GroupPrincipalPolicyRef,
    new_members: &[&str],
) -> GroupPrincipalPolicyRef {
    let mut seed = [0_u8; 64];
    rng.fill_bytes(&mut seed).unwrap();
    let (pk, _) = ml_kem1024_keygen(&seed).unwrap();
    let fp = hex_lower(&sha256_bytes(&pk));
    let sh = hex_lower(&sha256_bytes(
        format!("grp-v2:{}", v1.principal_id).as_bytes(),
    ));
    GroupPrincipalPolicyRef {
        principal_id: v1.principal_id.clone(),
        version: 2,
        key_epoch: 2,
        state_hash: sh,
        key_fingerprint: fp,
        encapsulation_public_key_b64: encode_canonical_base64(&pk),
        member_user_ids: new_members.iter().map(|s| (*s).to_owned()).collect(),
        member_identities: tearleads_core::canonical::StringMap::new(),
        historical_heads: vec![HistoricalGroupPrincipalHead {
            version: v1.version,
            key_epoch: v1.key_epoch,
            state_hash: v1.state_hash.clone(),
            key_fingerprint: v1.key_fingerprint.clone(),
            member_user_ids: v1.member_user_ids.clone(),
            member_identities: v1.member_identities.clone(),
        }],
    }
}

fn apply_group_share_projection(owner_proj: &Value, share_plan: &ContainerSharePlan) -> Value {
    let prev_bundle = owner_proj["path"][0].clone();
    let ack = ack_from_mutation_request(
        &share_plan.request,
        Some(&prev_bundle["state"]),
        None,
        None,
        None,
    );
    let mut out = owner_proj.clone();
    out["path"][0] = json!({
        "event": {
            "body": share_plan.head.body,
            "event": share_plan.head.event,
            "eventHash": share_plan.head.event_hash,
        },
        "manifest": share_plan.head.manifest,
        "manifestHash": share_plan.head.manifest_hash,
        "state": share_plan.head.state,
    });
    let kek = &mut out["containerKeks"][0];
    kek["accessManifestHash"] = json!(share_plan.head.manifest_hash);
    kek["containerManifestHistory"] = json!([prev_bundle]);
    kek["wraps"] = share_plan.request["wraps"].clone();
    kek["keyTargetHash"] = ack["containerKek"]["keyTargetHash"].clone();
    kek["recipientTargets"] = Value::Null;
    out
}

fn forge_rekey_by_actor(
    rng: &mut SplitMixRng,
    base_proj: &Value,
    actor: &UserActor,
    alice: &UserActor,
    pol: &GroupPrincipalPolicyRef,
    now: &str,
) -> Value {
    let prev = &base_proj["path"][0];
    let prev_mh = prev["manifestHash"].as_str().unwrap();
    let prev_ep = prev["state"]["epoch"].as_u64().unwrap();
    let (pk, _) = ml_kem1024_keygen(&[0x66_u8; 64]).unwrap();
    let next_ep_id = format!("tearleads.container-kek.v2.sha256:{}", "d".repeat(64));
    let body = json!({
        "eventType": "container.rekey",
        "parentManifestHash": Value::Null,
        "containerKeyEpochId": next_ep_id,
        "containerKeyPublicKey": encode_canonical_base64(&pk),
        "keyringHash": "a".repeat(64),
        "predecessorBridgeHash": "b".repeat(64),
        "referencedPrincipalHeads": [pol.referenced_principal_head_json()],
        "referencedUserDeviceHeads": [alice.target.referenced_user_device_head_json()],
    });
    let ev = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: "ctr-root",
            organization_id: "org-1",
            event_type: "container.rekey",
            previous_manifest_hash: Some(prev_mh),
            dependency_manifest_hashes: &[prev_mh.to_owned()],
            body: &body,
            event_id: "77777777-7777-4777-8777-777777777771",
            signed_at: now,
        },
        &actor.author,
    )
    .unwrap();
    let mut st = prev["state"].clone();
    st["epoch"] = json!(prev_ep + 1);
    st["previousManifestHash"] = json!(prev_mh);
    st["eventHash"] = json!(ev.event_hash);
    st["containerKeyEpochId"] = body["containerKeyEpochId"].clone();
    st["containerKeyPublicKey"] = body["containerKeyPublicKey"].clone();
    st["referencedPrincipalHeads"] = body["referencedPrincipalHeads"].clone();
    let derived = derive_container_manifest_from_state(&st).unwrap();
    let mut forged = base_proj.clone();
    let mut hist = forged["containerKeks"][0]["containerManifestHistory"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    hist.push(prev.clone());
    forged["containerKeks"][0]["containerManifestHistory"] = Value::Array(hist);
    forged["path"][0] = json!({
        "event": { "body": body, "event": ev.event, "eventHash": ev.event_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    forged
}

struct GroupHistoryFixture {
    alice: UserActor,
    bob: UserActor,
    carol: UserActor,
    grp_v1: GroupPrincipalPolicyRef,
    grp_v2: GroupPrincipalPolicyRef,
    shared_v1_proj: Value,
    bob_rekey_proj: Value,
    policies_v2: StringMap<GroupPrincipalPolicyRef>,
    signer_keys: WriterKeyMap,
    user_targets: StringMap<crate::sync::mutations::UserEncryptionTarget>,
}

fn build_group_history_fixture(
    key_rng: &mut TestRng,
    rng: &mut SplitMixRng,
    now: &str,
) -> GroupHistoryFixture {
    let crypto = PureRustBulkCrypto;
    let alice = UserActor::new(key_rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(key_rng, "org-1", "bob", "dev-b");
    let carol = UserActor::new(key_rng, "org-1", "carol", "dev-c");
    let root = make_root_plan(key_rng, "org-1", "ctr-root", &alice);

    let (grp_v1, grp_v1_sk, grp_v1_ep_id) = make_group_policy(key_rng, "grp-1", &["bob"]);
    let policies_v1 = StringMap::from([("grp-1".to_owned(), grp_v1.clone())]);
    let share_recipient = ContainerShareRecipient::Group {
        policy: &grp_v1,
        access_level: "admin",
    };
    let share_plan = build_container_share_plan(
        &crypto,
        rng,
        &crate::sync::mutations::ContainerSharePlanInput {
            projection: crate::sync::mutations::ContainerProjectionWire::from_wire(
                &root.writer_projection,
            ),
            recipient: &share_recipient,
            author: &alice.author,
            caller_keys: &alice.caller_keys(),
            group_policies: &policies_v1,
            checkpoints: &RecipientCheckpoints::none(),
            known_keks: &StringMap::new(),
            signed_at: now,
        },
    )
    .unwrap();
    let shared_v1_proj = apply_group_share_projection(&root.writer_projection, &share_plan);

    let mut bob_keys = bob.caller_keys();
    bob_keys
        .group_secret_keys_by_epoch_id
        .insert(grp_v1_ep_id, grp_v1_sk);
    let user_targets = StringMap::from([("alice".to_owned(), alice.target.clone())]);
    let bob_rekey = build_container_rekey_plan(
        &crypto,
        rng,
        &ContainerRotationPlanInput {
            projection: &shared_v1_proj,
            keyring_entries_override: None,
            author: &bob.author,
            caller_keys: &bob_keys,
            user_targets: &user_targets,
            group_policies: &policies_v1,
            known_keks: &StringMap::new(),
            signed_at: now,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();

    let grp_v2 = rotate_group_policy_v2(rng, &grp_v1, &["carol"]);
    let policies_v2 = StringMap::from([("grp-1".to_owned(), grp_v2.clone())]);
    let signer_keys = signer_keys_for(&[&alice, &bob, &carol]);
    GroupHistoryFixture {
        alice,
        bob,
        carol,
        grp_v1,
        grp_v2,
        shared_v1_proj,
        bob_rekey_proj: bob_rekey.writer_projection,
        policies_v2,
        signer_keys,
        user_targets,
    }
}

fn assert_unauthorized(res: Result<(), SyncError>) {
    assert!(matches!(
        res,
        Err(SyncError::Keying(r))
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::Unauthorized)
    ));
}

#[test]
fn group_authored_history_honors_referenced_membership_across_changes() {
    let crypto = PureRustBulkCrypto;
    let mut key_rng = TestRng(145);
    let mut rng = SplitMixRng(0xCAFE_0000_0000_0007);
    let now = "2026-04-01T00:00:00.000Z";
    let fx = build_group_history_fixture(&mut key_rng, &mut rng, now);

    let empty = crate::sync::mutations::projection_verify::parse::ManifestBundleSliceWire::empty();
    let wire = crate::sync::mutations::projection_verify::ContainerProjectionWire::from_wire;
    // 1. Bob's past rekey (citing grp-1 v1) STILL VERIFIES under policies_v2.
    verify_container_writer_projection(
        wire(&fx.bob_rekey_proj),
        empty,
        &fx.signer_keys,
        &fx.policies_v2,
    )
    .unwrap();

    // 2. Missing group policy refuses Bob's group-authored history.
    assert_unauthorized(verify_container_writer_projection(
        wire(&fx.bob_rekey_proj),
        empty,
        &fx.signer_keys,
        &StringMap::new(),
    ));

    // 3. Carol (added ONLY in v2) CANNOT authorize a forged rekey citing grp-1 v1.
    let carol_forged_v1 = forge_rekey_by_actor(
        &mut rng,
        &fx.shared_v1_proj,
        &fx.carol,
        &fx.alice,
        &fx.grp_v1,
        now,
    );
    assert_unauthorized(verify_container_writer_projection(
        wire(&carol_forged_v1),
        empty,
        &fx.signer_keys,
        &fx.policies_v2,
    ));

    // 4. Bob (removed in v2) CANNOT authorize a forged rekey citing grp-1 v2.
    let alice_v2_rekey = build_container_rekey_plan(
        &crypto,
        &mut rng,
        &ContainerRotationPlanInput {
            projection: &fx.bob_rekey_proj,
            keyring_entries_override: None,
            author: &fx.alice.author,
            caller_keys: &fx.alice.caller_keys(),
            user_targets: &fx.user_targets,
            group_policies: &fx.policies_v2,
            known_keks: &StringMap::new(),
            signed_at: now,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    let bob_forged_v2 = forge_rekey_by_actor(
        &mut rng,
        &alice_v2_rekey.writer_projection,
        &fx.bob,
        &fx.alice,
        &fx.grp_v2,
        now,
    );
    assert_unauthorized(verify_container_writer_projection(
        wire(&bob_forged_v2),
        empty,
        &fx.signer_keys,
        &fx.policies_v2,
    ));
}
