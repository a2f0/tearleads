//! Exhaustive field-level and negative decoder assertions for group mutation
//! and grant revocation `RemoteOrgWorkflowRequest` operations.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_core::hash::sha256_bytes;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    RemoteCurrentPrincipalSnapshot, RemoteDeviceActorKind, RemoteGroupCommitRemat,
    RemoteJournalSubmission, RemoteOrgWorkflowOperation, RemoteOrgWorkflowRequest,
    RemotePolicyHistorySigner, RemotePrincipalGrantEntry, RemotePrincipalProjectionEntry,
    RemoteRetirementPin, SyncGroupPrincipalPolicy,
};
use tearleads_proto::v1::ErrorCode;

use crate::commands_remote_auth_parse::OwnedDeviceActor;
use crate::commands_remote_org_groups_parse::{
    AddGroupMemberPayload, GroupCreatePayload, RemoveGroupMemberPayload,
};
use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::proto_remote_org::decode_remote_org_workflow_request;
use crate::tests_remote_auth_parse::{actor_with, sample_root_keys};
use crate::tests_remote_container_proto::{HEX64_A, HEX64_B, sample_author};
use crate::tests_remote_org_proto::{
    decode_spec, org_req, sample_envelope, sample_head, sample_member_target, sample_scope,
    sample_signer,
};

fn sample_journal() -> RemoteJournalSubmission {
    RemoteJournalSubmission {
        scope: Some(sample_scope()),
        signing_public_key: vec![1; 4],
        signing_secret_key: vec![2; 4],
        read_model_cursor: Some("cur-1".to_owned()),
        group_id: "grp-1".to_owned(),
    }
}

fn sample_projection_entry() -> RemotePrincipalProjectionEntry {
    RemotePrincipalProjectionEntry {
        user_id: "u-2".to_owned(),
        role: "member".to_owned(),
        identity_bundle_fingerprint: HEX64_B.to_owned(),
    }
}

fn sample_snapshot() -> RemoteCurrentPrincipalSnapshot {
    RemoteCurrentPrincipalSnapshot {
        head: Some(sample_head(Some("group"))),
        encapsulation_public_key: "AAAA".to_owned(),
        payload_ciphertext: "cipher".to_owned(),
        projection: vec![sample_projection_entry()],
        grants: vec![RemotePrincipalGrantEntry {
            container_id: "c-1".to_owned(),
            access_level: "write".to_owned(),
        }],
        member_envelopes: vec![sample_envelope()],
    }
}

fn sample_retirement_pin() -> RemoteRetirementPin {
    RemoteRetirementPin {
        organization_id: "org-1".to_owned(),
        principal_id: "grp-1".to_owned(),
        policy_state_hash: HEX64_A.to_owned(),
    }
}

fn sample_remat() -> RemoteGroupCommitRemat {
    let mut rem = RemoteGroupCommitRemat::default();
    rem.author = Some(sample_author());
    rem.known_keks.insert("ep-1".to_owned(), vec![0xaa; 32]);
    rem.group_grants = vec![RemotePrincipalGrantEntry {
        container_id: "c-grp".to_owned(),
        access_level: "write".to_owned(),
    }];
    rem.group_key_rotated = true;
    rem.revoked_container_id = Some("c-revoked".to_owned());
    rem.member_group_id = Some("grp-members".to_owned());
    rem.member_grants = vec![RemotePrincipalGrantEntry {
        container_id: "c-mem".to_owned(),
        access_level: "read".to_owned(),
    }];
    rem.member_key_rotated = true;
    rem.pre_commit_group_policy = Some(SyncGroupPrincipalPolicy {
        principal_id: "grp-1".to_owned(),
        version: 4,
        key_epoch: 2,
        state_hash: HEX64_A.to_owned(),
        key_fingerprint: HEX64_B.to_owned(),
        encapsulation_public_key: vec![0x33; 8],
        member_user_ids: vec!["u-1".to_owned()],
        historical_heads: vec![],
    });
    rem.retirement_pin = Some(sample_retirement_pin());
    rem
}

#[test]
fn org_decoder_preserves_create_delete_and_revoke_grant_with_retirement_pin() {
    let OrgWorkflowSpec::CreateGroup { journal, payload } =
        decode_spec(&org_req(RemoteOrgWorkflowOperation::CreateGroup, |r| {
            r.journal = Some(sample_journal());
            r.name = Some("Engineering".to_owned());
            r.payload_ciphertext = Some("cipher".to_owned());
            r.initial_projection = vec![sample_projection_entry()];
            r.member_targets = vec![sample_member_target()];
            r.initial_grants = vec![RemotePrincipalGrantEntry {
                container_id: "c-1".to_owned(),
                access_level: "read".to_owned(),
            }];
            r.external_authority_head = Some(sample_head(Some("group")));
            r.organization_policy_json = Some(r#"{"version":3}"#.to_owned());
            r.signer = Some(sample_signer());
        }))
    else {
        panic!("expected CreateGroup author");
    };
    assert_eq!(journal.group_id, "grp-1");
    let GroupCreatePayload::Author(a) = *payload else {
        panic!("expected GroupCreatePayload::Author");
    };
    assert_eq!(a.name.as_deref(), Some("Engineering"));
    assert_eq!(a.payload_ciphertext, "cipher");
    assert_eq!(
        (
            a.initial_projection.len(),
            a.initial_member_targets.len(),
            a.initial_grants.len()
        ),
        (1, 1, 1)
    );
    assert_eq!(a.external_authority.unwrap().principal_id, "grp-1");
    assert_eq!(a.organization_policy.unwrap()["version"], 3);

    let OrgWorkflowSpec::CreateGroup { payload, .. } =
        decode_spec(&org_req(RemoteOrgWorkflowOperation::CreateGroup, |r| {
            r.journal = Some(sample_journal());
            r.request_json = Some(r#"{"groupId":"grp-1"}"#.to_owned());
        }))
    else {
        panic!("expected CreateGroup pre-authored");
    };
    assert!(matches!(*payload, GroupCreatePayload::PreAuthored(ref v) if v["groupId"] == "grp-1"));

    let OrgWorkflowSpec::DeleteGroup { journal, request } =
        decode_spec(&org_req(RemoteOrgWorkflowOperation::DeleteGroup, |r| {
            r.journal = Some(sample_journal());
            r.request_json = Some(r#"{"delete":true}"#.to_owned());
        }))
    else {
        panic!("expected DeleteGroup");
    };
    assert_eq!(journal.read_model_cursor.as_deref(), Some("cur-1"));
    assert_eq!(request["delete"], true);

    let OrgWorkflowSpec::RevokeGrant {
        container_id,
        request,
        retirement_pin,
    } = decode_spec(&org_req(RemoteOrgWorkflowOperation::RevokeGrant, |r| {
        r.container_id = Some("c-1".to_owned());
        r.request_json = Some(r#"{"subject":"grp-1"}"#.to_owned());
        r.retirement_pin = Some(sample_retirement_pin());
    }))
    else {
        panic!("expected RevokeGrant");
    };
    assert_eq!(container_id, "c-1");
    assert_eq!(request["subject"], "grp-1");
    let pin = retirement_pin.expect("retirement_pin");
    assert_eq!(
        (
            pin.organization_id.as_str(),
            pin.principal_id.as_str(),
            pin.policy_state_hash.as_str()
        ),
        ("org-1", "grp-1", HEX64_A)
    );
}

#[test]
fn org_decoder_preserves_add_remove_member_and_full_rematerialize_fields() {
    let OrgWorkflowSpec::AddUserToGroup {
        payload,
        rematerialize,
        ..
    } = decode_spec(&org_req(RemoteOrgWorkflowOperation::AddUserToGroup, |r| {
        r.journal = Some(sample_journal());
        r.current = Some(sample_snapshot());
        r.target_member = Some(sample_projection_entry());
        r.target_encryption = Some(sample_member_target());
        r.member_targets = vec![sample_member_target()];
        r.signer_encryption_secret_key = Some(vec![8; 4]);
        r.has_container_mutations = true;
        r.signer = Some(sample_signer());
        r.rematerialize = Some(sample_remat());
    }))
    else {
        panic!("expected AddUserToGroup");
    };
    let AddGroupMemberPayload::Author(a) = *payload else {
        panic!("expected AddGroupMemberPayload::Author");
    };
    assert_eq!(a.target_member.user_id, "u-2");
    assert_eq!(a.target_encryption.user_id, "u-2");
    assert_eq!(
        a.signer_encryption_secret_key.as_deref().map(Vec::as_slice),
        Some(&[8; 4][..])
    );
    assert!(a.container_mutations.as_ref().is_some_and(Vec::is_empty));
    let rem = rematerialize.expect("rematerialize");
    assert!(rem.group_key_rotated && rem.member_key_rotated);
    assert_eq!(rem.known_keks.get("ep-1").map(|k| k[0]), Some(0xaa));
    assert_eq!(rem.revoked_container_id.as_deref(), Some("c-revoked"));
    assert_eq!(rem.member_group_id.as_deref(), Some("grp-members"));
    assert_eq!((rem.group_grants.len(), rem.member_grants.len()), (1, 1));
    let pre = rem
        .pre_commit_group_policy
        .expect("pre_commit_group_policy");
    assert_eq!(
        (pre.principal_id.as_str(), pre.version, pre.key_epoch),
        ("grp-1", 4, 2)
    );
    let pin = rem.retirement_pin.expect("rematerialize.retirement_pin");
    assert_eq!(
        (
            pin.organization_id.as_str(),
            pin.principal_id.as_str(),
            pin.policy_state_hash.as_str()
        ),
        ("org-1", "grp-1", HEX64_A)
    );

    let OrgWorkflowSpec::RemoveUserFromGroup {
        payload,
        rematerialize,
        ..
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::RemoveUserFromGroup,
        |r| {
            r.journal = Some(sample_journal());
            r.current = Some(sample_snapshot());
            r.removed_user_id = Some("u-2".to_owned());
            r.member_targets = vec![sample_member_target()];
            r.container_mutations_json = vec![r#"{"op":"rekey"}"#.to_owned()];
            r.signer = Some(sample_signer());
            r.rematerialize = Some(sample_remat());
        },
    ))
    else {
        panic!("expected RemoveUserFromGroup");
    };
    let RemoveGroupMemberPayload::Author(rm) = *payload else {
        panic!("expected RemoveGroupMemberPayload::Author");
    };
    assert_eq!(rm.removed_user_id, "u-2");
    assert_eq!(rm.container_mutations.as_ref().map(Vec::len), Some(1));
    assert!(rematerialize.is_some());

    for bad_mix in [
        org_req(RemoteOrgWorkflowOperation::CreateGroup, |r| {
            r.journal = Some(sample_journal());
            r.request_json = Some("{}".to_owned());
            r.signer = Some(sample_signer());
        }),
        org_req(RemoteOrgWorkflowOperation::AddUserToGroup, |r| {
            r.journal = Some(sample_journal());
            r.request_json = Some("{}".to_owned());
            r.current = Some(sample_snapshot());
        }),
        org_req(RemoteOrgWorkflowOperation::RemoveUserFromGroup, |r| {
            r.journal = Some(sample_journal());
            r.request_json = Some("{}".to_owned());
            r.removed_user_id = Some("u-2".to_owned());
        }),
    ] {
        let Err(err) = decode_remote_org_workflow_request(&bad_mix) else {
            panic!("expected invalid_argument for mixed pre-authored + author group op");
        };
        assert_eq!(err.code, ErrorCode::InvalidArgument);
    }
}

#[test]
fn org_decoder_preserves_rewrap_roster_verify_and_rotation_fields() {
    let signer_pub = vec![0x42; 8];
    let signer_fp = hex_lower(&sha256_bytes(&signer_pub));
    let policy_signer = RemotePolicyHistorySigner {
        user_id: "u-1".to_owned(),
        signing_public_key: signer_pub,
        signing_key_fingerprint: Some(signer_fp),
    };

    let OrgWorkflowSpec::RewrapPrincipalMemberEnvelopes {
        current_member_envelopes,
        expected_encapsulation_public_key,
        targets,
        ..
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::RewrapPrincipalMemberEnvelopes,
        |r| {
            r.current_member_envelopes = vec![sample_envelope()];
            r.expected_encapsulation_public_key = Some("AAAA".to_owned());
            r.member_targets = vec![sample_member_target()];
        },
    ))
    else {
        panic!("expected RewrapPrincipalMemberEnvelopes");
    };
    assert_eq!(
        (
            current_member_envelopes.len(),
            targets.len(),
            expected_encapsulation_public_key.as_str()
        ),
        (1, 1, "AAAA")
    );

    let OrgWorkflowSpec::VerifyRosterRecipient(verify) = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::VerifyRosterRecipient,
        |r| {
            r.organization_id = Some("org-1".to_owned());
            r.user_id = Some("u-2".to_owned());
            r.members_group_id = Some("grp-members".to_owned());
            r.members_state_hash = Some(HEX64_B.to_owned());
            r.policy_signers = vec![policy_signer];
        },
    )) else {
        panic!("expected VerifyRosterRecipient");
    };
    assert_eq!(
        (verify.organization_id.as_str(), verify.user_id.as_str()),
        ("org-1", "u-2")
    );
    assert_eq!(verify.members_group_id.as_deref(), Some("grp-members"));
    assert_eq!(verify.members_state_hash.as_deref(), Some(HEX64_B));
    assert_eq!(verify.signers.len(), 1);

    let mut rot_req = org_req(RemoteOrgWorkflowOperation::FlushPersonalOrgRotation, |r| {
        r.organization_id = Some("org-1".to_owned());
        r.user_id = Some("u-1".to_owned());
    });
    rot_req.root_signing_public_key = Some(vec![1; 4]);
    rot_req.root_recovery_public_key = Some(vec![3; 4]);
    rot_req.actor = Some(actor_with(RemoteDeviceActorKind::Root, |a| {
        a.root_keys = Some(sample_root_keys());
    }));
    rot_req.current_key_epoch = Some(2);
    rot_req.include_all_members = true;
    let OrgWorkflowSpec::FlushPersonalOrgRotation(rot) = decode_spec(&rot_req) else {
        panic!("expected FlushPersonalOrgRotation");
    };
    assert!(matches!(rot.actor, OwnedDeviceActor::Root(_)));
    assert_eq!(rot.explicit_current_key_epoch, Some(2));
    assert!(rot.include_all_members);
}

#[test]
fn org_workflow_decoder_rejects_missing_booleans_conflicts_and_bad_enums() {
    let bad_org_cases = vec![
        RemoteOrgWorkflowRequest::default(),
        org_req(
            RemoteOrgWorkflowOperation::UpdateOrganizationMembership,
            |r| r.organization_id = Some("org-1".to_owned()),
        ),
        org_req(
            RemoteOrgWorkflowOperation::SetRosterTwoFactorRequired,
            |r| {
                r.organization_id = Some("org-1".to_owned());
                r.user_id = Some("u-1".to_owned());
            },
        ),
        org_req(RemoteOrgWorkflowOperation::UpdateOrgProfile, |r| {
            r.organization_id = Some("org-1".to_owned());
        }),
        org_req(RemoteOrgWorkflowOperation::UpdateOrgProfile, |r| {
            r.organization_id = Some("org-1".to_owned());
            r.profile_document_id = Some("doc-1".to_owned());
            r.clear_profile_document_id = true;
        }),
        org_req(RemoteOrgWorkflowOperation::LeaveOrganization, |r| {
            r.organization_id = Some("org-1".to_owned());
            r.withdraw = true;
            r.leave_request_json = Some("{}".to_owned());
        }),
        org_req(RemoteOrgWorkflowOperation::LeaveOrganization, |r| {
            r.organization_id = Some("org-1".to_owned());
            r.leave_request_json = Some("{}".to_owned());
            r.signer = Some(sample_signer());
        }),
        org_req(RemoteOrgWorkflowOperation::ImportVerifiedUser, |r| {
            r.user_id = Some("u-1".to_owned());
            r.provenance = 99;
        }),
        org_req(RemoteOrgWorkflowOperation::FlushPersonalOrgRotation, |r| {
            r.organization_id = Some("org-1".to_owned());
            r.user_id = Some("u-1".to_owned());
            r.root_signing_public_key = Some(vec![1; 4]);
            r.root_recovery_public_key = Some(vec![3; 4]);
            r.current_key_epoch = Some(0);
        }),
        org_req(RemoteOrgWorkflowOperation::LoadPolicyHistory, |r| {
            r.organization_id = Some("org-1".to_owned());
            r.principal_type = Some("group".to_owned());
            r.principal_id = Some("grp-1".to_owned());
            r.policy_signers = vec![RemotePolicyHistorySigner {
                user_id: "u-1".to_owned(),
                signing_public_key: vec![0x42; 8],
                signing_key_fingerprint: Some(HEX64_A.to_owned()),
            }];
        }),
    ];
    for bad_org in bad_org_cases {
        let Err(err) = decode_remote_org_workflow_request(&bad_org) else {
            panic!("expected invalid_argument for malformed org workflow");
        };
        assert_eq!(err.code, ErrorCode::InvalidArgument);
    }
    #[cfg(not(feature = "billing"))]
    {
        let restore_req = org_req(RemoteOrgWorkflowOperation::CreateOrganization, |r| {
            r.user_id = Some("u-1".to_owned());
            r.organization_id = Some("org-1".to_owned());
            r.root_container_id = Some("rc-1".to_owned());
            r.request_body_json = Some("{}".to_owned());
            r.native_subscription_restore = true;
        });
        assert!(decode_remote_org_workflow_request(&restore_req).is_err());
    }
}

#[test]
fn org_decoder_rejects_invalid_head_refs_and_empty_optional_bytes() {
    let bad_head = |f: fn(&mut tearleads_proto::engine::v1::RemotePrincipalHeadRef)| {
        let mut h = sample_head(Some("group"));
        f(&mut h);
        h
    };
    let bad_type = sample_head(Some("bogus"));
    let zero_ver = bad_head(|h| h.version = 0);
    let bad_hash = bad_head(|h| h.state_hash = "not-64-hex".to_owned());
    let mut cases: Vec<_> = [
        bad_type.clone(),
        zero_ver.clone(),
        bad_head(|h| h.key_epoch = 0),
        bad_hash.clone(),
        bad_head(|h| h.key_fingerprint = "ZZZZ".to_owned()),
    ]
    .into_iter()
    .map(|bad| {
        org_req(RemoteOrgWorkflowOperation::LoadPolicyHistory, |r| {
            r.organization_id = Some("org-1".to_owned());
            r.principal_type = Some("group".to_owned());
            r.principal_id = Some("grp-1".to_owned());
            r.expected_references = vec![bad];
        })
    })
    .collect();
    cases.extend(vec![
        org_req(RemoteOrgWorkflowOperation::CreateGroup, |r| {
            r.journal = Some(sample_journal());
            r.payload_ciphertext = Some("cipher".to_owned());
            r.external_authority_head = Some(bad_type);
            r.signer = Some(sample_signer());
        }),
        org_req(RemoteOrgWorkflowOperation::RemoveUserFromGroup, |r| {
            let mut snap = sample_snapshot();
            snap.head = Some(zero_ver);
            r.journal = Some(sample_journal());
            r.current = Some(snap);
            r.removed_user_id = Some("u-2".to_owned());
            r.signer = Some(sample_signer());
        }),
        org_req(RemoteOrgWorkflowOperation::LeaveOrganization, |r| {
            r.organization_id = Some("org-1".to_owned());
            r.members_head = Some(bad_hash);
            r.signer = Some(sample_signer());
        }),
        org_req(RemoteOrgWorkflowOperation::CreateOrganization, |r| {
            r.finalize_replacement = true;
            r.user_id = Some("u-1".to_owned());
            r.replaces_organization_id = Some("org-old".to_owned());
            r.replacement_signer_public_key = Some(Vec::new());
        }),
        org_req(RemoteOrgWorkflowOperation::AddUserToGroup, |r| {
            r.journal = Some(sample_journal());
            r.current = Some(sample_snapshot());
            r.target_member = Some(sample_projection_entry());
            r.target_encryption = Some(sample_member_target());
            r.signer_encryption_secret_key = Some(Vec::new());
            r.signer = Some(sample_signer());
        }),
    ]);
    for bad_req in cases {
        assert!(
            matches!(decode_remote_org_workflow_request(&bad_req), Err(e) if e.code == ErrorCode::InvalidArgument)
        );
    }
}
