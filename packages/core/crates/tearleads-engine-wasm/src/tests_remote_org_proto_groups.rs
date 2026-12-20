//! Exhaustive field-level and negative decoder assertions for group commits and
//! the roster and rotation `RemoteOrgWorkflowRequest` operations.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::admin::group_commit::GroupCommitChange;
use tearleads_engine::admin::policy_mutations::PrincipalGrantEntry;
use tearleads_engine::auth::enrolled_signer::EnrolledSigner;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    RemoteDeviceActor, RemoteDeviceActorKind, RemoteGroupCommit, RemoteOrgWorkflowOperation,
    RemoteOrgWorkflowRequest, RemotePolicyHistorySigner, SyncCallerUnwrapKeys,
    SyncTrustedSignerPublicKey, SyncUserEncryptionTarget,
};
use tearleads_proto::v1::ErrorCode;
use zeroize::Zeroizing;

use crate::commands_remote_auth_parse::OwnedDeviceActor;
use crate::commands_remote_org_groups_parse::{GroupCommitSpec, RequestedGroupChange};
use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::proto_remote_org::decode_remote_org_workflow_request;
use crate::remote_tape::RemoteTapeSpec;
use crate::tests_remote_auth_parse::{actor_with, sample_root_keys};
use crate::tests_remote_container_proto::{HEX64_A, HEX64_B, sample_author};
use crate::tests_remote_org_proto::{
    decode_spec, org_req, sample_head, sample_scope, sample_signer,
};

/// Every field set, whichever operation reads it.
fn sample_commit() -> RemoteGroupCommit {
    let mut caller_keys = SyncCallerUnwrapKeys::default();
    caller_keys
        .user_secret_keys_by_fingerprint
        .insert(HEX64_B.to_owned(), vec![7; 4]);
    RemoteGroupCommit {
        scope: Some(sample_scope()),
        group_id: "grp-1".to_owned(),
        read_model_cursor: Some("cur-1".to_owned()),
        organization_state_hash: HEX64_A.to_owned(),
        author: Some(sample_author()),
        caller_keys: Some(caller_keys),
        user_targets: vec![SyncUserEncryptionTarget {
            user_id: "u-2".to_owned(),
            user_device_state_hash: HEX64_A.to_owned(),
            user_key_epoch: 3,
            public_key: vec![3; 4],
            key_fingerprint: HEX64_B.to_owned(),
        }],
        signer_public_keys: vec![SyncTrustedSignerPublicKey {
            user_id: "u-3".to_owned(),
            device_id: "d-3".to_owned(),
            key_fingerprint: HEX64_A.to_owned(),
            public_key: vec![4; 4],
        }],
        user_id: Some("u-2".to_owned()),
        identity_bundle_fingerprint: Some(HEX64_B.to_owned()),
        container_id: Some("c-1".to_owned()),
        access_level: Some("write".to_owned()),
        name: Some("Family".to_owned()),
        metadata_projection_json: Some(r#"{"containerKeks":[]}"#.to_owned()),
    }
}

fn group_commit_req(
    operation: RemoteOrgWorkflowOperation,
    build: impl FnOnce(&mut RemoteGroupCommit),
) -> RemoteOrgWorkflowRequest {
    let mut commit = sample_commit();
    build(&mut commit);
    org_req(operation, |r| r.group_commit = Some(commit))
}

fn decode_commit(operation: RemoteOrgWorkflowOperation) -> GroupCommitSpec {
    let spec = decode_spec(&group_commit_req(operation, |_| {}));
    let wire_name = spec.operation_name();
    let OrgWorkflowSpec::GroupCommit(commit) = spec else {
        panic!("expected a group commit for {wire_name}");
    };
    *commit
}

#[test]
fn group_commit_decoder_preserves_every_field() {
    let commit = decode_commit(RemoteOrgWorkflowOperation::DeleteGroup);
    assert_eq!(
        commit.change,
        RequestedGroupChange::Edit(GroupCommitChange::Delete)
    );
    assert_eq!(commit.scope.organization_id, "org-1");
    assert_eq!(commit.scope.user_id, "u-1");
    assert_eq!(commit.group_id, "grp-1");
    assert_eq!(commit.read_model_cursor.as_deref(), Some("cur-1"));
    assert_eq!(commit.organization_state_hash, HEX64_A);
    assert_eq!(commit.author.identity().1, "u-1");
    let keys = &commit.caller_keys.user_secret_keys_by_fingerprint;
    assert_eq!(keys.get(HEX64_B).map(|k| k.to_vec()), Some(vec![7; 4]));
    let target = commit.user_targets.get("u-2").unwrap();
    assert_eq!(
        (target.user_key_epoch, &target.public_key),
        (3, &vec![3; 4])
    );
    assert_eq!(commit.signer_public_keys.len(), 1);

    let user_id = || "u-2".to_owned();
    let container_id = || "c-1".to_owned();
    for (operation, change) in [
        (
            RemoteOrgWorkflowOperation::AddUserToGroup,
            GroupCommitChange::AddUser {
                user_id: user_id(),
                identity_bundle_fingerprint: HEX64_B.to_owned(),
            },
        ),
        (
            RemoteOrgWorkflowOperation::RemoveUserFromGroup,
            GroupCommitChange::RemoveUser { user_id: user_id() },
        ),
        (
            RemoteOrgWorkflowOperation::SetGrant,
            GroupCommitChange::SetGrant(PrincipalGrantEntry {
                container_id: container_id(),
                access_level: "write".to_owned(),
            }),
        ),
        (
            RemoteOrgWorkflowOperation::RevokeGrant,
            GroupCommitChange::RevokeGrant {
                container_id: container_id(),
            },
        ),
    ] {
        assert_eq!(
            decode_commit(operation).change,
            RequestedGroupChange::Edit(change)
        );
    }
    assert_eq!(
        decode_commit(RemoteOrgWorkflowOperation::CreateGroup).change,
        RequestedGroupChange::Create {
            name: Zeroizing::new("Family".to_owned()),
            metadata_projection: json!({ "containerKeks": [] }),
        }
    );
}

#[test]
fn group_commit_and_leave_decoders_accept_the_enrolled_device_by_name() {
    let req = group_commit_req(RemoteOrgWorkflowOperation::DeleteGroup, |c| {
        let author = c.author.as_mut().unwrap();
        author.use_enrolled_device_signer = true;
        author.signer_device_id = Some("d-1".to_owned());
        author.signer_public_key = None;
        author.signer_secret_key = None;
    });
    let mut spec = RemoteTapeSpec::OrgWorkflow(Box::new(decode_spec(&req)));
    let awaited = spec.awaited_signer().unwrap();
    assert_eq!(
        (awaited.user_id.as_str(), awaited.device_id.as_deref()),
        ("u-1", Some("d-1"))
    );
    let signer = EnrolledSigner {
        device_id: "d-1".to_owned(),
        signer_name: "device:d-1:head".to_owned(),
        signing_public_key: vec![1; 4],
        signing_secret_key: Zeroizing::new(vec![2; 4]),
        user_secret_keys_by_fingerprint: [(HEX64_A.to_owned(), Zeroizing::new(vec![9; 4]))].into(),
    };
    let fingerprint = signer.fingerprint();
    spec.load_signer(signer);
    assert!(spec.awaited_signer().is_none());
    let RemoteTapeSpec::OrgWorkflow(loaded) = spec else {
        panic!("expected an organization workflow");
    };
    let OrgWorkflowSpec::GroupCommit(commit) = *loaded else {
        panic!("expected a group commit");
    };
    let author = commit.author.loaded().unwrap();
    assert_eq!(author.signer_device_id, "device:d-1:head");
    assert_eq!(author.signer_secret_key.to_vec(), vec![2; 4]);
    // A commit that is saved now can be opened only with the key that signs it.
    assert_eq!(commit.scope.signing_fingerprint, fingerprint);
    assert_eq!(
        commit.scope.device_signer.as_ref().unwrap().fingerprint,
        fingerprint
    );
    let keys = &commit.caller_keys.user_secret_keys_by_fingerprint;
    assert!(keys.contains_key(HEX64_A) && keys.contains_key(HEX64_B));

    let leave = |edit: fn(&mut RemoteOrgWorkflowRequest)| {
        org_req(RemoteOrgWorkflowOperation::LeaveOrganization, |r| {
            r.organization_id = Some("org-1".to_owned());
            r.members_head = Some(sample_head(None));
            r.user_id = Some("u-1".to_owned());
            r.actor = Some(actor_with(RemoteDeviceActorKind::EnrolledDevice, |_| {}));
            edit(r);
        })
    };
    let spec = RemoteTapeSpec::OrgWorkflow(Box::new(decode_spec(&leave(|_| {}))));
    assert_eq!(spec.awaited_signer().unwrap().user_id, "u-1");
    for bad in [
        leave(|r| r.user_id = None),
        leave(|r| r.members_head = None),
        leave(|r| r.signer = Some(sample_signer())),
        leave(|r| r.withdraw = true),
        leave(|r| r.actor = Some(RemoteDeviceActor::default())),
    ] {
        let refused = decode_remote_org_workflow_request(&bad);
        assert!(matches!(refused, Err(err) if err.code == ErrorCode::InvalidArgument));
    }
}

#[test]
fn group_commit_decoder_refuses_incomplete_and_mismatched_commits() {
    type Edit = fn(&mut RemoteGroupCommit);
    let edits: [(RemoteOrgWorkflowOperation, Edit); 17] = [
        (RemoteOrgWorkflowOperation::DeleteGroup, |c| c.scope = None),
        (RemoteOrgWorkflowOperation::DeleteGroup, |c| c.author = None),
        (RemoteOrgWorkflowOperation::DeleteGroup, |c| {
            c.group_id = String::new();
        }),
        (RemoteOrgWorkflowOperation::DeleteGroup, |c| {
            c.organization_state_hash = String::new();
        }),
        // Another organization's or another user's author for this scope.
        (RemoteOrgWorkflowOperation::DeleteGroup, |c| {
            c.author.as_mut().unwrap().organization_id = "org-2".to_owned();
        }),
        (RemoteOrgWorkflowOperation::DeleteGroup, |c| {
            c.author.as_mut().unwrap().signer_user_id = "u-9".to_owned();
        }),
        (RemoteOrgWorkflowOperation::CreateGroup, |c| {
            c.name = None;
        }),
        (RemoteOrgWorkflowOperation::CreateGroup, |c| {
            c.metadata_projection_json = None;
        }),
        (RemoteOrgWorkflowOperation::CreateGroup, |c| {
            c.metadata_projection_json = Some("[]".to_owned());
        }),
        (RemoteOrgWorkflowOperation::AddUserToGroup, |c| {
            c.user_id = None;
        }),
        (RemoteOrgWorkflowOperation::AddUserToGroup, |c| {
            c.identity_bundle_fingerprint = None;
        }),
        (RemoteOrgWorkflowOperation::RemoveUserFromGroup, |c| {
            c.user_id = Some(String::new());
        }),
        (RemoteOrgWorkflowOperation::SetGrant, |c| {
            c.container_id = None;
        }),
        (RemoteOrgWorkflowOperation::SetGrant, |c| {
            c.access_level = None;
        }),
        (RemoteOrgWorkflowOperation::RevokeGrant, |c| {
            c.container_id = None;
        }),
        (RemoteOrgWorkflowOperation::DeleteGroup, |c| {
            c.user_targets[0].public_key = Vec::new();
        }),
        (RemoteOrgWorkflowOperation::DeleteGroup, |c| {
            c.read_model_cursor = Some(String::new());
        }),
    ];
    let mut cases: Vec<_> = edits
        .into_iter()
        .map(|(operation, edit)| group_commit_req(operation, edit))
        .collect();
    cases.push(org_req(RemoteOrgWorkflowOperation::CreateGroup, |_| {}));
    for (index, case) in cases.iter().enumerate() {
        assert!(
            matches!(decode_remote_org_workflow_request(case), Err(e) if e.code == ErrorCode::InvalidArgument),
            "case {index}"
        );
    }
}

#[test]
fn org_decoder_preserves_roster_verify_and_rotation_fields() {
    let signer_pub = vec![0x42; 8];
    let signer_fp = hex_lower(&sha256_bytes(&signer_pub));
    let policy_signer = RemotePolicyHistorySigner {
        user_id: "u-1".to_owned(),
        signing_public_key: signer_pub,
        signing_key_fingerprint: Some(signer_fp),
    };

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
    let bad_hash = bad_head(|h| h.state_hash = "not-64-hex".to_owned());
    let mut cases: Vec<_> = [
        sample_head(Some("bogus")),
        bad_head(|h| h.version = 0),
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
    ]);
    for bad_req in cases {
        assert!(
            matches!(decode_remote_org_workflow_request(&bad_req), Err(e) if e.code == ErrorCode::InvalidArgument)
        );
    }
}
