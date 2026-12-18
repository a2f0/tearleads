//! Exhaustive field-level and negative decoder assertions for typed
//! `RemoteOrgWorkflowRequest` (org lifecycle, query, policy, identity, and
//! rotation operations; group/grant operations live in
//! `tests_remote_org_proto_groups`).

#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    IdentityPinProvenance as ProtoPinProvenance, PolicyJournalScope, RemoteMemberEncryptionTarget,
    RemoteOrgWorkflowOperation, RemoteOrgWorkflowRequest, RemotePolicyHistorySigner,
    RemotePrincipalHeadRef, RemotePrincipalMemberEnvelope, RemotePrincipalSigner,
    RemoteProvisionedSystemContainer,
};

use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::commands_remote_org_parse::LeaveOrgPayload;
use crate::proto_remote_org::{DecodedRemoteOrgWorkflow, decode_remote_org_workflow_request};
use crate::tests_remote_container_proto::{HEX64_A, HEX64_B};

pub(crate) fn org_req(
    op: RemoteOrgWorkflowOperation,
    build: impl FnOnce(&mut RemoteOrgWorkflowRequest),
) -> RemoteOrgWorkflowRequest {
    let mut r = RemoteOrgWorkflowRequest::default();
    r.set_operation(op);
    build(&mut r);
    r
}

pub(crate) fn decode_spec(req: &RemoteOrgWorkflowRequest) -> OrgWorkflowSpec {
    let DecodedRemoteOrgWorkflow::Spec(spec) = decode_remote_org_workflow_request(req).unwrap()
    else {
        panic!("expected OrgWorkflowSpec");
    };
    *spec
}

pub(crate) fn sample_scope() -> PolicyJournalScope {
    PolicyJournalScope {
        identity_trust_domain: "https://api.example.test".to_owned(),
        organization_id: "org-1".to_owned(),
        user_id: "u-1".to_owned(),
        signing_fingerprint: HEX64_A.to_owned(),
        device_signer: None,
    }
}

pub(crate) fn sample_signer() -> RemotePrincipalSigner {
    RemotePrincipalSigner {
        user_id: "u-1".to_owned(),
        device_id: "d-1".to_owned(),
        signing_public_key: vec![1; 4],
        signing_secret_key: vec![2; 4],
    }
}

pub(crate) fn sample_head(principal_type: Option<&str>) -> RemotePrincipalHeadRef {
    RemotePrincipalHeadRef {
        principal_type: principal_type.map(str::to_owned),
        principal_id: "grp-1".to_owned(),
        version: 2,
        key_epoch: 1,
        state_hash: HEX64_A.to_owned(),
        key_fingerprint: HEX64_B.to_owned(),
    }
}

pub(crate) fn sample_member_target() -> RemoteMemberEncryptionTarget {
    RemoteMemberEncryptionTarget {
        user_id: "u-2".to_owned(),
        user_device_state_hash: HEX64_A.to_owned(),
        user_key_epoch: 1,
        public_key: vec![3; 4],
    }
}

pub(crate) fn sample_envelope() -> RemotePrincipalMemberEnvelope {
    RemotePrincipalMemberEnvelope {
        user_id: "u-2".to_owned(),
        user_device_state_hash: HEX64_A.to_owned(),
        user_key_epoch: 1,
        member_key_fingerprint: HEX64_B.to_owned(),
        kem_cipher_text: "ct".to_owned(),
        wrapped_key: "wk".to_owned(),
    }
}

#[test]
fn org_decoder_preserves_sync_usage_deletions_journal_and_membership_fields() {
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

    let OrgWorkflowSpec::SyncDataUsage {
        organization_id,
        requester_user_id,
    } = decode_spec(&org_req(RemoteOrgWorkflowOperation::SyncDataUsage, |r| {
        r.organization_id = Some("org-1".to_owned());
        r.requester_user_id = Some("u-1".to_owned());
    }))
    else {
        panic!("expected SyncDataUsage");
    };
    assert_eq!(
        (organization_id.as_str(), requester_user_id.as_str()),
        ("org-1", "u-1")
    );

    let OrgWorkflowSpec::ListPendingBlobDeletions {
        organization_id,
        query,
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::ListPendingBlobDeletions,
        |r| {
            r.organization_id = Some("org-1".to_owned());
            r.cursor = Some("c-1".to_owned());
            r.limit = Some(25);
        },
    ))
    else {
        panic!("expected ListPendingBlobDeletions");
    };
    assert_eq!(organization_id, "org-1");
    assert_eq!(query.cursor.as_deref(), Some("c-1"));
    assert_eq!(query.limit, Some(25));

    let OrgWorkflowSpec::PolicyJournalRecover {
        scope,
        signing_public_key,
        read_model_cursor,
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::PolicyJournalRecover,
        |r| {
            r.scope = Some(sample_scope());
            r.signing_public_key = Some(vec![9; 4]);
            r.read_model_cursor = Some("cur-1".to_owned());
        },
    ))
    else {
        panic!("expected PolicyJournalRecover");
    };
    assert_eq!(scope.organization_id, "org-1");
    assert_eq!(signing_public_key, vec![9; 4]);
    assert_eq!(read_model_cursor.as_deref(), Some("cur-1"));

    assert!(matches!(
        decode_spec(&org_req(
            RemoteOrgWorkflowOperation::ListUserOrganizations,
            |_| {}
        )),
        OrgWorkflowSpec::ListUserOrganizations
    ));

    let OrgWorkflowSpec::UpdateOrganizationMembership {
        organization_id,
        sync_paused,
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::UpdateOrganizationMembership,
        |r| {
            r.organization_id = Some("org-1".to_owned());
            r.sync_paused = Some(true);
        },
    ))
    else {
        panic!("expected UpdateOrganizationMembership");
    };
    assert_eq!(organization_id, "org-1");
    assert!(sync_paused);
}

#[test]
fn org_decoder_preserves_create_finalize_provision_and_leave_modes() {
    let OrgWorkflowSpec::CreateOrganization {
        user_id,
        organization_id,
        root_container_id,
        request_body,
        creation_intent,
        replaces_organization_id,
        replacement_signer_public_key,
        ..
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::CreateOrganization,
        |r| {
            r.user_id = Some("u-1".to_owned());
            r.organization_id = Some("org-new".to_owned());
            r.root_container_id = Some("rc-1".to_owned());
            r.request_body_json = Some(r#"{"name":"Acme"}"#.to_owned());
            r.creation_intent = Some("personal".to_owned());
            r.replaces_organization_id = Some("org-old".to_owned());
            r.replacement_signer_public_key = Some(vec![7; 4]);
        },
    ))
    else {
        panic!("expected CreateOrganization");
    };
    assert_eq!(
        (
            user_id.as_str(),
            organization_id.as_str(),
            root_container_id.as_str()
        ),
        ("u-1", "org-new", "rc-1")
    );
    assert_eq!(request_body["name"], "Acme");
    assert_eq!(creation_intent.as_deref(), Some("personal"));
    assert_eq!(replaces_organization_id.as_deref(), Some("org-old"));
    assert_eq!(replacement_signer_public_key.as_deref(), Some(&[7; 4][..]));

    let OrgWorkflowSpec::FinalizeOrganizationReplacement {
        replaces_organization_id,
        user_id,
        signer_public_key,
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::CreateOrganization,
        |r| {
            r.finalize_replacement = true;
            r.user_id = Some("u-1".to_owned());
            r.replaces_organization_id = Some("org-purged".to_owned());
            r.replacement_signer_public_key = Some(vec![5; 4]);
        },
    ))
    else {
        panic!("expected FinalizeOrganizationReplacement");
    };
    assert_eq!(
        (replaces_organization_id.as_str(), user_id.as_str()),
        ("org-purged", "u-1")
    );
    assert_eq!(signer_public_key.as_deref(), Some(&[5; 4][..]));

    let mut prov_req = org_req(RemoteOrgWorkflowOperation::ProvisionOrganization, |r| {
        r.user_id = Some("u-1".to_owned());
        r.organization_profile_name = Some("Work".to_owned());
        r.roster_profile_nickname = Some("Alice".to_owned());
    });
    prov_req.replaces_organization_id = Some("org-old".to_owned());
    prov_req
        .system_containers
        .push(RemoteProvisionedSystemContainer {
            slot_namespace: "contacts".to_owned(),
            name: "Contacts".to_owned(),
            icon: Some("users".to_owned()),
        });
    let OrgWorkflowSpec::ProvisionOrganization {
        user_id,
        organization_profile_name,
        roster_profile_nickname,
        system_containers,
        replaces_organization_id,
    } = decode_spec(&prov_req)
    else {
        panic!("expected ProvisionOrganization");
    };
    assert_eq!(user_id, "u-1");
    assert_eq!(organization_profile_name.as_deref(), Some("Work"));
    assert_eq!(roster_profile_nickname.as_deref(), Some("Alice"));
    assert_eq!(replaces_organization_id.as_deref(), Some("org-old"));
    assert_eq!(system_containers.len(), 1);
    assert_eq!(system_containers[0].icon.as_deref(), Some("users"));
}

#[test]
fn org_decoder_preserves_all_leave_and_profile_modes() {
    let OrgWorkflowSpec::LeaveOrganization {
        organization_id,
        payload,
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::LeaveOrganization,
        |r| {
            r.organization_id = Some("org-1".to_owned());
            r.withdraw = true;
        },
    ))
    else {
        panic!("expected LeaveOrganization withdraw");
    };
    assert_eq!(organization_id, "org-1");
    assert!(matches!(payload, LeaveOrgPayload::Withdraw));

    let OrgWorkflowSpec::LeaveOrganization { payload, .. } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::LeaveOrganization,
        |r| {
            r.organization_id = Some("org-1".to_owned());
            r.leave_request_json = Some(r#"{"kind":"leave"}"#.to_owned());
        },
    )) else {
        panic!("expected LeaveOrganization pre-signed");
    };
    assert!(matches!(payload, LeaveOrgPayload::PreSigned(ref v) if v["kind"] == "leave"));

    let OrgWorkflowSpec::LeaveOrganization { payload, .. } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::LeaveOrganization,
        |r| {
            r.organization_id = Some("org-1".to_owned());
            r.members_head = Some(sample_head(None));
            r.signer = Some(sample_signer());
        },
    )) else {
        panic!("expected LeaveOrganization sign");
    };
    assert!(matches!(
        payload,
        LeaveOrgPayload::Sign { ref members_head, ref signer }
            if members_head.principal_id == "grp-1" && signer.device_id == "d-1"
    ));

    let OrgWorkflowSpec::UpdateOrgProfile {
        organization_id,
        profile_document_id,
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::UpdateOrgProfile,
        |r| {
            r.organization_id = Some("org-1".to_owned());
            r.clear_profile_document_id = true;
        },
    ))
    else {
        panic!("expected UpdateOrgProfile clear");
    };
    assert_eq!(
        (organization_id.as_str(), profile_document_id),
        ("org-1", None)
    );

    let OrgWorkflowSpec::UpdateRosterEntry {
        organization_id,
        user_id,
        profile_document_id,
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::UpdateRosterEntry,
        |r| {
            r.organization_id = Some("org-1".to_owned());
            r.user_id = Some("u-1".to_owned());
            r.profile_document_id = Some("doc-prof".to_owned());
        },
    ))
    else {
        panic!("expected UpdateRosterEntry set");
    };
    assert_eq!(
        (organization_id.as_str(), user_id.as_str()),
        ("org-1", "u-1")
    );
    assert_eq!(profile_document_id.as_deref(), Some("doc-prof"));

    let OrgWorkflowSpec::SetRosterTwoFactorRequired {
        organization_id,
        user_id,
        required,
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::SetRosterTwoFactorRequired,
        |r| {
            r.organization_id = Some("org-1".to_owned());
            r.user_id = Some("u-1".to_owned());
            r.required = Some(true);
        },
    ))
    else {
        panic!("expected SetRosterTwoFactorRequired");
    };
    assert_eq!(
        (organization_id.as_str(), user_id.as_str(), required),
        ("org-1", "u-1", true)
    );
}

#[test]
fn org_decoder_preserves_policy_history_and_verified_user_fields() {
    let signer_pub = vec![0x42; 8];
    let signer_fp = hex_lower(&sha256_bytes(&signer_pub));
    let policy_signer = RemotePolicyHistorySigner {
        user_id: "u-1".to_owned(),
        signing_public_key: signer_pub,
        signing_key_fingerprint: Some(signer_fp.clone()),
    };

    let OrgWorkflowSpec::LoadPolicyHistory {
        organization_id,
        principal_type,
        principal_id,
        pinned_state_hash,
        grant,
        known_current_state,
        signers,
        external_authority,
        expected_references,
        stage_id,
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::LoadPolicyHistory,
        |r| {
            r.organization_id = Some("org-1".to_owned());
            r.principal_type = Some("group".to_owned());
            r.principal_id = Some("grp-1".to_owned());
            r.pinned_state_hash = Some(HEX64_A.to_owned());
            r.grant = Some("grant-tok".to_owned());
            r.known_current_state_json = Some(r#"{"version":1}"#.to_owned());
            r.policy_signers = vec![policy_signer];
            r.external_authority_json = Some(r#"{"principalId":"org-1"}"#.to_owned());
            r.expected_references = vec![sample_head(Some("group"))];
            r.stage_id = Some("stage-1".to_owned());
        },
    ))
    else {
        panic!("expected LoadPolicyHistory");
    };
    assert_eq!(
        (
            organization_id.as_str(),
            principal_type.as_str(),
            principal_id.as_str()
        ),
        ("org-1", "group", "grp-1")
    );
    assert_eq!(pinned_state_hash.as_deref(), Some(HEX64_A));
    assert_eq!(grant.as_deref(), Some("grant-tok"));
    assert_eq!(known_current_state.unwrap()["version"], 1);
    assert_eq!(signers.len(), 1);
    assert_eq!(signers[0].signing_key_fingerprint, signer_fp);
    assert_eq!(external_authority.unwrap()["principalId"], "org-1");
    assert_eq!(expected_references.len(), 1);
    assert_eq!(expected_references[0].state_hash, HEX64_A);
    assert_eq!(stage_id.as_deref(), Some("stage-1"));

    let OrgWorkflowSpec::ImportVerifiedUser {
        user_id,
        provenance,
        expected_signing_key_fingerprint,
        expected_encapsulation_key_fingerprint,
        expected_bundle_fingerprint,
        use_cached_pin,
        pin_only,
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::ImportVerifiedUser,
        |r| {
            r.user_id = Some("u-2".to_owned());
            r.provenance = ProtoPinProvenance::Link.into();
            r.expected_signing_key_fingerprint = Some(HEX64_A.to_owned());
            r.expected_encapsulation_key_fingerprint = Some(HEX64_B.to_owned());
            r.expected_bundle_fingerprint = Some(HEX64_A.to_owned());
            r.use_cached_pin = true;
            r.pin_only = true;
        },
    ))
    else {
        panic!("expected ImportVerifiedUser");
    };
    assert_eq!(
        (user_id.as_str(), provenance, use_cached_pin, pin_only),
        ("u-2", IdentityPinProvenance::Link, true, true)
    );
    assert_eq!(expected_signing_key_fingerprint.as_deref(), Some(HEX64_A));
    assert_eq!(
        expected_encapsulation_key_fingerprint.as_deref(),
        Some(HEX64_B)
    );
    assert_eq!(expected_bundle_fingerprint.as_deref(), Some(HEX64_A));
}
