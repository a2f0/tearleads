//! Offline unit tests for group-granted container projection warming, served
//! `state.referencedPrincipalHeads` / `manifest.organizationId` extraction,
//! forged-projection non-pinning (`principal_policy_checkpoints`), and group
//! ML-KEM-1024 envelope unwrapping.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_client::repos::checkpoints::get_principal_policy_checkpoint;
use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_kem1024_keygen;
use zeroize::Zeroizing;

use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_root_plan, status_resp,
};
use crate::sync::trust::invented_signer_policy_v2_tests::v1_group_ref;
use crate::sync::trust::signed_policy_fixture::{PolicyDraft, served_policy};
use crate::test_support::{FixedClock, TestRng};

use crate::sync::hex_lower;
use crate::sync::keys::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use crate::sync::mutations::ContainerShareRecipient;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_principal_signers::collect_projection_group_refs;
use crate::sync::runner::executor_principals::unwrap_current_group_kem_key;
use crate::sync::runner::executor_trust::fetch_and_verify_container_projection;
use crate::sync::runner::fixtures::migrated_storage;

fn build_group_granted_container_projection(
    alice: &UserActor,
    group: &GroupPrincipalPolicyRef,
    container_id: &str,
    org_id: &str,
    now_iso: &str,
) -> Value {
    let root = make_root_plan(&mut TestRng(99), org_id, container_id, alice);
    let recipient = ContainerShareRecipient::Group {
        policy: group,
        access_level: "write",
    };
    let mut rng = SplitMixRng(101);
    share_container_to(
        &mut rng,
        &root.writer_projection,
        alice,
        &recipient,
        now_iso,
    )
    .0
}

#[test]
fn collect_projection_group_refs_reads_served_state_and_manifest_org() {
    let sh = "e".repeat(64);
    let fp = "f".repeat(64);
    // Served bundle layout: `organizationId` directly on `manifest` and `state`,
    // `referencedPrincipalHeads` on top-level `state`, and NO `event.body` list.
    let proj = json!({
        "path": [{
            "manifest": { "organizationId": "org-served" },
            "state": {
                "referencedPrincipalHeads": [{
                    "principalType": "group",
                    "principalId": "grp-served",
                    "version": 2,
                    "keyEpoch": 1,
                    "keyFingerprint": fp,
                    "stateHash": sh,
                }],
            },
            "event": { "event": {}, "body": {} },
        }],
    });
    let mut targets = Vec::new();
    collect_projection_group_refs(
        crate::sync::ServedProjectionRef::from_wire(&proj),
        &mut targets,
    );
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].organization_id, "org-served");
    assert_eq!(targets[0].head.principal_id, "grp-served");
    assert_eq!(targets[0].head.version, 2);
}

fn make_policy_mock_http(
    proj_resp: HttpResponse,
    group_id: &str,
    policy_resp: Value,
) -> (
    DynamicMockHttp<impl FnMut(&tearleads_client::ports::HttpRequest) -> HttpResponse>,
    std::sync::Arc<std::sync::atomic::AtomicUsize>,
) {
    let expected_suffix = format!("/principals/group/{group_id}/policy");
    let fetches = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let fetches_ref = std::sync::Arc::clone(&fetches);
    let http = DynamicMockHttp::new(move |req| {
        if req.url.ends_with("/containers/writer-projections/query") {
            proj_resp.clone()
        } else {
            assert!(
                req.url.ends_with(&expected_suffix),
                "unexpected request URL: {}",
                req.url
            );
            fetches_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            status_resp(200, &policy_resp)
        }
    });
    (http, fetches)
}

#[test]
fn group_granted_projection_warms_after_verify_and_forged_never_pins_policy() {
    let mut test_rng = TestRng(17);
    let (org_id, container_id, group_id, now_iso) = (
        "org-real",
        "ctr-group-1",
        "grp-real",
        "2026-04-07T12:00:00.000Z",
    );
    let alice = UserActor::new(&mut test_rng, org_id, "alice", "root");
    let grp = PolicyDraft::first("group", group_id).sign(0x77, &alice.author, &alice.target);
    let policy_bundle = served_policy(&grp, &[]);
    let valid_proj = build_group_granted_container_projection(
        &alice,
        &v1_group_ref(group_id, &grp, &[&alice]),
        container_id,
        org_id,
        now_iso,
    );
    assert!(valid_proj["path"][0]["event"]["body"]["referencedPrincipalHeads"].is_null());

    // 1. Forged projection claiming `evil-org` MUST fail signature verification
    // AFTER staging `grp-real` and MUST NOT pin `grp-real` to `evil-org` in SQLite!
    let mut forged_proj = valid_proj.clone();
    forged_proj["organizationId"] = json!("evil-org");
    forged_proj["path"][0]["manifest"]["organizationId"] = json!("evil-org");
    forged_proj["path"][0]["state"]["organizationId"] = json!("evil-org");
    forged_proj["path"][0]["event"]["event"]["organizationId"] = json!("evil-org");

    let mut storage = migrated_storage();
    let mut exec =
        DefaultSyncLaneExecutor::new(alice.author.clone(), alice.caller_keys(), "note", 77);
    let clock = FixedClock(1_765_000_000_000);
    let (mut forged_http, policy_fetches) = make_policy_mock_http(
        encode_container_query_response(&[&forged_proj]),
        group_id,
        policy_bundle.clone(),
    );
    let mut client = authed_mock_client(&mut forged_http, &clock);
    let mut held = HeldProjectionCitations::default();
    let err = fetch_and_verify_container_projection(
        &mut exec,
        &mut storage,
        &mut client,
        &mut held,
        container_id,
        now_iso,
    )
    .unwrap_err();
    assert_eq!(policy_fetches.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(
        matches!(err, crate::sync::SyncError::Keying(_))
            && err
                .to_string()
                .contains("access event signature verification failed"),
        "expected access event signature verification failure, got: {err:?}"
    );
    assert!(
        get_principal_policy_checkpoint(&mut storage, "group", group_id)
            .unwrap()
            .is_none(),
        "forged projection MUST NOT pin group policy owner in SQLite"
    );
    assert!(!exec.group_policies().contains_key(group_id));

    // 2. Serve valid group-granted projection: warms, verifies, unwraps KEM, commits pin.
    let (mut valid_http, _) = make_policy_mock_http(
        encode_container_query_response(&[&valid_proj]),
        group_id,
        policy_bundle,
    );
    let mut client2 = authed_mock_client(&mut valid_http, &clock);
    let verified = fetch_and_verify_container_projection(
        &mut exec,
        &mut storage,
        &mut client2,
        &mut held,
        container_id,
        now_iso,
    )
    .unwrap();
    assert_eq!(verified["containerId"], container_id);
    let cp = get_principal_policy_checkpoint(&mut storage, "group", group_id)
        .unwrap()
        .expect("verified group-granted projection commits principal policy pin");
    assert_eq!(cp.organization_id, org_id);
    assert!(exec.group_policies().contains_key(group_id));
    let expected_ep =
        derive_principal_recipient_key_epoch_id("group", group_id, 1, &grp.head.state_hash);
    assert_eq!(
        exec.caller_keys()
            .group_secret_keys_by_epoch_id
            .get(&expected_ep)
            .map(|k| k.as_slice()),
        grp.principal_secret_key.as_deref().map(Vec::as_slice)
    );
}

#[test]
fn unwrap_current_group_kem_key_handles_wrapped_envelope_object_and_rejects_mismatch() {
    let (user_pub, user_sec) = ml_kem1024_keygen(&[11; 64]).unwrap();
    let (group_pub, group_sec) = ml_kem1024_keygen(&[22; 64]).unwrap();
    let (other_pub, _other_sec) = ml_kem1024_keygen(&[33; 64]).unwrap();
    let user_fp = hex_lower(&sha256_bytes(&user_pub));
    let group_fp = hex_lower(&sha256_bytes(&group_pub));

    let wrapped = wrap_dek(
        &group_sec,
        &[DekRecipient {
            public_key: &user_pub,
            encapsulation_seed: &[44; 32],
        }],
    )
    .unwrap();
    let env = &wrapped[0];
    let state_hash = "e".repeat(64);
    let bundle = json!({
        "currentMemberEnvelopes": {
            "principalType": "group",
            "principalId": "grp-1",
            "stateHash": state_hash,
            "epoch": 1,
            "envelopes": [{
                "userId": "alice",
                "userDeviceStateHash": "f".repeat(64),
                "userKeyEpoch": 1,
                "memberKeyFingerprint": user_fp,
                "kemCipherText": encode_canonical_base64(&env.kem_ciphertext),
                "wrappedKey": encode_canonical_base64(&env.wrapped_key),
            }],
        }
    });
    let policy = GroupPrincipalPolicyRef {
        principal_id: "grp-1".to_owned(),
        version: 1,
        key_epoch: 1,
        state_hash: state_hash.clone(),
        key_fingerprint: group_fp,
        encapsulation_public_key_b64: encode_canonical_base64(&group_pub),
        member_user_ids: vec!["alice".to_owned()],
        member_identities: tearleads_core::canonical::StringMap::new(),
        historical_heads: Vec::new(),
    };

    let mut caller = CallerUnwrapKeys::default();
    let _ = caller
        .user_secret_keys_by_fingerprint
        .insert(user_fp, Zeroizing::new(user_sec));
    let verified_bundle = crate::sync::VerifiedPolicyBundleRef::from_verified_json(&bundle);
    unwrap_current_group_kem_key(verified_bundle, &policy, "alice", &mut caller).unwrap();
    let epoch_id = derive_principal_recipient_key_epoch_id("group", "grp-1", 1, &state_hash);
    assert_eq!(
        caller
            .group_secret_keys_by_epoch_id
            .get(&epoch_id)
            .map(|k| k.as_slice()),
        Some(group_sec.as_slice())
    );

    let mut wrong_policy = policy;
    wrong_policy.encapsulation_public_key_b64 = encode_canonical_base64(&other_pub);
    let _ = caller.group_secret_keys_by_epoch_id.remove(&epoch_id);
    let err = unwrap_current_group_kem_key(verified_bundle, &wrong_policy, "alice", &mut caller)
        .unwrap_err();
    assert!(
        err.to_string()
            .contains("does not match signed encapsulationPublicKey")
    );
}
