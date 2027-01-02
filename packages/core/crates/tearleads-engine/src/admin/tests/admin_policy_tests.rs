#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::RngPort;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};

use super::admin_policy_history_tests::{
    ALICE, BOB, GROUP_ID as ADMIN_GRP, MEMBER_GRP, ORG_ID, SIGNED_AT,
};
use crate::admin::policy_mutations::{
    AddGroupMemberInput, AuthoredPolicyRequestRef, GroupPolicyUpdateContext,
    InitialGroupPolicyInput, InitialOrgPolicyInput, OrgDirectorySuccessorInput,
    PolicyMutationResponseWire, RemoveGroupMemberInput, assert_principal_policy_mutation_receipt,
    build_add_group_member_policy, build_initial_group_policy, build_initial_organization_policy,
    build_organization_directory_successor_policy, build_remove_group_member_policy,
    build_revoke_group_container_grant_policy, build_rotate_group_key_policy,
    build_set_group_container_grant_policy, compute_authored_policy_head,
    unwrap_principal_secret_with_key,
};
use crate::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, OrganizationAuthorityDescriptor,
    PrincipalGrantEntry, PrincipalHeadRef, PrincipalMemberEnvelope, PrincipalProjectionEntry,
    PrincipalSigner, SignedPrincipalPolicyOutput, parse_organization_authority_descriptor,
};
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::{SyncError, hex_lower};
use crate::test_support::TestRng;

pub(crate) struct TestIdentityKeys {
    pub(crate) user_id: &'static str,
    pub(crate) dsa_pk: Vec<u8>,
    pub(crate) dsa_sk: Vec<u8>,
    pub(crate) dsa_fp: String,
    pub(crate) kem_pk: Vec<u8>,
    pub(crate) kem_sk: Vec<u8>,
    pub(crate) device_state_hash: String,
    pub(crate) bundle_fp: String,
}

impl TestIdentityKeys {
    pub(crate) fn generate(rng: &mut TestRng, user_id: &'static str) -> Self {
        let mut s1 = [0_u8; 32];
        let mut s2 = [0_u8; 64];
        rng.fill_bytes(&mut s1).unwrap();
        rng.fill_bytes(&mut s2).unwrap();
        let (verify_pk, sign_sk) = ml_dsa87_keygen(&s1).unwrap();
        let (encap_pk, decap_sk) = ml_kem1024_keygen(&s2).unwrap();
        let dsa_fp = hex_lower(&sha256_bytes(&verify_pk));
        let device_state_hash = hex_lower(&sha256_bytes(&encap_pk));
        let bundle_fp = hex_lower(&sha256_bytes(user_id.as_bytes()));
        Self {
            user_id,
            dsa_pk: verify_pk,
            dsa_sk: sign_sk,
            dsa_fp,
            kem_pk: encap_pk,
            kem_sk: decap_sk,
            device_state_hash,
            bundle_fp,
        }
    }

    pub(crate) fn signer(&self) -> PrincipalSigner<'_> {
        PrincipalSigner {
            user_id: self.user_id,
            device_id: "root",
            signing_public_key: &self.dsa_pk,
            signing_secret_key: &self.dsa_sk,
            checkpoints: RecipientCheckpoints::none(),
        }
    }

    pub(crate) fn projection(&self, role: &str) -> PrincipalProjectionEntry {
        PrincipalProjectionEntry {
            user_id: self.user_id.to_owned(),
            role: role.to_owned(),
            identity_bundle_fingerprint: self.bundle_fp.clone(),
        }
    }

    pub(crate) fn target(&self, epoch: u64) -> MemberEncryptionTarget {
        MemberEncryptionTarget {
            user_id: self.user_id.to_owned(),
            user_device_state_hash: self.device_state_hash.clone(),
            user_key_epoch: epoch,
            public_key: self.kem_pk.clone(),
        }
    }

    pub(crate) fn signer_key(&self) -> PrincipalPolicySignerKey {
        PrincipalPolicySignerKey {
            user_id: self.user_id.to_owned(),
            signing_key_fingerprint: self.dsa_fp.clone(),
            signing_public_key: self.dsa_pk.clone(),
        }
    }
}

pub(crate) fn plain_group_update_ctx<'a>(
    current: &'a CurrentPrincipalPolicySnapshot,
    signed_at: &'a str,
) -> GroupPolicyUpdateContext<'a> {
    GroupPolicyUpdateContext {
        current,
        external_authority: None,
        signed_at,
        container_mutations: None,
    }
}

pub(crate) fn founder_initial_group_policy(
    rng: &mut impl RngPort,
    founder: &TestIdentityKeys,
    group_id: &str,
    payload_ciphertext: &str,
    signed_at: &str,
) -> SignedPrincipalPolicyOutput {
    let founder_admin = founder.projection("admin");
    build_initial_group_policy(
        rng,
        &founder.signer(),
        &InitialGroupPolicyInput {
            group_id,
            payload_ciphertext,
            initial_projection: std::slice::from_ref(&founder_admin),
            initial_member_targets: &[founder.target(1)],
            initial_grants: &[],
            external_authority: None,
            signed_at,
        },
    )
    .unwrap()
}

#[derive(Clone, Copy)]
pub(crate) struct InitialOrgIds<'a> {
    pub(crate) organization: &'a str,
    pub(crate) admin_group: &'a str,
    pub(crate) member_group: &'a str,
}

pub(crate) fn founder_initial_org_policy(
    rng: &mut impl RngPort,
    founder: &TestIdentityKeys,
    ids: InitialOrgIds<'_>,
    group_heads: &[PrincipalHeadRef],
    signed_at: &str,
) -> SignedPrincipalPolicyOutput {
    build_initial_organization_policy(
        rng,
        &founder.signer(),
        &InitialOrgPolicyInput {
            organization_id: ids.organization,
            admin_group_id: ids.admin_group,
            member_group_id: ids.member_group,
            group_heads,
            founder_projection: &founder.projection("admin"),
            founder_target: &founder.target(1),
            signed_at,
        },
    )
    .unwrap()
}

pub(crate) fn founder_add_group_member(
    rng: &mut TestRng,
    founder: &TestIdentityKeys,
    current: &CurrentPrincipalPolicySnapshot,
    member: &TestIdentityKeys,
    role: &str,
    signed_at: &str,
) -> SignedPrincipalPolicyOutput {
    build_add_group_member_policy(
        rng,
        &founder.signer(),
        &AddGroupMemberInput {
            context: plain_group_update_ctx(current, signed_at),
            target_member: &member.projection(role),
            target_encryption: &member.target(1),
            current_member_targets: &[founder.target(1)],
            signer_encryption_secret_key: Some(&founder.kem_sk),
        },
    )
    .unwrap()
}

pub(crate) fn snapshot_from_output(
    out: &SignedPrincipalPolicyOutput,
    projection: Vec<PrincipalProjectionEntry>,
    grants: Vec<PrincipalGrantEntry>,
) -> CurrentPrincipalPolicySnapshot {
    let st = &out.request_json["state"];
    let envs: Vec<PrincipalMemberEnvelope> = out.request_json["memberEnvelopes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| PrincipalMemberEnvelope {
            user_id: e["userId"].as_str().unwrap().to_owned(),
            user_device_state_hash: e["userDeviceStateHash"].as_str().unwrap().to_owned(),
            user_key_epoch: e["userKeyEpoch"].as_u64().unwrap(),
            member_key_fingerprint: e["memberKeyFingerprint"].as_str().unwrap().to_owned(),
            kem_cipher_text: e["kemCipherText"].as_str().unwrap().to_owned(),
            wrapped_key: e["wrappedKey"].as_str().unwrap().to_owned(),
        })
        .collect();
    CurrentPrincipalPolicySnapshot {
        head: out.head.clone(),
        encapsulation_public_key: st["encapsulationPublicKey"].as_str().unwrap().to_owned(),
        payload_ciphertext: out.request_json["encryptedPayload"]["ciphertext"]
            .as_str()
            .unwrap()
            .to_owned(),
        projection,
        grants,
        member_envelopes: envs,
    }
}

fn alice_and_bob(seed: u8) -> (TestRng, TestIdentityKeys, TestIdentityKeys) {
    let mut rng = TestRng(seed);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    (rng, alice, bob)
}

#[test]
fn policy_mutations_add_remove_rotate_grants_and_org_directory() {
    let (mut rng, alice, bob) = alice_and_bob(3);
    let alice_admin = alice.projection("admin");
    let bob_member = bob.projection("member");

    // 1. Initial group policy v1.
    let g1 = founder_initial_group_policy(
        &mut rng,
        &alice,
        ADMIN_GRP,
        "opaque-group-payload",
        SIGNED_AT,
    );
    assert_eq!(g1.head.version, 1);
    assert_eq!(
        compute_authored_policy_head(&g1.request_json).unwrap(),
        g1.head
    );

    // 2. Add Bob without rotating key epoch (unwraps Alice's envelope & wraps for Bob).
    let snap1 = snapshot_from_output(&g1, vec![alice_admin.clone()], vec![]);
    let g2 = founder_add_group_member(&mut rng, &alice, &snap1, &bob, "member", SIGNED_AT);
    assert_eq!(g2.head.version, 2);
    assert_eq!(g2.head.key_epoch, 1);
    let snap2 = snapshot_from_output(&g2, vec![alice_admin.clone(), bob_member.clone()], vec![]);
    let unwrapped_by_bob = unwrap_principal_secret_with_key(
        &snap2.member_envelopes,
        &bob.kem_sk,
        &snap2.encapsulation_public_key,
    )
    .unwrap();
    assert_eq!(
        unwrapped_by_bob.as_slice(),
        g1.principal_secret_key.as_ref().unwrap().as_slice()
    );

    // 3. Grant & revoke container grant (revoke rotates epoch -> 2).
    let g3 = build_set_group_container_grant_policy(
        &mut rng,
        &alice.signer(),
        &plain_group_update_ctx(&snap2, SIGNED_AT),
        "ctr-1",
        "write",
    )
    .unwrap();
    assert_eq!(g3.head.key_epoch, 1);
    let snap3 = snapshot_from_output(
        &g3,
        vec![alice_admin.clone(), bob_member.clone()],
        vec![PrincipalGrantEntry {
            container_id: "ctr-1".to_owned(),
            access_level: "write".to_owned(),
        }],
    );
    let g4 = build_revoke_group_container_grant_policy(
        &mut rng,
        &alice.signer(),
        &plain_group_update_ctx(&snap3, SIGNED_AT),
        "ctr-1",
        &[alice.target(1), bob.target(1)],
    )
    .unwrap();
    assert_eq!(g4.head.key_epoch, 2);
    assert_remove_rotate_and_org_directory(&mut rng, &alice, &bob, &g1, &g4);
}

fn assert_remove_rotate_and_org_directory(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    bob: &TestIdentityKeys,
    g1: &SignedPrincipalPolicyOutput,
    g4: &SignedPrincipalPolicyOutput,
) {
    let alice_admin = alice.projection("admin");
    let bob_member = bob.projection("member");
    let snap4 = snapshot_from_output(g4, vec![alice_admin.clone(), bob_member], vec![]);
    let g5 = build_remove_group_member_policy(
        rng,
        &alice.signer(),
        &RemoveGroupMemberInput {
            context: plain_group_update_ctx(&snap4, SIGNED_AT),
            removed_user_id: BOB,
            remaining_member_targets: &[alice.target(1)],
            admin_group_id: ADMIN_GRP,
        },
    )
    .unwrap();
    assert_eq!(g5.head.key_epoch, 3);
    let snap5 = snapshot_from_output(&g5, vec![alice_admin.clone()], vec![]);
    assert!(
        build_remove_group_member_policy(
            rng,
            &alice.signer(),
            &RemoveGroupMemberInput {
                context: plain_group_update_ctx(&snap5, SIGNED_AT),
                removed_user_id: ALICE,
                remaining_member_targets: &[],
                admin_group_id: ADMIN_GRP,
            },
        )
        .is_err()
    );
    let g6 = build_rotate_group_key_policy(
        rng,
        &alice.signer(),
        &plain_group_update_ctx(&snap5, SIGNED_AT),
        &[alice.target(1)],
    )
    .unwrap();
    assert_eq!(g6.head.key_epoch, 4);
    assert_org_directory_and_receipt(rng, alice, g1, &g6);
}

fn assert_org_directory_and_receipt(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    g1: &SignedPrincipalPolicyOutput,
    g6: &SignedPrincipalPolicyOutput,
) {
    let alice_admin = alice.projection("admin");
    let mem1 =
        founder_initial_group_policy(rng, alice, MEMBER_GRP, "opaque-members-payload", SIGNED_AT);
    let org1 = founder_initial_org_policy(
        rng,
        alice,
        InitialOrgIds {
            organization: ORG_ID,
            admin_group: ADMIN_GRP,
            member_group: MEMBER_GRP,
        },
        &[g1.head.clone(), mem1.head.clone()],
        SIGNED_AT,
    );
    let desc = parse_organization_authority_descriptor(
        org1.request_json["encryptedPayload"]["ciphertext"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(desc.organization_id, ORG_ID);
    assert_eq!(desc.group_heads.len(), 2);

    let org_snap = snapshot_from_output(&org1, vec![alice_admin.clone()], vec![]);
    let org2 = build_organization_directory_successor_policy(
        rng,
        &alice.signer(),
        &OrgDirectorySuccessorInput {
            current: &org_snap,
            next_descriptor: &OrganizationAuthorityDescriptor {
                organization_id: ORG_ID.to_owned(),
                admin_group_id: ADMIN_GRP.to_owned(),
                member_group_id: MEMBER_GRP.to_owned(),
                group_heads: vec![g6.head.clone(), mem1.head],
            },
            admin_projection: &[alice_admin],
            admin_targets: &[alice.target(1)],
            signer_encryption_secret_key: None,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    assert_eq!(org2.head.version, 2);

    let ack = json!({
        "createdAt": SIGNED_AT,
        "head": org2.head.to_json(),
        "containerMutations": [],
    });
    assert_eq!(
        assert_principal_policy_mutation_receipt(
            AuthoredPolicyRequestRef::from_authored(&org2.request_json),
            PolicyMutationResponseWire::from_wire(&ack),
        )
        .unwrap()
        .head,
        org2.head
    );
    let mut forged = org2.head.clone();
    forged.version = 99;
    let forged_ack =
        json!({ "createdAt": SIGNED_AT, "head": forged.to_json(), "containerMutations": [] });
    assert!(matches!(
        assert_principal_policy_mutation_receipt(
            AuthoredPolicyRequestRef::from_authored(&org2.request_json),
            PolicyMutationResponseWire::from_wire(&forged_ack),
        ),
        Err(SyncError::Protocol(_))
    ));
    let mut bad_hex = org2.head.to_json();
    bad_hex["stateHash"] = json!("not-64-hex");
    assert!(matches!(
        crate::admin::policy_types::PrincipalHeadRef::from_json(&bad_hex),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn policy_mutations_fail_closed_when_targets_mismatch_projection() {
    let (mut rng, alice, bob) = alice_and_bob(0xA9);
    let alice_admin = alice.projection("admin");
    let bob_member = bob.projection("member");

    let g1 = build_initial_group_policy(
        &mut rng,
        &alice.signer(),
        &InitialGroupPolicyInput {
            group_id: ADMIN_GRP,
            payload_ciphertext: "ct-1",
            initial_projection: &[alice_admin.clone(), bob_member.clone()],
            initial_member_targets: &[alice.target(1), bob.target(1)],
            initial_grants: &[],
            external_authority: None,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let s1 = snapshot_from_output(&g1, vec![alice_admin.clone(), bob_member.clone()], vec![]);
    let ctx = plain_group_update_ctx(&s1, SIGNED_AT);

    // 1. Remove Bob with stale targets still including Bob -> refused.
    assert!(matches!(
        build_remove_group_member_policy(
            &mut rng,
            &alice.signer(),
            &RemoveGroupMemberInput {
                context: ctx.clone(),
                removed_user_id: BOB,
                remaining_member_targets: &[alice.target(1), bob.target(1)],
                admin_group_id: ADMIN_GRP,
            },
        ),
        Err(SyncError::Protocol(_))
    ));
    // 2. Remove Bob while omitting Alice from targets -> refused.
    assert!(matches!(
        build_remove_group_member_policy(
            &mut rng,
            &alice.signer(),
            &RemoveGroupMemberInput {
                context: ctx.clone(),
                removed_user_id: BOB,
                remaining_member_targets: &[],
                admin_group_id: ADMIN_GRP,
            },
        ),
        Err(SyncError::Protocol(_))
    ));
    // 3. Revoke container grant while omitting Bob from targets -> refused.
    assert!(matches!(
        build_revoke_group_container_grant_policy(
            &mut rng,
            &alice.signer(),
            &ctx,
            "ctr-1",
            &[alice.target(1)],
        ),
        Err(SyncError::Protocol(_))
    ));
    // 4. Add Bob with mismatched target_encryption.user_id -> refused.
    let g_only_alice = founder_initial_group_policy(&mut rng, &alice, ADMIN_GRP, "ct-1", SIGNED_AT);
    let s_only_alice = snapshot_from_output(&g_only_alice, vec![alice_admin], vec![]);
    assert!(matches!(
        build_add_group_member_policy(
            &mut rng,
            &alice.signer(),
            &AddGroupMemberInput {
                context: GroupPolicyUpdateContext {
                    current: &s_only_alice,
                    ..ctx
                },
                target_member: &bob_member,
                target_encryption: &alice.target(1),
                current_member_targets: &[alice.target(1)],
                signer_encryption_secret_key: Some(&alice.kem_sk),
            },
        ),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn a_first_policy_cannot_be_signed_before_it_has_a_key() {
    use crate::admin::policy_mutations::{
        SignPrincipalPolicyInput, sign_principal_policy_request, wrap_principal_secret_for_members,
    };

    let (mut rng, alice, _) = alice_and_bob(0xB3);
    let members = [alice.projection("admin")];
    let envelopes = wrap_principal_secret_for_members(
        &mut rng,
        &alice.kem_sk,
        &members,
        &[alice.target(1)],
        &RecipientCheckpoints::none(),
    )
    .unwrap();
    let keyless = SignPrincipalPolicyInput {
        member_envelopes: &envelopes,
        ..SignPrincipalPolicyInput::first("group", ADMIN_GRP, "ct-1", &members, SIGNED_AT)
    };
    let without_a_public_key = SignPrincipalPolicyInput {
        key_epoch: 1,
        ..keyless.clone()
    };
    for (policy, expected) in [
        (keyless, "key epoch must be a positive safe integer"),
        (
            without_a_public_key,
            "encapsulationPublicKey cannot be empty",
        ),
    ] {
        let refused = sign_principal_policy_request(&mut rng, &alice.signer(), &policy, None)
            .unwrap_err()
            .to_string();
        assert!(refused.contains(expected), "{refused}");
    }
}
