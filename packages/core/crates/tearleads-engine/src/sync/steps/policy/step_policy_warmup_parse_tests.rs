//! Unit tests for [`super::PolicyBundleWire`] and
//! [`super::VerifiedPolicyBundleRef`].
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use zeroize::Zeroizing;

use super::{PolicyBundleWire, VerifiedPolicyBundleRef};
use crate::sync::mutations::wraps::CallerUnwrapKeys;

#[test]
fn policy_bundle_wire_parses_head_resumed_entries_and_self_key_refresh() {
    let valid_hash = "a".repeat(64);
    let bundle = json!({
        "currentState": {
            "principalType": "group",
            "principalId": "grp-1",
            "stateHash": valid_hash,
            "version": 3,
        },
        "currentPayload": { "v": 1 },
        "currentProjection": [{ "userId": "alice" }],
        "currentGrants": [],
        "currentMemberEnvelopes": {
            "envelopes": [
                { "userId": "alice", "memberKeyFingerprint": "fp-new" },
                { "userId": "bob", "memberKeyFingerprint": "fp-bob" },
            ]
        },
        "previousStates": [
            {
                "state": {
                    "stateHash": "b".repeat(64),
                    "memberEnvelopesRoot": "c".repeat(64),
                    "encapsulationPublicKey": "pk-b64",
                },
                "projection": [{ "userId": "alice" }],
            }
        ]
    });

    let wire = PolicyBundleWire::from_wire(&bundle);
    assert_eq!(wire.head(), Some((valid_hash.clone(), 3)));
    assert_eq!(wire.resumed_page_entries(true).len(), 1);
    assert_eq!(wire.resumed_page_entries(false).len(), 2);
    assert!(wire.current_projection_includes_user("alice"));
    assert!(!wire.current_projection_includes_user("carol"));

    let mut caller = CallerUnwrapKeys::default();
    assert!(wire.needs_self_key_refresh("alice", &caller));
    assert!(!wire.needs_self_key_refresh("carol", &caller));
    let _ = caller
        .user_secret_keys_by_fingerprint
        .insert("fp-new".to_owned(), Zeroizing::new(vec![7_u8; 32]));
    assert!(!wire.needs_self_key_refresh("alice", &caller));

    let verified = VerifiedPolicyBundleRef::from_verified(wire);
    let row = verified
        .to_storage_row("2026-04-07T00:00:00.000Z")
        .expect("verified bundle should build storage row");
    assert_eq!(row.principal_type, "group");
    assert_eq!(row.principal_id, "grp-1");
    assert_eq!(row.state_hash, valid_hash);
    assert!(row.is_current);

    assert_eq!(
        verified.find_historical_envelope_target(&"b".repeat(64), "alice"),
        Some(("c".repeat(64), "pk-b64".to_owned()))
    );
    assert_eq!(
        verified.find_historical_envelope_target(&"b".repeat(64), "bob"),
        None
    );
}

#[test]
fn policy_bundle_wire_rejects_non_hex_head_hash() {
    let malformed = json!({
        "currentState": {
            "stateHash": "not-sha256-hex",
            "version": 1,
        }
    });
    assert_eq!(PolicyBundleWire::from_wire(&malformed).head(), None);
}
