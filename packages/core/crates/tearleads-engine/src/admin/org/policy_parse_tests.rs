use serde_json::json;

use super::{
    OperationReceiptResponseWire, PolicyMutationResponseWire, UnverifiedContainerProjectionWire,
    compute_authored_policy_head, parse_authored_mutation,
};
use crate::admin::policy_journal::PrincipalMutationJournalScope;
use crate::admin::policy_types::PrincipalHeadRef;

const GROUP_UUID: &str = "11111111-1111-4111-8111-111111111111";
const MEMBERS_UUID: &str = "22222222-2222-4222-8222-222222222222";

fn sample_scope() -> PrincipalMutationJournalScope {
    PrincipalMutationJournalScope {
        identity_trust_domain: "https://api.example".to_owned(),
        organization_id: "org-1".to_owned(),
        user_id: "user-1".to_owned(),
        signing_fingerprint: "a".repeat(64),
        device_signer: None,
    }
}

#[test]
fn principal_head_ref_from_json_validates_required_fields() {
    let valid = json!({
        "principalType": "group",
        "principalId": GROUP_UUID,
        "version": 2,
        "keyEpoch": 1,
        "stateHash": "a".repeat(64),
        "keyFingerprint": "b".repeat(64),
    });
    let head = PrincipalHeadRef::from_json(&valid).expect("valid head");
    assert_eq!(head.version, 2);

    let mut bad = valid;
    bad["principalType"] = json!("user");
    assert!(PrincipalHeadRef::from_json(&bad).is_err());
}

#[test]
fn parse_authored_mutation_rejects_bad_uuid_and_duplicate_member_target() {
    let scope = sample_scope();
    let bad_uuid = json!({
        "kind": "group-delete",
        "groupId": "not-a-uuid",
        "request": {}
    });
    assert!(
        parse_authored_mutation(&bad_uuid, &scope)
            .expect_err("bad uuid")
            .to_string()
            .contains("UUID v4")
    );

    let state = |ptype: &str, pid: &str| {
        json!({
            "state": {
                "principalType": ptype,
                "principalId": pid,
                "signerUserId": "user-1",
                "signerDeviceId": "root",
                "signerUserKeyFingerprint": "a".repeat(64),
            }
        })
    };
    let dup_members = json!({
        "kind": "compound",
        "groupId": GROUP_UUID,
        "request": {
            "groupPolicy": state("group", GROUP_UUID),
            "memberPolicy": state("group", GROUP_UUID),
            "organizationPolicy": state("organization", "org-1"),
        }
    });
    assert!(
        parse_authored_mutation(&dup_members, &scope)
            .expect_err("duplicate member target")
            .to_string()
            .contains("duplicated")
    );

    let ok_compound = json!({
        "kind": "compound",
        "groupId": GROUP_UUID,
        "request": {
            "groupPolicy": state("group", GROUP_UUID),
            "memberPolicy": state("group", MEMBERS_UUID),
            "organizationPolicy": state("organization", "org-1"),
        }
    });
    assert!(parse_authored_mutation(&ok_compound, &scope).is_ok());
}

#[test]
fn compute_authored_policy_head_rejects_missing_state_and_wire_wrapper_borrows() {
    assert!(
        compute_authored_policy_head(&json!({}))
            .expect_err("missing state")
            .to_string()
            .contains("missing state")
    );
    let raw = json!({ "path": [] });
    assert_eq!(
        UnverifiedContainerProjectionWire::from_wire(&raw).as_value(),
        &raw
    );
    let ack_wire = json!({
        "createdAt": "2026-01-01T00:00:00.000Z",
        "head": {
            "principalType": "group",
            "principalId": GROUP_UUID,
            "version": 1,
            "keyEpoch": 1,
            "stateHash": "a".repeat(64),
            "keyFingerprint": "b".repeat(64),
        },
        "containerMutations": []
    });
    let ack = PolicyMutationResponseWire::from_wire(&ack_wire)
        .parse_ack()
        .expect("valid ack");
    assert_eq!(ack.head.principal_id, GROUP_UUID);
    assert!(
        OperationReceiptResponseWire::from_wire(&json!([]))
            .as_object("receipt")
            .is_err()
    );
}
