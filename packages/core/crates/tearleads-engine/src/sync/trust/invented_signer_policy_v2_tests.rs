//! Regression tests for Round-6 & Round-7 findings: checking unpinned policy
//! signers against authorizing `identityBundleFingerprint`s (including v1
//! genesis), tracking held signers alongside staged policy signers across batch
//! outcomes, and rejecting uncorroborated root founders disproved by a trusted
//! signer in the same batch.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint, get_principal_policy_checkpoint,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin::policy_mutations::{
    GroupPolicyUpdateContext, InitialGroupPolicyInput, InitialOrgPolicyInput,
    MemberEncryptionTarget, PrincipalProjectionEntry, PrincipalSigner, SignedPrincipalPolicyOutput,
    build_initial_group_policy, build_initial_organization_policy,
    build_set_group_container_grant_policy,
};
use crate::admin::tests::admin_group_commit_fixtures::{ADMINS, BOB, MEMBERS, ORG, SIGNED_AT};
use crate::admin::tests::admin_policy_history_tests::wire_state;
use crate::admin::tests::admin_policy_tests::snapshot_from_output;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::assert_refused;
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor, make_root_plan};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use crate::sync::mutations::{ContainerShareRecipient, GroupPrincipalPolicyRef};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::policy_answer;
use crate::sync::steps::repair::step_recipient_refresh_identity_tests::{
    Here, identity, introduce_signer,
};
use crate::sync::trust::held_people_fixtures::{FOLDER, rekeyed_by, shared_by};
use crate::sync::trust::invented_signer_tests::two_bobs;
use crate::sync::trust::recipient_checkpoints::RecipientCheckpoints;

const ORIGIN: &str = "https://api.tearleads.test";
const MISMATCH: KeyingVerificationCode = KeyingVerificationCode::HashMismatch;

fn actor_signer(actor: &UserActor) -> PrincipalSigner<'_> {
    PrincipalSigner {
        user_id: &actor.author.signer_user_id,
        device_id: "root",
        signing_public_key: &actor.author.signer_public_key,
        signing_secret_key: &actor.author.signer_secret_key,
        checkpoints: RecipientCheckpoints::none(),
    }
}

fn actor_fp(actor: &UserActor) -> String {
    user_identity_bundle_fingerprint(
        ORIGIN,
        &actor.author.signer_user_id,
        &actor.author.signer_public_key,
        &actor.target.public_key,
    )
}

fn actor_member(actor: &UserActor, role: &str) -> PrincipalProjectionEntry {
    PrincipalProjectionEntry {
        user_id: actor.author.signer_user_id.clone(),
        role: role.to_owned(),
        identity_bundle_fingerprint: actor_fp(actor),
    }
}

fn actor_target(actor: &UserActor) -> MemberEncryptionTarget {
    MemberEncryptionTarget {
        user_id: actor.target.user_id.clone(),
        user_device_state_hash: actor.target.user_device_state_hash.clone(),
        user_key_epoch: u64::from(actor.target.user_key_epoch),
        public_key: actor.target.public_key.clone(),
    }
}

pub(in crate::sync) fn policy_bundle(
    principal_type: &str,
    principal_id: &str,
    out: &SignedPrincipalPolicyOutput,
    previous_states: &Value,
) -> Value {
    json!({
        "principalType": principal_type,
        "principalId": principal_id,
        "currentState": wire_state(out),
        "currentProjection": out.request_json["projection"],
        "currentGrants": out.request_json["grants"],
        "currentPayload": out.request_json["encryptedPayload"],
        "currentMemberEnvelopes": {
            "principalType": principal_type,
            "principalId": principal_id,
            "stateHash": out.head.state_hash,
            "epoch": out.head.key_epoch,
            "envelopes": out.request_json["memberEnvelopes"],
        },
        "previousStates": previous_states,
    })
}

fn v1_group_ref(
    group_id: &str,
    out: &SignedPrincipalPolicyOutput,
    members: &[&UserActor],
) -> GroupPrincipalPolicyRef {
    let enc_pk = out.request_json["state"]["encapsulationPublicKey"]
        .as_str()
        .unwrap()
        .to_owned();
    GroupPrincipalPolicyRef {
        principal_id: group_id.to_owned(),
        version: out.head.version,
        key_epoch: out.head.key_epoch,
        state_hash: out.head.state_hash.clone(),
        key_fingerprint: out.head.key_fingerprint.clone(),
        encapsulation_public_key_b64: enc_pk,
        member_user_ids: members
            .iter()
            .map(|a| a.author.signer_user_id.clone())
            .collect(),
        member_identities: members
            .iter()
            .map(|a| (a.author.signer_user_id.clone(), actor_fp(a)))
            .collect::<tearleads_core::canonical::StringMap<_>>(),
        historical_heads: vec![],
    }
}

fn share_folder_with_group(seed: u8, alice: &UserActor, policy: &GroupPrincipalPolicyRef) -> Value {
    let root = make_root_plan(&mut TestRng(seed), ORG, FOLDER, alice).writer_projection;
    let recipient = ContainerShareRecipient::Group {
        policy,
        access_level: "write",
    };
    share_container_to(
        &mut SplitMixRng(u64::from(seed) + 1),
        &root,
        alice,
        &recipient,
        SIGNED_AT,
    )
    .0
}

pub(in crate::sync) fn assert_no_policy_checkpoint(
    here: &mut Here,
    kind: &str,
    id: &str,
    msg: &str,
) {
    assert!(
        get_principal_policy_checkpoint(&mut here.org.storage, kind, id)
            .unwrap()
            .is_none(),
        "{msg}"
    );
}

fn init_group(
    rng: &mut SplitMixRng,
    signer: &UserActor,
    group_id: &str,
    payload: &str,
    proj: &[PrincipalProjectionEntry],
    targets: &[MemberEncryptionTarget],
) -> SignedPrincipalPolicyOutput {
    build_initial_group_policy(
        rng,
        &actor_signer(signer),
        &InitialGroupPolicyInput {
            group_id,
            payload_ciphertext: payload,
            initial_projection: proj,
            initial_member_targets: targets,
            initial_grants: &[],
            external_authority: None,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap()
}

/// Builds a v1 organization policy bundle signed by `founder` whose projection
/// commits `founder`'s identity fingerprint under [`ORIGIN`].
pub(in crate::sync) fn v1_org_bundle(org_id: &str, founder: &UserActor) -> Value {
    let mut rng = SplitMixRng(790);
    let member = actor_member(founder, "admin");
    let target = actor_target(founder);
    let proj = std::slice::from_ref(&member);
    let targets = std::slice::from_ref(&target);
    let admins = init_group(&mut rng, founder, ADMINS, ADMINS, proj, targets);
    let members = init_group(&mut rng, founder, MEMBERS, MEMBERS, proj, targets);
    let org = build_initial_organization_policy(
        &mut rng,
        &actor_signer(founder),
        &InitialOrgPolicyInput {
            organization_id: org_id,
            admin_group_id: ADMINS,
            member_group_id: MEMBERS,
            group_heads: &[members.head, admins.head],
            founder_projection: &member,
            founder_target: &target,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    policy_bundle("organization", org_id, &org, &json!([]))
}

fn two_step_group(
    group_id: &str,
    alice: &UserActor,
    real_bob: &UserActor,
    v2_signer: &UserActor,
) -> (GroupPrincipalPolicyRef, Value, Value) {
    let mut rng = SplitMixRng(601);
    let proj = vec![
        actor_member(alice, "admin"),
        actor_member(real_bob, "admin"),
    ];
    let g1 = init_group(
        &mut rng,
        alice,
        group_id,
        "group-v1",
        &proj,
        &[actor_target(alice), actor_target(real_bob)],
    );
    let snap1 = snapshot_from_output(&g1, proj, vec![]);
    let g2 = build_set_group_container_grant_policy(
        &mut rng,
        &actor_signer(v2_signer),
        &GroupPolicyUpdateContext {
            current: &snap1,
            external_authority: None,
            signed_at: SIGNED_AT,
            container_mutations: None,
        },
        FOLDER,
        "write",
    )
    .unwrap();
    let prev = json!([{
        "state": wire_state(&g1),
        "projection": g1.request_json["projection"],
        "grants": g1.request_json["grants"],
    }]);
    let bundle = policy_bundle("group", group_id, &g2, &prev);
    let g1_envelopes = json!({
        "principalType": "group",
        "principalId": group_id,
        "stateHash": g1.head.state_hash,
        "epoch": g1.head.key_epoch,
        "envelopes": g1.request_json["memberEnvelopes"],
    });
    (
        v1_group_ref(group_id, &g1, &[alice, real_bob]),
        bundle,
        g1_envelopes,
    )
}

fn serve_group(
    served: &StringMap<Value>,
    g1_envelopes: &Value,
    req: &HttpRequest,
) -> Option<HttpResponse> {
    if req.url.contains("/member-envelopes") {
        return Some(json_resp(200, g1_envelopes));
    }
    policy_answer(served, req)
}

/// Round-6 Blocker: An unpinned admin signing a successor policy state must
/// match the `identityBundleFingerprint` committed in the authorizing prior
/// projection; a forged v2 signed by an invented admin is refused.
#[test]
fn forged_successor_policy_signed_by_invented_admin_is_refused() {
    const GRP: &str = "grp-r6-forged";
    let mut here = Here::new();
    let [bob, invented] = two_bobs();
    let (policy_v1, forged_v2_bundle, g1_envs) = two_step_group(GRP, &here.alice, &bob, &invented);
    let folder = share_folder_with_group(61, &here.alice, &policy_v1);
    let served = StringMap::from([(GRP.to_owned(), forged_v2_bundle)]);
    let refused = here.read_while(
        FetchVerifiedProjectionStep::container(FOLDER),
        None,
        |req| {
            serve_group(&served, &g1_envs, req)
                .or_else(|| introduce_signer(&invented, req))
                .unwrap_or_else(|| encode_container_query_response(&[&folder]))
        },
    );
    assert_refused("forged policy v2", refused, MISMATCH);
    here.assert_knows_nothing_of(BOB, "forged policy v2");
    assert_no_policy_checkpoint(
        &mut here,
        "group",
        GRP,
        "hijacked policy v2 must not commit",
    );
}

/// Round-6 Major: An honest unpinned policy signer who also signed a batch
/// extra skipped for rollback must still be pinned when their policy commits.
#[test]
fn rollback_extra_still_pins_honest_held_policy_signer() {
    const GRP: &str = "grp-r6-honest";
    const EXTRA: &str = "ctr-r6-rollback";
    let mut here = Here::new();
    let [bob, _] = two_bobs();
    let (policy_v1, honest_v2_bundle, g1_envs) = two_step_group(GRP, &here.alice, &bob, &bob);
    let primary = share_folder_with_group(63, &here.alice, &policy_v1);
    let extra_shared = shared_by(&here.alice, EXTRA, &bob);
    let extra_old = rekeyed_by(&bob, &extra_shared, [&here.alice, &bob]);
    let extra_newer = rekeyed_by(&here.alice, &extra_old, [&here.alice, &bob]);
    // Pre-verify a newer state of EXTRA so `extra_old` is skipped for Rollback.
    let _ = advance_access_manifest_checkpoint(
        &mut here.org.storage,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG.to_owned(),
            object_id: EXTRA.to_owned(),
            epoch: 3,
            manifest_hash: extra_newer["path"][0]["manifestHash"]
                .as_str()
                .unwrap()
                .to_owned(),
            updated_at: SIGNED_AT.to_owned(),
        },
    )
    .unwrap();
    let served = StringMap::from([(GRP.to_owned(), honest_v2_bundle)]);
    let step = FetchVerifiedProjectionStep::container_batch(FOLDER, vec![EXTRA.to_owned()]);
    here.read_while(step, None, |req| {
        serve_group(&served, &g1_envs, req)
            .or_else(|| introduce_signer(&bob, req))
            .unwrap_or_else(|| encode_container_query_response(&[&primary, &extra_old]))
    })
    .unwrap();
    assert!(
        here.stored_key(BOB).is_some(),
        "honest held policy signer must be pinned alongside committed policy"
    );
}

/// Round-7 Blocker: A compromised server serving a real v1 policy signer's
/// `signingPublicKey` paired with a substituted attacker `encapsulationPublicKey`
/// must be refused because the signer's signed v1 projection commits their real
/// `identityBundleFingerprint`.
#[test]
fn v1_policy_signer_with_substituted_recovery_key_is_refused() {
    const GRP: &str = "grp-r7-v1-sub";
    let mut here = Here::new();
    let [bob, attacker] = two_bobs();
    let proj = vec![
        actor_member(&bob, "admin"),
        actor_member(&here.alice, "member"),
    ];
    let g1 = init_group(
        &mut SplitMixRng(701),
        &bob,
        GRP,
        "v1-by-bob",
        &proj,
        &[actor_target(&bob), actor_target(&here.alice)],
    );
    let policy_v1 = v1_group_ref(GRP, &g1, &[&bob, &here.alice]);
    let folder = share_folder_with_group(71, &here.alice, &policy_v1);
    let served = StringMap::from([(GRP.to_owned(), policy_bundle("group", GRP, &g1, &json!([])))]);
    // Serve Bob's REAL signing key paired with ATTACKER's encapsulationPublicKey.
    let substituted = identity(
        ORIGIN,
        BOB,
        &bob.author.signer_public_key,
        &bob.author.signer_secret_key,
        &attacker.target.public_key,
    );
    let refused = here.read_while(
        FetchVerifiedProjectionStep::container(FOLDER),
        None,
        |req| {
            if req.url.ends_with(&format!("/auth/user-identity/{BOB}")) {
                return json_resp(200, &substituted);
            }
            if req.url.contains(&format!("/auth/device-states/{BOB}")) {
                return json_resp(404, &json!({ "error": "User not found" }));
            }
            policy_answer(&served, req)
                .unwrap_or_else(|| encode_container_query_response(&[&folder]))
        },
    );
    assert_refused("v1 substituted recovery key", refused, MISMATCH);
    here.assert_knows_nothing_of(BOB, "v1 substituted recovery key");
    assert_no_policy_checkpoint(
        &mut here,
        "group",
        GRP,
        "v1 group with substituted signer recovery key must not commit",
    );
}

/// Round-7 Minor: An uncorroborated root founder (`made_a_root`) who is
/// contradicted by a trusted signer on an extra in the same batch must be
/// refused rather than pinned.
#[test]
fn uncorroborated_root_founder_disproved_by_trusted_extra_is_refused() {
    const FAKE_ORG: &str = "org-r7-fake";
    const EXTRA: &str = "ctr-r7-contradict";
    let mut here = Here::new();
    let [bob, mut invented] = two_bobs();
    invented.target.user_device_state_hash = "b".repeat(64);
    invented.target.user_key_epoch = 2;
    let fake_root = make_root_plan(&mut TestRng(75), FAKE_ORG, FOLDER, &invented).writer_projection;
    let extra_shared = shared_by(&here.alice, EXTRA, &bob);
    let extra_forged = rekeyed_by(&invented, &extra_shared, [&here.alice, &invented]);
    let served = StringMap::from([(FAKE_ORG.to_owned(), v1_org_bundle(FAKE_ORG, &invented))]);
    let step = FetchVerifiedProjectionStep::container_batch(FOLDER, vec![EXTRA.to_owned()]);
    let refused = here.read_while(step, None, |req| {
        policy_answer(&served, req)
            .or_else(|| introduce_signer(&invented, req))
            .unwrap_or_else(|| encode_container_query_response(&[&fake_root, &extra_forged]))
    });
    assert_refused("disproved uncorroborated root founder", refused, MISMATCH);
    here.assert_knows_nothing_of(BOB, "disproved uncorroborated root founder");
    assert_no_policy_checkpoint(
        &mut here,
        "organization",
        FAKE_ORG,
        "org founded by disproved signer must not commit",
    );
}
