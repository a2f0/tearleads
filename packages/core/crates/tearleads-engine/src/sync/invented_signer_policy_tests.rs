//! Regression tests for policy warmup, pre-installed group policies, public
//! folder checks, staged policy rollback, and unreferenced authorizing paths.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint, get_access_manifest_checkpoint,
    get_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin::policy_mutations::{
    InitialGroupPolicyInput, MemberEncryptionTarget, PrincipalProjectionEntry, PrincipalSigner,
    build_initial_group_policy,
};
use crate::admin_group_commit_fixtures::{BOB, ORG, SIGNED_AT, TEAM};
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync_container_stale_projection_helpers::assert_refused;
use crate::sync_container_test_helpers::{SplitMixRng, UserActor};

use super::held_people_fixtures::{FOLDER, Person, rekeyed_by, rekeyed_in, shared_by, two_danas};
use super::invented_signer_tests::two_bobs;
use super::mutations::{ContainerShareRecipient, GroupPrincipalPolicyRef};
use super::recipient_checkpoints::RecipientCheckpoints;
use super::served_organization_tests::{DOCUMENT, document_in};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_recipient_refresh_fixtures::policy_answer;
use super::step_recipient_refresh_identity_tests::{Here, root_key_of};

const ORIGIN: &str = "https://api.tearleads.test";
const MISMATCH: KeyingVerificationCode = KeyingVerificationCode::HashMismatch;

pub(super) fn self_signed_v1_group(
    group_id: &str,
    signer: &Person,
) -> (GroupPrincipalPolicyRef, Value) {
    let mut rng = SplitMixRng(0x51);
    let uid = signer.id();
    let fp = user_identity_bundle_fingerprint(
        ORIGIN,
        uid,
        &signer.who.root_sign_pk,
        &signer.who.root_rec_pk,
    );
    let built = build_initial_group_policy(
        &mut rng,
        &PrincipalSigner {
            user_id: uid,
            device_id: "root",
            signing_public_key: &signer.who.root_sign_pk,
            signing_secret_key: &signer.who.root_sign_priv,
            checkpoints: RecipientCheckpoints::none(),
        },
        &InitialGroupPolicyInput {
            group_id,
            payload_ciphertext: "forged-ct",
            initial_projection: &[PrincipalProjectionEntry {
                user_id: uid.to_owned(),
                role: "admin".to_owned(),
                identity_bundle_fingerprint: fp.clone(),
            }],
            initial_member_targets: &[MemberEncryptionTarget {
                user_id: uid.to_owned(),
                user_device_state_hash: signer.actor.target.user_device_state_hash.clone(),
                user_key_epoch: u64::from(signer.actor.target.user_key_epoch),
                public_key: signer.actor.target.public_key.clone(),
            }],
            initial_grants: &[],
            external_authority: None,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let state = crate::admin_policy_history_tests::wire_state(&built);
    let enc_pk_b64 = state["encapsulationPublicKey"].as_str().unwrap().to_owned();
    let bundle = json!({
        "principalType": "group",
        "principalId": group_id,
        "currentState": state,
        "currentProjection": built.request_json["projection"],
        "currentGrants": built.request_json["grants"],
        "currentPayload": built.request_json["encryptedPayload"],
        "currentMemberEnvelopes": {
            "principalType": "group",
            "principalId": group_id,
            "epoch": built.head.key_epoch,
            "stateHash": built.head.state_hash,
            "envelopes": built.request_json["memberEnvelopes"],
        },
        "previousStates": [],
    });
    let policy = GroupPrincipalPolicyRef {
        principal_id: group_id.to_owned(),
        version: built.head.version,
        key_epoch: built.head.key_epoch,
        state_hash: built.head.state_hash,
        key_fingerprint: built.head.key_fingerprint,
        encapsulation_public_key_b64: enc_pk_b64,
        member_user_ids: vec![uid.to_owned()],
        member_identities: BTreeMap::from([(uid.to_owned(), fp)]),
        historical_heads: Vec::new(),
    };
    (policy, bundle)
}

pub(super) fn share_with_group_as(
    folder: &Value,
    signer: &Person,
    opener: &UserActor,
    policy: &GroupPrincipalPolicyRef,
    seed: u64,
) -> Value {
    let sharer = UserActor {
        author: signer.actor.author.clone(),
        target: opener.target.clone(),
        kem_sk: opener.kem_sk.clone(),
    };
    let recipient = ContainerShareRecipient::Group {
        policy,
        access_level: "write",
    };
    share_container_to(
        &mut SplitMixRng(seed),
        folder,
        &sharer,
        &recipient,
        SIGNED_AT,
    )
    .0
}

pub(super) fn install_policy_without_identities(here: &mut Here, policy: &GroupPrincipalPolicyRef) {
    let _ = pin_principal_policy_owner(&mut here.org.storage, "group", TEAM, ORG).unwrap();
    let _ = advance_principal_policy_checkpoint(
        &mut here.org.storage,
        "group",
        TEAM,
        ORG,
        i64::try_from(policy.version).unwrap(),
        &policy.state_hash,
        SIGNED_AT,
    )
    .unwrap();
    let mut from_page = policy.clone();
    from_page.member_identities.clear();
    for head in &mut from_page.historical_heads {
        head.member_identities.clear();
    }
    here.lane.register_group_policy(from_page);
}

/// Finding 1 (Blocker): An invented signer citing a self-signed v1 group policy
/// must not bypass `VouchedUsers::compared` or get pinned during policy warmup.
#[test]
fn invented_signer_citing_self_signed_group_policy_is_refused() {
    const FAKE_GROUP: &str = "grp-invented";
    let mut here = Here::new();
    let [dana, invented] = two_danas(ORG);
    let folder = here.folder_shared_with(&dana.actor);
    let (fake_policy, fake_bundle) = self_signed_v1_group(FAKE_GROUP, &invented);
    let forged = share_with_group_as(&folder, &invented, &here.alice, &fake_policy, 11);
    let honest = rekeyed_by(&dana.actor, &folder, [&here.alice, &dana.actor]);

    let served = StringMap::from([(FAKE_GROUP.to_owned(), fake_bundle)]);
    let refused = here.read(&forged, |req| {
        policy_answer(&served, req).or_else(|| invented.introduce(req))
    });
    assert_refused("self-signed group bypass", refused, MISMATCH);
    here.assert_knows_nothing_of(dana.id(), "self-signed group bypass");
    assert!(
        get_principal_policy_checkpoint(&mut here.org.storage, "group", FAKE_GROUP)
            .unwrap()
            .is_none(),
        "forged group policy must not be committed"
    );
    assert!(here.lane.group_policies().get(FAKE_GROUP).is_none());

    here.read(&honest, |req| dana.introduce(req)).unwrap();
    assert_eq!(here.stored_key(dana.id()), Some(root_key_of(&dana.who)));
}

/// Finding 2 (Major): A group policy pre-installed via `SyncInstallCredentials`
/// without `member_identities` must still hydrate identities so honest group
/// signers are accepted and invented ones are refused.
#[test]
fn preinstalled_group_policy_without_member_identities_hydrates_for_held_signer() {
    let [bob, invented] = two_bobs();
    for (label, person, should_accept) in [("invented", &invented, false), ("honest", &bob, true)] {
        let mut here = Here::new();
        let group = here.group_with(&bob);
        let folder = group.folder(FOLDER, &here.alice);
        let changed = rekeyed_in(&group.policies(), person, &folder, &[&here.alice]);

        // Simulate SyncInstallCredentials: checkpoint pinned for ORG, policy installed
        // with empty `member_identities` and caller already holding the group key.
        install_policy_without_identities(&mut here, &group.policy);

        let result = here.read(&changed, |req| group.answer(person, req));
        if should_accept {
            result.unwrap();
            assert!(here.stored_key(BOB).is_some(), "{label}");
            assert_eq!(here.incidents(), [], "{label}");
        } else {
            assert_refused(label, result, MISMATCH);
            here.assert_knows_nothing_of(BOB, label);
        }
    }
}

/// Findings 3 & 6 (Major + Minor): `check_public_folders` must run even when
/// `held.is_empty()` (all signers already pinned), distinguish `Rollback` from
/// `Equivocation`, and never retry an equivocating public folder when overtaken.
#[test]
fn public_folder_check_runs_when_all_signers_are_known_and_distinguishes_equivocation() {
    let mut here = Here::new();
    let [dana, _] = two_danas(ORG);
    let folder = here.folder_shared_with(&dana.actor);
    let newest = rekeyed_by(&here.alice, &folder, [&here.alice, &dana.actor]);
    let next = rekeyed_by(&dana.actor, &newest, [&here.alice, &dana.actor]);
    let older_doc = here.document_beside(DOCUMENT, &here.alice, &folder, &folder);
    let fork_folder = rekeyed_by(&dana.actor, &folder, [&here.alice, &dana.actor]);
    let fork_doc = here.document_beside(DOCUMENT, &here.alice, &folder, &fork_folder);
    let equiv_folder = rekeyed_by(&here.alice, &newest, [&here.alice, &dana.actor]);
    let equiv_doc = here.document_beside(DOCUMENT, &here.alice, &folder, &equiv_folder);

    // Pin Dana up front (advancing checkpoint to epoch 4 `next`) so `held` is empty.
    here.has_verified(&newest);
    here.read(&next, |req| dana.introduce(req)).unwrap();
    assert!(here.stored_key(dana.id()).is_some());

    // `folder` (epoch 2 < 4) is Rollback; `equiv_folder` (epoch 4 != `next`) is Equivocation.
    let rollback = here.read_document(&older_doc, &dana);
    assert_refused(
        "known signer rollback",
        rollback,
        KeyingVerificationCode::Rollback,
    );
    let equiv = here.read_document(&equiv_doc, &dana);
    assert_refused(
        "known signer equivocation",
        equiv,
        KeyingVerificationCode::Equivocation,
    );

    // Concurrent overtake must NOT excuse an Equivocation on a public folder.
    let mut race_here = Here::new();
    race_here.has_verified(&folder);
    let queries = Cell::new(0);
    let step = FetchVerifiedProjectionStep::document(DOCUMENT);
    let refused = race_here.read_while(step, Some(&newest), |req| {
        dana.introduce(req).unwrap_or_else(|| {
            queries.set(queries.get() + 1);
            encode_document_query_response(&fork_doc)
        })
    });
    assert_refused(
        "overtaken equivocation",
        refused,
        KeyingVerificationCode::Equivocation,
    );
    assert_eq!(queries.get(), 1);
}

/// Finding 4 (Major): Staged group policies must not be committed when the
/// citing primary projection or batch extra is rejected by signer comparison.
#[test]
fn rejected_projection_or_extra_does_not_commit_staged_group_policy() {
    const BAD_EXTRA: &str = "ctr-bad-extra";
    let [bob, _] = two_bobs();
    let [dana, invented] = two_danas(ORG);

    // Case A: Rejected primary projection citing a newly warmed group policy.
    let mut here_primary = Here::new();
    let group = here_primary.group_with(&bob);
    let shared_dana = here_primary.folder_shared_with(&dana.actor);
    let with_group = share_container_to(
        &mut SplitMixRng(12),
        &shared_dana,
        &here_primary.alice,
        &ContainerShareRecipient::Group {
            policy: &group.policy,
            access_level: "write",
        },
        SIGNED_AT,
    )
    .0;
    let forged = rekeyed_in(
        &group.policies(),
        &invented.actor,
        &with_group,
        &[&here_primary.alice, &invented.actor],
    );
    let refused = here_primary.read(&forged, |req| {
        policy_answer(&group.served, req).or_else(|| invented.introduce(req))
    });
    assert_refused("rejected primary", refused, MISMATCH);
    assert!(
        get_principal_policy_checkpoint(&mut here_primary.org.storage, "group", TEAM)
            .unwrap()
            .is_none(),
        "rejected primary must not commit staged group checkpoint"
    );
    assert!(here_primary.lane.group_policies().get(TEAM).is_none());

    // Case B: Accepted primary projection + batch extra rejected for invented signer.
    let mut here_batch = Here::new();
    let group = here_batch.group_with(&bob);
    let good_primary = shared_by(&here_batch.alice, FOLDER, &dana.actor);
    let bad_shared = shared_by(&here_batch.alice, BAD_EXTRA, &dana.actor);
    let bad_with_group = share_container_to(
        &mut SplitMixRng(13),
        &bad_shared,
        &here_batch.alice,
        &ContainerShareRecipient::Group {
            policy: &group.policy,
            access_level: "write",
        },
        SIGNED_AT,
    )
    .0;
    let bad_extra = rekeyed_in(
        &group.policies(),
        &invented.actor,
        &bad_with_group,
        &[&here_batch.alice, &invented.actor],
    );
    let step = FetchVerifiedProjectionStep::container_batch(FOLDER, vec![BAD_EXTRA.to_owned()]);
    here_batch
        .read_while(step, None, |req| {
            policy_answer(&group.served, req)
                .or_else(|| invented.introduce(req))
                .unwrap_or_else(|| encode_container_query_response(&[&good_primary, &bad_extra]))
        })
        .unwrap();
    assert!(
        get_principal_policy_checkpoint(&mut here_batch.org.storage, "group", TEAM)
            .unwrap()
            .is_none(),
        "rejected extra must not commit staged group checkpoint"
    );
    assert!(here_batch.lane.group_policies().get(TEAM).is_none());
    here_batch.assert_knows_nothing_of(dana.id(), "rejected extra");
}

/// Finding 5 (Major): An unreferenced folder pushed into
/// `authorizingContainerPaths` must not advance or poison its local container
/// checkpoint.
#[test]
fn unreferenced_authorizing_path_does_not_poison_folder_checkpoint() {
    const UNRELATED: &str = "ctr-unrelated";
    let mut here = Here::new();
    let [dana, invented] = two_danas(ORG);
    let folder = here.folder_shared_with(&dana.actor);
    let real_unrelated = shared_by(&here.alice, UNRELATED, &dana.actor);
    let forged_unrelated = rekeyed_by(
        &invented.actor,
        &real_unrelated,
        [&here.alice, &invented.actor],
    );
    let mut document = document_in(&here.alice, &folder);
    document["authorizingContainerPaths"]
        .as_array_mut()
        .unwrap()
        .push(forged_unrelated);
    let refused = here.read_document(&document, &invented).unwrap_err();
    assert!(refused.to_string().contains("not linked to"), "{refused:?}");
    here.assert_knows_nothing_of(dana.id(), "unreferenced authorizing path");
    assert!(
        get_access_manifest_checkpoint(&mut here.org.storage, "container", ORG, UNRELATED)
            .unwrap()
            .is_none(),
        "unreferenced authorizingContainerPaths entry must not advance checkpoint"
    );
    let honest_unrelated = rekeyed_by(&dana.actor, &real_unrelated, [&here.alice, &dana.actor]);
    let step = FetchVerifiedProjectionStep::container(UNRELATED);
    here.read_while(step, None, |req| {
        dana.introduce(req)
            .unwrap_or_else(|| encode_container_query_response(&[&honest_unrelated]))
    })
    .unwrap();
}
