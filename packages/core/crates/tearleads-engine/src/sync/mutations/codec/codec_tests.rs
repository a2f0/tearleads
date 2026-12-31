use serde_json::json;

use super::ack_parse::{ContainerMutationAckWire, expected_targets_json};
use super::author_wire::ReferencedPrincipalHeadRef;
use super::plan_parse::{parse_kek_keyring_wire, read_projection_leaf};
use super::plan_wire::DirectGrantsWire;
use crate::sync::SyncError;

#[test]
fn referenced_principal_head_ref_parses_valid_and_rejects_partial() {
    let valid = json!({
        "principalType": "group",
        "principalId": "grp-1",
        "version": 2,
        "keyEpoch": 3,
        "stateHash": "sh-1",
        "keyFingerprint": "fp-1"
    });
    let parsed = ReferencedPrincipalHeadRef::from_wire(&valid).unwrap();
    assert_eq!(
        parsed,
        ReferencedPrincipalHeadRef {
            principal_type: "group",
            principal_id: "grp-1",
            version: 2,
            key_epoch: 3,
            state_hash: "sh-1",
            key_fingerprint: "fp-1",
        }
    );

    let missing_fp = json!({
        "principalType": "group",
        "principalId": "grp-1",
        "version": 2,
        "keyEpoch": 3,
        "stateHash": "sh-1"
    });
    assert!(ReferencedPrincipalHeadRef::from_wire(&missing_fp).is_none());
}

#[test]
fn ack_wire_refuses_invalid_digest_and_epoch_one_keyring_mismatch() {
    let bad_digest = json!({ "bundleDigest": "not-hex" });
    let err = ContainerMutationAckWire::from_wire(&bad_digest)
        .parse_base("test ack")
        .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(msg) if msg.contains("invalid bundleDigest")));

    let epoch_one_with_keyring = json!({
        "containerKek": {
            "containerKeyEpoch": 1,
            "containerKeyEpochId": "ke-1",
            "keyEpochHash": "kh",
            "keyringHash": "should-be-null",
            "keyTargetHash": "th",
            "parentContainerKeyEpochId": null
        }
    });
    let err = ContainerMutationAckWire::from_wire(&epoch_one_with_keyring)
        .parse_kek()
        .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(msg) if msg.contains("null exactly at epoch 1")));

    let epoch_two_without_keyring = json!({
        "containerKek": {
            "containerKeyEpoch": 2,
            "containerKeyEpochId": "ke-2",
            "keyEpochHash": "kh",
            "keyringHash": null,
            "keyTargetHash": "th",
            "parentContainerKeyEpochId": null
        }
    });
    assert!(
        ContainerMutationAckWire::from_wire(&epoch_two_without_keyring)
            .parse_kek()
            .is_err()
    );
}

#[test]
fn expected_targets_json_sorts_canonically_and_rejects_duplicates() {
    let wraps = vec![
        json!({
            "recipientKind": "user",
            "recipientId": "u-b",
            "recipientKeyEpochId": "ep-1",
            "recipientKeyFingerprint": "fp-b"
        }),
        json!({
            "recipientKind": "group",
            "recipientId": "g-a",
            "recipientKeyEpochId": "ep-2",
            "recipientKeyFingerprint": "fp-a"
        }),
    ];
    let sorted = expected_targets_json(&wraps).unwrap();
    assert_eq!(sorted[0]["recipientKind"], "group");
    assert_eq!(sorted[1]["recipientKind"], "user");

    let dup = vec![wraps[0].clone(), wraps[0].clone()];
    let err = expected_targets_json(&dup).unwrap_err();
    assert!(matches!(err, SyncError::Protocol(msg) if msg.contains("duplicate wrap target")));
}

#[test]
fn projection_leaf_and_keyring_parsers_reject_overflow_and_missing_fields() {
    let empty_path = json!({ "path": [], "containerKeks": [] });
    assert!(read_projection_leaf(&empty_path).is_err());

    let overflow_epoch = json!({
        "path": [{
            "manifestHash": "mh-1",
            "state": {
                "containerId": "ctr-1",
                "organizationId": "org-1",
                "metadataDocumentId": "doc-1",
                "epoch": 1,
                "containerKeyPublicKey": "pk-1"
            }
        }],
        "containerKeks": [{
            "containerKeyEpoch": u64::from(u32::MAX) + 1,
            "containerKeyEpochId": "ke-1"
        }]
    });
    let err = read_projection_leaf(&overflow_epoch)
        .err()
        .expect("must reject u32 overflow");
    assert!(matches!(err, SyncError::Protocol(msg) if msg.contains("exceeds u32")));

    let bad_keyring = json!({
        "version": u64::from(u32::MAX) + 1,
        "sealingSuite": "aes-256-gcm",
        "containerId": "ctr-1",
        "containerKeyEpochId": "ke-1",
        "iv": "iv",
        "sealed": "ct"
    });
    let err = parse_kek_keyring_wire(&bad_keyring).unwrap_err();
    assert!(matches!(err, SyncError::Protocol(msg) if msg.contains("exceeds u32")));

    let grants = [
        json!({ "subjectType": "user", "subjectId": "u-1" }),
        json!({ "subjectType": "group", "subjectId": "g-1" }),
    ];
    assert_eq!(
        DirectGrantsWire::from_slice(&grants)
            .user_grant_ids()
            .unwrap(),
        vec!["u-1"]
    );
}
