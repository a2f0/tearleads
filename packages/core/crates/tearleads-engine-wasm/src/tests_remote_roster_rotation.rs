#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::admin::personal_org_rotation::PersonalOrgRotationEffects;
use tearleads_engine::admin::shared_org_rotation::{KeyLookState, SharedOrgRotationOutcome};
use tearleads_engine::admin::shared_org_rotation_refusals::KeyRefusal;
use tearleads_engine::sync::{SyncError, hex_lower};

use crate::commands_remote_org_admission::encode_shared_rotation;
use crate::host_bridge::HostStoragePort;
use crate::tests_live_sync::{USER_ID, setup_authed_engine};
use crate::tests_remote_auth_ops::{call_ok, call_raw, deliver_json, first_http, setup_sync};

const ORIGIN: &str = "https://api.example";
const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const DAVE: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const NOW_ISO: &str = "2026-04-02T12:00:00.000Z";

#[test]
fn verify_roster_recipient_returns_verified_for_link_pin_and_commits_refusal_incident() {
    let (host, mut state) = setup_sync(true);
    let (sig_pk, _sig_sk) = ml_dsa87_keygen(&[11_u8; 32]).unwrap();
    let (kem_pk, _kem_sk) = ml_kem1024_keygen(&[12_u8; 64]).unwrap();

    // 1) Directly verified (Link) pin completes in 0 HTTP steps.
    {
        let mut storage = HostStoragePort::new(&host);
        let _ = upsert_trusted_user_identity_pin(
            &mut storage,
            &TrustedUserIdentityPin {
                identity_trust_domain: ORIGIN.to_owned(),
                user_id: DAVE.to_owned(),
                format_version: 1,
                signing_suite: "ML-DSA-87".to_owned(),
                signing_public_key: encode_canonical_base64(&sig_pk),
                signing_key_fingerprint: hex_lower(&sha256_bytes(&sig_pk)),
                encapsulation_suite: "ML-KEM-1024".to_owned(),
                encapsulation_public_key: encode_canonical_base64(&kem_pk),
                encapsulation_key_fingerprint: hex_lower(&sha256_bytes(&kem_pk)),
                first_seen_at: NOW_ISO.to_owned(),
                provenance: IdentityPinProvenance::Link,
            },
        )
        .unwrap();
    }
    let verified = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "verifyRosterRecipient",
            "organizationId": ORG_ID,
            "userId": DAVE,
        }),
    );
    assert_eq!(verified["lastWorkflowResult"]["ok"], true);
    assert_eq!(verified["lastWorkflowResult"]["data"]["status"], "verified");
    assert_eq!(
        verified["lastWorkflowResult"]["data"]["pin"]["userId"],
        DAVE
    );

    // 2) Tampered identity response for an unpinned candidate returns `status: "refused"`,
    //    commits a security incident through the savepoint, and writes ZERO pins.
    let target = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    let started = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "verifyRosterRecipient",
            "organizationId": ORG_ID,
            "userId": target,
            "nowIso": NOW_ISO,
        }),
    );
    let (req_id, method, url, _) = first_http(&started);
    assert_eq!(method, "GET");
    assert!(url.ends_with(&format!("/auth/user-identity/{target}")));
    let done = deliver_json(
        &host,
        &mut state,
        req_id,
        200,
        &json!({
            "userId": target,
            "signingPublicKey": encode_canonical_base64(&sig_pk),
            "signingKeyFingerprint": "0".repeat(64),
            "encapsulationPublicKey": encode_canonical_base64(&kem_pk),
            "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&kem_pk)),
        }),
    );
    assert_eq!(done["lastWorkflowResult"]["ok"], true);
    assert_eq!(done["lastWorkflowResult"]["data"]["status"], "refused");
    let mut storage = HostStoragePort::new(&host);
    assert!(
        get_trusted_user_identity_pin(&mut storage, ORIGIN, target)
            .unwrap()
            .is_none()
    );
    let incidents = list_security_incidents(&mut storage, 20).unwrap();
    assert_ne!(incidents.len(), 0);
    assert_eq!(incidents[0].operation, "container.share.roster_vouch");
}

#[test]
fn flush_personal_org_rotation_validates_params_and_noop_at_epoch_one() {
    let (host, mut state) = setup_sync(true);
    let (sign_pub, sign_sec) = ml_dsa87_keygen(&[21_u8; 32]).unwrap();
    let (rec_pub, rec_sec) = ml_kem1024_keygen(&[22_u8; 64]).unwrap();

    let bad = call_raw(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "flushPersonalOrgRotation",
            "organizationId": ORG_ID,
            "userId": "user-1",
            "rootSigningPublicKeyBase64": encode_canonical_base64(&sign_pub),
            "rootRecoveryPublicKeyBase64": encode_canonical_base64(&rec_pub),
            "currentKeyEpoch": 0,
        }),
    );
    assert_eq!(bad["ok"], false);
    assert_eq!(bad["code"], "invalid_params");

    let noop = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "flushPersonalOrgRotation",
            "organizationId": ORG_ID,
            "userId": "user-1",
            "rootSigningPublicKeyBase64": encode_canonical_base64(&sign_pub),
            "rootRecoveryPublicKeyBase64": encode_canonical_base64(&rec_pub),
            "actor": {
                "kind": "root",
                "signingPublicKeyBase64": encode_canonical_base64(&sign_pub),
                "signingSecretKeyBase64": encode_canonical_base64(&sign_sec),
                "recoveryPublicKeyBase64": encode_canonical_base64(&rec_pub),
                "recoverySecretKeyBase64": encode_canonical_base64(&rec_sec),
            },
            "currentKeyEpoch": 1,
        }),
    );
    assert_eq!(noop["lastWorkflowResult"]["ok"], true);
    assert_eq!(noop["lastWorkflowResult"]["data"]["status"], "none");
    assert_eq!(noop["lastWorkflowResult"]["data"]["rotatedAdmins"], false);
    assert_eq!(noop["lastWorkflowResult"]["data"]["rotatedMembers"], false);
}

/// An install that never read the organization's directory cannot know that its
/// user is an administrator. Asking must cost no request then.
#[test]
fn a_shared_rotation_that_is_not_due_sends_nothing() {
    let (host, mut state, _) = setup_authed_engine(true);
    let (sign_pub, sign_sec) = ml_dsa87_keygen(&[21_u8; 32]).unwrap();
    let (rec_pub, rec_sec) = ml_kem1024_keygen(&[22_u8; 64]).unwrap();
    let asked = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "flushPersonalOrgRotation",
            "organizationId": ORG_ID,
            "userId": USER_ID,
            "rootSigningPublicKeyBase64": encode_canonical_base64(&sign_pub),
            "rootRecoveryPublicKeyBase64": encode_canonical_base64(&rec_pub),
            "actor": {
                "kind": "root",
                "signingPublicKeyBase64": encode_canonical_base64(&sign_pub),
                "signingSecretKeyBase64": encode_canonical_base64(&sign_sec),
                "recoveryPublicKeyBase64": encode_canonical_base64(&rec_pub),
                "recoverySecretKeyBase64": encode_canonical_base64(&rec_sec),
            },
            "includeAllMembers": true,
        }),
    );
    let result = &asked["lastWorkflowResult"];
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["data"]["status"], "idle");
    assert_eq!(asked["pendingHttpRequestId"], json!(null));
}

#[test]
fn the_answer_to_a_shared_rotation_says_whether_to_run_it_again() {
    let answer = |rotated: &[&str], state: KeyLookState| {
        encode_shared_rotation(&SharedOrgRotationOutcome {
            rotated_group_ids: rotated.iter().map(|id| (*id).to_owned()).collect(),
            state,
            effects: PersonalOrgRotationEffects::default(),
        })
    };
    let refused = || {
        KeyLookState::Refused(vec![KeyRefusal {
            group_id: "team".to_owned(),
            user_id: Some(DAVE.to_owned()),
            error: SyncError::protocol("nobody vouches").into(),
        }])
    };
    for (rotated, state, status) in [
        (&[][..], KeyLookState::Finished, "none"),
        (&["members"][..], KeyLookState::Finished, "rotated"),
        (&[][..], KeyLookState::Unfinished, "continue"),
        (&["members"][..], KeyLookState::Unfinished, "continue"),
        (&["members"][..], refused(), "refused"),
    ] {
        let (data, slices) = answer(rotated, state);
        assert_eq!(data["status"], status);
        assert_eq!(data["rotatedGroupIds"], json!(rotated));
        // Whoever shows a group learns of its new key, also between two runs.
        assert_eq!(slices.is_empty(), rotated.is_empty(), "{status}");
    }
    let (data, _) = answer(&[], refused());
    let refusal = &data["refusals"][0];
    assert_eq!(refusal["groupId"], "team");
    assert_eq!(refusal["userId"], DAVE);
    assert!(
        refusal["reason"]
            .as_str()
            .unwrap()
            .contains("nobody vouches")
    );
}
