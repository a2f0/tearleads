//! Regression tests for Round-6 findings: checking unpinned policy signers
//! against authorizing `identityBundleFingerprint`s and tracking held signers
//! alongside staged policy signers across batch outcomes.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint, get_principal_policy_checkpoint,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin::policy_mutations::{
    GroupPolicyUpdateContext, InitialGroupPolicyInput, MemberEncryptionTarget,
    PrincipalProjectionEntry, PrincipalSigner, build_initial_group_policy,
    build_set_group_container_grant_policy,
};
use crate::admin_group_commit_fixtures::{ALICE, BOB, ORG, SIGNED_AT};
use crate::admin_policy_history_tests::wire_state;
use crate::admin_policy_tests::snapshot_from_output;
use crate::sync_container_query_helpers::{encode_container_query_response, share_container_to};
use crate::sync_container_stale_projection_helpers::assert_refused;
use crate::sync_container_test_helpers::{SplitMixRng, UserActor, make_root_plan};
use crate::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use super::held_people_fixtures::{FOLDER, rekeyed_by, shared_by};
use super::invented_signer_tests::two_bobs;
use super::mutations::{ContainerShareRecipient, GroupPrincipalPolicyRef};
use super::recipient_checkpoints::RecipientCheckpoints;
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_recipient_refresh_fixtures::policy_answer;
use super::step_recipient_refresh_identity_tests::{Here, introduce_signer};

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

fn two_step_group(
    group_id: &str,
    alice: &UserActor,
    real_bob: &UserActor,
    v2_signer: &UserActor,
) -> (GroupPrincipalPolicyRef, Value, Value) {
    let mut rng = SplitMixRng(601);
    let fp = |actor: &UserActor| {
        user_identity_bundle_fingerprint(
            ORIGIN,
            &actor.author.signer_user_id,
            &actor.author.signer_public_key,
            &actor.target.public_key,
        )
    };
    let proj = vec![
        PrincipalProjectionEntry {
            user_id: ALICE.to_owned(),
            role: "admin".to_owned(),
            identity_bundle_fingerprint: fp(alice),
        },
        PrincipalProjectionEntry {
            user_id: BOB.to_owned(),
            role: "admin".to_owned(),
            identity_bundle_fingerprint: fp(real_bob),
        },
    ];
    let target = |actor: &UserActor| MemberEncryptionTarget {
        user_id: actor.target.user_id.clone(),
        user_device_state_hash: actor.target.user_device_state_hash.clone(),
        user_key_epoch: u64::from(actor.target.user_key_epoch),
        public_key: actor.target.public_key.clone(),
    };
    let g1 = build_initial_group_policy(
        &mut rng,
        &actor_signer(alice),
        &InitialGroupPolicyInput {
            group_id,
            payload_ciphertext: "group-v1",
            initial_projection: &proj,
            initial_member_targets: &[target(alice), target(real_bob)],
            initial_grants: &[],
            external_authority: None,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let s1 = wire_state(&g1);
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
    let bundle = json!({
        "principalType": "group",
        "principalId": group_id,
        "currentState": wire_state(&g2),
        "currentProjection": g2.request_json["projection"],
        "currentGrants": g2.request_json["grants"],
        "currentPayload": g2.request_json["encryptedPayload"],
        "currentMemberEnvelopes": {
            "principalType": "group",
            "principalId": group_id,
            "stateHash": g2.head.state_hash,
            "epoch": g2.head.key_epoch,
            "envelopes": g2.request_json["memberEnvelopes"],
        },
        "previousStates": [{
            "state": s1,
            "projection": g1.request_json["projection"],
            "grants": g1.request_json["grants"],
        }],
    });
    let g1_envelopes = json!({
        "principalType": "group",
        "principalId": group_id,
        "stateHash": g1.head.state_hash,
        "epoch": g1.head.key_epoch,
        "envelopes": g1.request_json["memberEnvelopes"],
    });
    let policy_v1 = GroupPrincipalPolicyRef {
        principal_id: group_id.to_owned(),
        version: g1.head.version,
        key_epoch: g1.head.key_epoch,
        state_hash: g1.head.state_hash,
        key_fingerprint: g1.head.key_fingerprint,
        encapsulation_public_key_b64: snap1.encapsulation_public_key,
        member_user_ids: vec![ALICE.to_owned(), BOB.to_owned()],
        member_identities: BTreeMap::from([
            (ALICE.to_owned(), fp(alice)),
            (BOB.to_owned(), fp(real_bob)),
        ]),
        historical_heads: vec![],
    };
    (policy_v1, bundle, g1_envelopes)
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
    let root = make_root_plan(&mut TestRng(61), ORG, FOLDER, &here.alice).writer_projection;
    let recipient = ContainerShareRecipient::Group {
        policy: &policy_v1,
        access_level: "write",
    };
    let folder = share_container_to(
        &mut SplitMixRng(62),
        &root,
        &here.alice,
        &recipient,
        SIGNED_AT,
    )
    .0;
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
    assert!(
        get_principal_policy_checkpoint(&mut here.org.storage, "group", GRP)
            .unwrap()
            .is_none(),
        "hijacked policy v2 must not commit"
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
    let root = make_root_plan(&mut TestRng(63), ORG, FOLDER, &here.alice).writer_projection;
    let recipient = ContainerShareRecipient::Group {
        policy: &policy_v1,
        access_level: "write",
    };
    let primary = share_container_to(
        &mut SplitMixRng(64),
        &root,
        &here.alice,
        &recipient,
        SIGNED_AT,
    )
    .0;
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
