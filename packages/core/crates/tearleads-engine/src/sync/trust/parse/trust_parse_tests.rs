#![allow(clippy::unwrap_used)]

use serde_json::json;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;
use crate::sync::trust::parse::auth_parse::{
    UserIdentityResponseWire, parse_auth_challenge_response, parse_auth_verify_response,
};
use crate::sync::trust::parse::device_chain_parse::{
    DeviceChainLinksWire, DeviceChainPageWire, DeviceKeysResponseWire, parse_device_chain_page,
};
use crate::sync::trust::parse::trust_projection_parse::{
    FolderStateRef, extract_member_identities, named_devices, named_states_on_path,
};

#[test]
fn auth_parse_validates_challenge_and_verify_responses() {
    let challenge = "a".repeat(64);
    assert_eq!(
        parse_auth_challenge_response(&json!({ "challenge": challenge })).unwrap(),
        challenge
    );
    assert!(parse_auth_challenge_response(&json!({ "challenge": "not-hex" })).is_err());

    let verify = json!({
        "authenticated": true,
        "token": "tok-1",
        "userId": "user-1",
        "wsTicket": "ws-1",
        "organizationId": "org-1",
        "rootContainerId": "ctr-root",
        "isRoot": true,
        "twoFactorDeviceToken": "tf-1",
        "userDeviceHead": { "version": 4, "stateHash": "h4" },
    });
    let parsed = parse_auth_verify_response(&verify).unwrap();
    assert_eq!(parsed.token, "tok-1");
    assert_eq!(parsed.user_id, "user-1");
    assert_eq!(parsed.ws_ticket, Some("ws-1"));
    assert_eq!(parsed.organization_id, Some("org-1"));
    assert_eq!(parsed.root_container_id, Some("ctr-root"));
    assert!(parsed.is_root);
    assert_eq!(parsed.two_factor_device_token, Some("tf-1"));
    assert_eq!(parsed.user_device_head_version, Some(4));
    assert_eq!(parsed.user_device_head_state_hash, Some("h4"));

    assert!(parse_auth_verify_response(&json!({ "authenticated": false })).is_err());
    assert!(
        parse_auth_verify_response(&json!({ "authenticated": true, "token": "", "userId": "u" }))
            .is_err()
    );
}

#[test]
fn user_identity_wire_enforces_required_root_pop_shape() {
    let missing_pop = json!({
        "userId": "u-1",
        "signingPublicKey": "sig",
        "signingKeyFingerprint": "sfp",
        "encapsulationPublicKey": "enc",
        "encapsulationKeyFingerprint": "efp",
    });
    let wire = UserIdentityResponseWire::from_wire(&missing_pop);
    assert_eq!(wire.user_id().unwrap(), "u-1");
    let keys = wire.parse_keys().unwrap();
    assert_eq!(keys.signing_pk_b64, "sig");
    assert_eq!(keys.enc_fp, "efp");

    let err = wire.root_identity_pop_artifact().unwrap_err();
    assert!(matches!(
        err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency)
    ));

    let bad_pop = json!({ "rootIdentityPop": "not-an-object" });
    let err = UserIdentityResponseWire::from_wire(&bad_pop)
        .root_identity_pop_artifact()
        .unwrap_err();
    assert!(matches!(
        err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::InvalidShape)
    ));
}

#[test]
fn device_chain_parse_enforces_monotonic_versions_and_key_fields() {
    let page = json!({
        "head": { "version": 2, "stateHash": "sh-2" },
        "links": [
            { "state": { "version": 1 } },
            { "state": { "version": 2 } },
        ],
    });
    let mut links = Vec::new();
    let (next, head_ver, head_hash, done) =
        parse_device_chain_page(DeviceChainPageWire::from_wire(&page), 0, &mut links).unwrap();
    assert_eq!(next, 2);
    assert_eq!(head_ver, Some(2));
    assert_eq!(head_hash.as_deref(), Some("sh-2"));
    assert!(done);
    let links_wire = DeviceChainLinksWire::from_wire(&links);
    let mut artifact_count = 0usize;
    links_wire.for_each_artifact(|res| {
        assert!(res.is_ok());
        artifact_count += 1;
        true
    });
    assert_eq!(artifact_count, 2);

    let non_monotonic = json!({
        "links": [
            { "state": { "version": 2 } },
            { "state": { "version": 2 } },
        ],
    });
    let mut bad_links = Vec::new();
    assert!(
        parse_device_chain_page(
            DeviceChainPageWire::from_wire(&non_monotonic),
            0,
            &mut bad_links
        )
        .is_err()
    );

    let keys_ok = json!({
        "head": { "stateHash": "sh-2" },
        "keyEnvelopes": [],
    });
    let keys_wire = DeviceKeysResponseWire::from_wire(&keys_ok);
    assert_eq!(keys_wire.head_state_hash().unwrap(), "sh-2");
    assert!(keys_wire.key_envelopes_artifact().is_ok());
    assert!(keys_wire.sealed_user_keyring_artifact().is_ok());

    assert!(
        DeviceKeysResponseWire::from_wire(&json!({}))
            .head_state_hash()
            .is_err()
    );
    assert!(
        DeviceKeysResponseWire::from_wire(&json!({ "head": { "stateHash": "sh" } }))
            .key_envelopes_artifact()
            .is_err()
    );
}

#[test]
fn trust_projection_parse_extracts_named_devices_members_and_grants() {
    let proj = json!({
        "path": [
            {
                "state": {
                    "containerId": "ctr-root",
                    "referencedUserDeviceHeads": [
                        { "userId": "bob", "userKeyEpoch": 1, "userDeviceStateHash": "h-root" }
                    ],
                }
            },
            {
                "state": {
                    "containerId": "ctr-leaf",
                    "referencedUserDeviceHeads": [
                        { "userId": "bob", "userKeyEpoch": 2, "userDeviceStateHash": "h-leaf" }
                    ],
                    "directGrants": [
                        { "subjectType": "user", "subjectId": "bob", "accessLevel": "write" }
                    ],
                }
            }
        ]
    });
    assert_eq!(named_devices(&proj, "bob"), Some("h-leaf"));
    assert_eq!(named_devices(&proj, "carol"), None);
    let verified = VerifiedContainerProjectionRef::from_verified(&proj);
    assert_eq!(
        named_states_on_path(verified, "bob"),
        vec!["h-root".to_owned(), "h-leaf".to_owned()]
    );

    let leaf_state = FolderStateRef::from_state(&proj["path"][1]["state"]);
    assert_eq!(leaf_state.container_id(), Some("ctr-leaf"));
    let mut keys = Vec::new();
    leaf_state.for_each_named_key(|uid, ep| {
        keys.push((uid, ep));
        true
    });
    assert_eq!(keys, vec![("bob", 2)]);
    assert!(leaf_state.lowers_access("bob", "read"));
    assert!(!leaf_state.lowers_access("bob", "write"));
    assert!(!leaf_state.lowers_access("bob", "admin"));

    let members = json!([
        { "userId": "alice", "identityBundleFingerprint": "fp-a" },
        { "userId": "broken" },
    ]);
    let extracted = extract_member_identities(Some(&members));
    assert_eq!(extracted.len(), 1);
    assert_eq!(extracted.get("alice").map(String::as_str), Some("fp-a"));
}
