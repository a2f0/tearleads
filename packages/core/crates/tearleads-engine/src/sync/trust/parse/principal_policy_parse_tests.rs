//! Unit tests for `principal_policy_parse` wire boundary parsers and refusals.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::checkpoints::{PrincipalPolicyCheckpoint, PrincipalPolicyPin};

use super::super::principal_policy_wire::{
    MemberEnvelopesResponseWire, resumed_entry_matches_expected_head,
};
use super::{ExternalAuthorityCitation, PolicyBundleWire};
use crate::admin::policy_types::PrincipalHeadRef;
use crate::sync::SyncError;
use crate::sync::trust::principal_sync::PrincipalPolicySignerKey;

#[test]
fn parse_state_citations_and_unchanged_head_refuse_malformed_wire_fields() {
    let valid_raw = json!({
        "previousStates": [
            {
                "state": {
                    "signerUserId": "u-founder",
                    "externalAuthority": {
                        "principalType": "group",
                        "principalId": "grp-admins",
                        "version": 2
                    }
                }
            }
        ],
        "currentState": {
            "signerUserId": "u-admin",
            "externalAuthority": {
                "principalType": "group",
                "principalId": "grp-admins",
                "version": 3
            }
        }
    });
    let valid = PolicyBundleWire::from_wire(&valid_raw);
    assert_eq!(
        valid.parse_state_citations("grp-1").unwrap(),
        vec![
            ExternalAuthorityCitation {
                group_id: "grp-admins",
                version: 2,
            },
            ExternalAuthorityCitation {
                group_id: "grp-admins",
                version: 3,
            },
        ]
    );
    assert!(valid.first_state_has_external_authority());
    assert_eq!(valid.first_signer_user_id(), Some("u-founder"));

    for bad_ea in [
        json!({ "principalType": "organization", "principalId": "org-1", "version": 1 }),
        json!({ "principalType": "group", "principalId": "", "version": 1 }),
        json!({ "principalType": "group", "principalId": "grp-admins" }),
    ] {
        let bad_raw = json!({
            "currentState": { "externalAuthority": bad_ea }
        });
        let bad = PolicyBundleWire::from_wire(&bad_raw);
        assert!(matches!(
            bad.parse_state_citations("grp-1"),
            Err(SyncError::Keying(_))
        ));
    }

    let missing_head_raw = json!({ "unchanged": true });
    let missing_head = PolicyBundleWire::from_wire(&missing_head_raw);
    assert!(missing_head.is_unchanged());
    assert!(matches!(
        missing_head.parse_unchanged_head(),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn member_envelopes_wire_rejects_mismatched_metadata_and_non_array_envelopes() {
    let hash = "a".repeat(64);
    let ok_raw = json!({
        "principalType": "group",
        "principalId": "grp-1",
        "epoch": 2,
        "stateHash": hash,
        "envelopes": []
    });
    let ok = MemberEnvelopesResponseWire::from_wire(&ok_raw);
    assert!(
        ok.parse_and_encode_envelopes("group", "grp-1", 2, &hash)
            .is_ok()
    );

    for bad in [
        json!({ "principalType": "organization", "principalId": "grp-1", "epoch": 2, "stateHash": hash, "envelopes": [] }),
        json!({ "principalType": "group", "principalId": "grp-2", "epoch": 2, "stateHash": hash, "envelopes": [] }),
        json!({ "principalType": "group", "principalId": "grp-1", "epoch": 3, "stateHash": hash, "envelopes": [] }),
        json!({ "principalType": "group", "principalId": "grp-1", "epoch": 2, "stateHash": "b".repeat(64), "envelopes": [] }),
        json!({ "principalType": "group", "principalId": "grp-1", "epoch": 2, "stateHash": hash, "envelopes": {} }),
    ] {
        assert!(matches!(
            MemberEnvelopesResponseWire::from_wire(&bad)
                .parse_and_encode_envelopes("group", "grp-1", 2, &hash),
            Err(SyncError::Protocol(_))
        ));
    }
}

#[test]
fn build_artifacts_rejects_signer_fingerprint_mismatch_and_head_matching_works() {
    let bundle_raw = json!({
        "previousStates": [],
        "currentState": {
            "signerUserId": "u-1",
            "signerDeviceId": "signing-key:root-fp",
            "signerUserKeyFingerprint": "root-fp"
        },
        "currentProjection": [
            { "userId": "u-1", "identityBundleFingerprint": "id-fp-1" }
        ]
    });
    let bundle = PolicyBundleWire::from_wire(&bundle_raw);
    let bad_signer = PrincipalPolicySignerKey {
        user_id: "u-1".to_owned(),
        signing_key_fingerprint: "0".repeat(64),
        signing_public_key: vec![1, 2, 3],
    };
    let cp = PrincipalPolicyCheckpoint {
        principal_type: "group".to_owned(),
        principal_id: "grp-1".to_owned(),
        organization_id: "org-1".to_owned(),
        pin: PrincipalPolicyPin::OwnerOnly,
    };
    assert!(matches!(
        bundle.build_artifacts(&[bad_signer], None, None, &cp),
        Err(SyncError::Crypto(_))
    ));

    let ids = bundle.parse_signer_identities(None);
    assert_eq!(ids.len(), 1);
    assert_eq!(ids[0].signer_user_id, "u-1");
    assert_eq!(ids[0].expected_identity_fingerprint, Some("id-fp-1"));
    assert!(ids[0].is_root_signer);
    assert_eq!(ids[0].signer_user_key_fingerprint, Some("root-fp"));

    let exp = PrincipalHeadRef {
        principal_type: "group".to_owned(),
        principal_id: "grp-1".to_owned(),
        version: 1,
        key_epoch: 2,
        key_fingerprint: "kf".to_owned(),
        state_hash: "sh".to_owned(),
    };
    assert!(resumed_entry_matches_expected_head(
        &json!({ "state": { "stateHash": "sh", "keyEpoch": 2, "keyFingerprint": "kf" } }),
        &exp
    ));
    assert!(!resumed_entry_matches_expected_head(
        &json!({ "state": { "stateHash": "other", "keyEpoch": 2, "keyFingerprint": "kf" } }),
        &exp
    ));
}
