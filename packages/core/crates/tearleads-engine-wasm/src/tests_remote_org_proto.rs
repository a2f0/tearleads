//! Field-level and negative decoder assertions for typed
//! `RemoteOrgWorkflowRequest` (all 22 operations).

#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    IdentityPinProvenance as ProtoPinProvenance, PolicyJournalScope,
    RemoteCurrentPrincipalSnapshot, RemoteDeviceActorKind, RemoteGroupCommitRemat,
    RemoteJournalSubmission, RemoteMemberEncryptionTarget, RemoteOrgWorkflowOperation,
    RemoteOrgWorkflowRequest, RemotePolicyHistorySigner, RemotePrincipalGrantEntry,
    RemotePrincipalHeadRef, RemotePrincipalMemberEnvelope, RemotePrincipalProjectionEntry,
    RemotePrincipalSigner, RemoteProvisionedSystemContainer, RemoteRetirementPin,
};
use tearleads_proto::v1::ErrorCode;

use crate::commands_remote_auth_parse::OwnedDeviceActor;
use crate::commands_remote_org_groups_parse::{
    AddGroupMemberPayload, GroupCreatePayload, RemoveGroupMemberPayload,
};
use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::commands_remote_org_parse::LeaveOrgPayload;
use crate::proto_remote_org::{DecodedRemoteOrgWorkflow, decode_remote_org_workflow_request};
use crate::tests_remote_auth_parse::{actor_with, sample_root_keys};
use crate::tests_remote_container_proto::{HEX64_A, HEX64_B, sample_author};

fn org_req(
    op: RemoteOrgWorkflowOperation,
    build: impl FnOnce(&mut RemoteOrgWorkflowRequest),
) -> RemoteOrgWorkflowRequest {
    let mut r = RemoteOrgWorkflowRequest::default();
    r.operation = op.into();
    build(&mut r);
    r
}

fn sample_scope() -> PolicyJournalScope {
    PolicyJournalScope {
        identity_trust_domain: "https://api.example.test".to_owned(),
        organization_id: "org-1".to_owned(),
        user_id: "u-1".to_owned(),
        signing_fingerprint: HEX64_A.to_owned(),
        device_signer: None,
    }
}

fn sample_journal() -> RemoteJournalSubmission {
    RemoteJournalSubmission {
        scope: Some(sample_scope()),
        signing_public_key: vec![1; 4],
        signing_secret_key: vec![2; 4],
        read_model_cursor: Some("cur-1".to_owned()),
        group_id: "grp-1".to_owned(),
    }
}

fn sample_signer() -> RemotePrincipalSigner {
    RemotePrincipalSigner {
        user_id: "u-1".to_owned(),
        device_id: "d-1".to_owned(),
        signing_public_key: vec![1; 4],
        signing_secret_key: vec![2; 4],
    }
}

fn sample_head(principal_type: Option<&str>) -> RemotePrincipalHeadRef {
    RemotePrincipalHeadRef {
        principal_type: principal_type.map(str::to_owned),
        principal_id: "grp-1".to_owned(),
        version: 2,
        key_epoch: 1,
        state_hash: HEX64_A.to_owned(),
        key_fingerprint: HEX64_B.to_owned(),
    }
}

fn sample_member_target() -> RemoteMemberEncryptionTarget {
    RemoteMemberEncryptionTarget {
        user_id: "u-2".to_owned(),
        user_device_state_hash: HEX64_A.to_owned(),
        user_key_epoch: 1,
        public_key: vec![3; 4],
    }
}

fn sample_projection_entry() -> RemotePrincipalProjectionEntry {
    RemotePrincipalProjectionEntry {
        user_id: "u-2".to_owned(),
        role: "member".to_owned(),
        identity_bundle_fingerprint: HEX64_B.to_owned(),
    }
}

fn sample_envelope() -> RemotePrincipalMemberEnvelope {
    RemotePrincipalMemberEnvelope {
        user_id: "u-2".to_owned(),
        user_device_state_hash: HEX64_A.to_owned(),
        user_key_epoch: 1,
        member_key_fingerprint: HEX64_B.to_owned(),
        kem_cipher_text: "ct".to_owned(),
        wrapped_key: "wk".to_owned(),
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

fn sample_remat() -> RemoteGroupCommitRemat {
    let mut rem = RemoteGroupCommitRemat::default();
    rem.author = Some(sample_author());
    rem.group_key_rotated = true;
    rem.retirement_pin = Some(RemoteRetirementPin {
        organization_id: "org-1".to_owned(),
        principal_id: "grp-1".to_owned(),
        policy_state_hash: HEX64_A.to_owned(),
    });
    rem
}

fn build_org_cases_part_1() -> Vec<(&'static str, RemoteOrgWorkflowRequest)> {
    vec![
        (
            "syncDataUsage",
            org_req(RemoteOrgWorkflowOperation::SyncDataUsage, |r| {
                r.organization_id = Some("org-1".to_owned());
                r.requester_user_id = Some("u-1".to_owned());
            }),
        ),
        (
            "listPendingBlobDeletions",
            org_req(RemoteOrgWorkflowOperation::ListPendingBlobDeletions, |r| {
                r.organization_id = Some("org-1".to_owned());
                r.cursor = Some("c-1".to_owned());
                r.limit = Some(25);
            }),
        ),
        (
            "policyJournalRecover",
            org_req(RemoteOrgWorkflowOperation::PolicyJournalRecover, |r| {
                r.scope = Some(sample_scope());
                r.signing_public_key = Some(vec![1; 4]);
                r.read_model_cursor = Some("cur-1".to_owned());
            }),
        ),
        (
            "createOrganization",
            org_req(RemoteOrgWorkflowOperation::CreateOrganization, |r| {
                r.user_id = Some("u-1".to_owned());
                r.organization_id = Some("org-new".to_owned());
                r.root_container_id = Some("rc-1".to_owned());
                r.request_body_json = Some(r#"{"name":"Acme"}"#.to_owned());
                r.creation_intent = Some("personal".to_owned());
            }),
        ),
        (
            "provisionOrganization",
            org_req(RemoteOrgWorkflowOperation::ProvisionOrganization, |r| {
                r.user_id = Some("u-1".to_owned());
                r.organization_profile_name = Some("Work".to_owned());
                r.system_containers = vec![RemoteProvisionedSystemContainer {
                    slot_namespace: "contacts".to_owned(),
                    name: "Contacts".to_owned(),
                    icon: None,
                }];
            }),
        ),
        (
            "leaveOrganization",
            org_req(RemoteOrgWorkflowOperation::LeaveOrganization, |r| {
                r.organization_id = Some("org-1".to_owned());
                r.members_head = Some(sample_head(None));
                r.signer = Some(sample_signer());
            }),
        ),
        (
            "updateOrganizationMembership",
            org_req(
                RemoteOrgWorkflowOperation::UpdateOrganizationMembership,
                |r| {
                    r.organization_id = Some("org-1".to_owned());
                    r.sync_paused = Some(true);
                },
            ),
        ),
        (
            "createGroup",
            org_req(RemoteOrgWorkflowOperation::CreateGroup, |r| {
                r.journal = Some(sample_journal());
                r.payload_ciphertext = Some("cipher".to_owned());
                r.initial_projection = vec![sample_projection_entry()];
                r.member_targets = vec![sample_member_target()];
                r.external_authority_head = Some(sample_head(Some("group")));
                r.signer = Some(sample_signer());
            }),
        ),
        (
            "deleteGroup",
            org_req(RemoteOrgWorkflowOperation::DeleteGroup, |r| {
                r.journal = Some(sample_journal());
                r.request_json = Some("{}".to_owned());
            }),
        ),
        (
            "addUserToGroup",
            org_req(RemoteOrgWorkflowOperation::AddUserToGroup, |r| {
                r.journal = Some(sample_journal());
                r.current = Some(sample_snapshot());
                r.target_member = Some(sample_projection_entry());
                r.target_encryption = Some(sample_member_target());
                r.member_targets = vec![sample_member_target()];
                r.signer_encryption_secret_key = Some(vec![8; 4]);
                r.has_container_mutations = true;
                r.signer = Some(sample_signer());
                r.rematerialize = Some(sample_remat());
            }),
        ),
    ]
}

fn build_org_cases_part_2(
    policy_signer: &RemotePolicyHistorySigner,
) -> Vec<(&'static str, RemoteOrgWorkflowRequest)> {
    vec![
        (
            "removeUserFromGroup",
            org_req(RemoteOrgWorkflowOperation::RemoveUserFromGroup, |r| {
                r.journal = Some(sample_journal());
                r.current = Some(sample_snapshot());
                r.removed_user_id = Some("u-2".to_owned());
                r.member_targets = vec![sample_member_target()];
                r.signer = Some(sample_signer());
            }),
        ),
        (
            "revokeGrant",
            org_req(RemoteOrgWorkflowOperation::RevokeGrant, |r| {
                r.container_id = Some("c-1".to_owned());
                r.request_json = Some("{}".to_owned());
            }),
        ),
        (
            "updateOrgProfile",
            org_req(RemoteOrgWorkflowOperation::UpdateOrgProfile, |r| {
                r.organization_id = Some("org-1".to_owned());
                r.clear_profile_document_id = true;
            }),
        ),
        (
            "updateRosterEntry",
            org_req(RemoteOrgWorkflowOperation::UpdateRosterEntry, |r| {
                r.organization_id = Some("org-1".to_owned());
                r.user_id = Some("u-1".to_owned());
                r.profile_document_id = Some("doc-prof".to_owned());
            }),
        ),
        (
            "setRosterTwoFactorRequired",
            org_req(
                RemoteOrgWorkflowOperation::SetRosterTwoFactorRequired,
                |r| {
                    r.organization_id = Some("org-1".to_owned());
                    r.user_id = Some("u-1".to_owned());
                    r.required = Some(true);
                },
            ),
        ),
        (
            "loadPolicyHistory",
            org_req(RemoteOrgWorkflowOperation::LoadPolicyHistory, |r| {
                r.organization_id = Some("org-1".to_owned());
                r.principal_type = Some("group".to_owned());
                r.principal_id = Some("grp-1".to_owned());
                r.policy_signers = vec![policy_signer.clone()];
                r.expected_references = vec![sample_head(Some("group"))];
            }),
        ),
        (
            "importVerifiedUser",
            org_req(RemoteOrgWorkflowOperation::ImportVerifiedUser, |r| {
                r.user_id = Some("u-2".to_owned());
                r.provenance = ProtoPinProvenance::Link.into();
                r.use_cached_pin = true;
                r.pin_only = true;
            }),
        ),
        (
            "rewrapPrincipalMemberEnvelopes",
            org_req(
                RemoteOrgWorkflowOperation::RewrapPrincipalMemberEnvelopes,
                |r| {
                    r.current_member_envelopes = vec![sample_envelope()];
                    r.expected_encapsulation_public_key = Some("AAAA".to_owned());
                    r.member_targets = vec![sample_member_target()];
                },
            ),
        ),
        (
            "verifyRosterRecipient",
            org_req(RemoteOrgWorkflowOperation::VerifyRosterRecipient, |r| {
                r.organization_id = Some("org-1".to_owned());
                r.user_id = Some("u-2".to_owned());
                r.policy_signers = vec![policy_signer.clone()];
            }),
        ),
        (
            "flushPersonalOrgRotation",
            org_req(RemoteOrgWorkflowOperation::FlushPersonalOrgRotation, |r| {
                r.organization_id = Some("org-1".to_owned());
                r.user_id = Some("u-1".to_owned());
                r.root_signing_public_key = Some(vec![1; 4]);
                r.root_recovery_public_key = Some(vec![3; 4]);
                r.actor = Some(actor_with(RemoteDeviceActorKind::Root, |a| {
                    a.root_keys = Some(sample_root_keys());
                }));
                r.current_key_epoch = Some(2);
                r.include_all_members = true;
            }),
        ),
    ]
}

#[test]
fn org_workflow_decoder_covers_all_22_operations_and_security_fields() {
    let signer_pub = vec![0x42; 8];
    let signer_fp = hex_lower(&sha256_bytes(&signer_pub));
    let policy_signer = RemotePolicyHistorySigner {
        user_id: "u-1".to_owned(),
        signing_public_key: signer_pub,
        signing_key_fingerprint: Some(signer_fp),
    };

    assert!(matches!(
        decode_remote_org_workflow_request(&org_req(
            RemoteOrgWorkflowOperation::SyncReadModel,
            |r| {
                r.organization_id = Some("org-1".to_owned());
                r.requester_user_id = Some("u-1".to_owned());
            }
        ))
        .unwrap(),
        DecodedRemoteOrgWorkflow::SyncReadModel {
            ref organization_id,
            ref requester_user_id,
        } if organization_id == "org-1" && requester_user_id == "u-1"
    ));

    let mut cases = build_org_cases_part_1();
    cases.extend(build_org_cases_part_2(&policy_signer));
    cases.push((
        "listUserOrganizations",
        org_req(RemoteOrgWorkflowOperation::ListUserOrganizations, |_| {}),
    ));
    assert_eq!(cases.len(), 21);
    for (expected_name, req) in cases {
        let DecodedRemoteOrgWorkflow::Spec(spec) =
            decode_remote_org_workflow_request(&req).unwrap()
        else {
            panic!("expected spec for {expected_name}");
        };
        assert_eq!(spec.operation_name(), expected_name);
        match *spec {
            OrgWorkflowSpec::LeaveOrganization { payload, .. } => {
                assert!(matches!(payload, LeaveOrgPayload::Sign { .. }));
            }
            OrgWorkflowSpec::CreateGroup { payload, .. } => {
                assert!(matches!(*payload, GroupCreatePayload::Author(_)));
            }
            OrgWorkflowSpec::AddUserToGroup {
                payload,
                rematerialize,
                ..
            } => {
                assert!(matches!(
                    *payload,
                    AddGroupMemberPayload::Author(ref a)
                        if a.signer_encryption_secret_key.is_some()
                            && a.container_mutations.as_ref().is_some_and(Vec::is_empty)
                ));
                assert!(rematerialize.is_some_and(|rem| rem.group_key_rotated));
            }
            OrgWorkflowSpec::RemoveUserFromGroup { payload, .. } => {
                assert!(matches!(*payload, RemoveGroupMemberPayload::Author(_)));
            }
            OrgWorkflowSpec::UpdateOrgProfile {
                profile_document_id,
                ..
            } => assert!(profile_document_id.is_none()),
            OrgWorkflowSpec::UpdateRosterEntry {
                profile_document_id,
                ..
            } => assert_eq!(profile_document_id.as_deref(), Some("doc-prof")),
            OrgWorkflowSpec::ImportVerifiedUser {
                provenance,
                use_cached_pin,
                pin_only,
                ..
            } => {
                assert_eq!(provenance, IdentityPinProvenance::Link);
                assert!(use_cached_pin && pin_only);
            }
            OrgWorkflowSpec::FlushPersonalOrgRotation(ref s) => {
                assert!(matches!(s.actor, OwnedDeviceActor::Root(_)));
                assert_eq!(s.explicit_current_key_epoch, Some(2));
                assert!(s.include_all_members);
            }
            _ => {}
        }
    }
}

#[test]
fn org_workflow_decoder_rejects_missing_booleans_conflicts_and_bad_enums() {
    let bad_org_cases = vec![
        RemoteOrgWorkflowRequest::default(),
        org_req(
            RemoteOrgWorkflowOperation::UpdateOrganizationMembership,
            |r| {
                r.organization_id = Some("org-1".to_owned());
            },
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
