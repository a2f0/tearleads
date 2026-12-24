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
use tearleads_engine::admin::shared_org_rotation_refusals::{KeyHolder, KeyRefusal};
use tearleads_engine::sync::{SyncError, hex_lower};

use crate::commands_remote_org_admission::encode_shared_rotation;
use crate::host_bridge::HostStoragePort;
use crate::tests_live_sync::{USER_ID, setup_authed_engine};
use crate::tests_remote_auth_ops::{call_ok, call_raw, deliver_json, first_http, setup_sync};
use crate::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, drive_workflow, enroll_root,
};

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

/// Nobody waits for the answer of a rotation. So whoever shows the incidents has
/// to hear of the one that it recorded.
#[test]
fn a_rotation_that_is_refused_announces_its_incident() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let (host, mut state) = enroll_root(&mut server, &keys);
    // The server shows another history of this user's devices from now on.
    let mut fork = MockAuthServer::new(TEST_USER_ID);
    fork.installs = 1;
    let _ = enroll_root(&mut fork, &keys);
    server.links = fork.links;
    server.head = fork.head;
    let started = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "flushPersonalOrgRotation",
            "organizationId": ORG_ID,
            "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": keys.verify,
            "rootRecoveryPublicKeyBase64": keys.encap,
            "currentKeyEpoch": 2,
        }),
    );
    let done = drive_workflow(&host, &mut state, &mut server, started);
    assert_eq!(done["lastWorkflowResult"]["ok"], false, "{done}");
    let incidents = list_security_incidents(&mut HostStoragePort::new(&host), 20).unwrap();
    assert_eq!(incidents.len(), 1, "{done}");
    // It is about the user whose devices were read, and is recorded once.
    assert_eq!(incidents[0].operation, "container.recipient.verify");
    assert_eq!(incidents[0].object_id.as_deref(), Some(TEST_USER_ID));
    assert_eq!(incidents[0].occurrence_count, 1);
    let effects = done["effects"].as_array().unwrap();
    let is_announced = |effect: &serde_json::Value| {
        effect["type"] == "invalidateSlices" && effect.to_string().contains("\"system-monitor\"")
    };
    assert!(effects.iter().any(is_announced), "{done}");
}

/// An install that never read the organization's directory cannot know that its
/// user is an administrator. Asking must cost no request then, and must not need
/// the keys of a device that is not enrolled.
#[test]
fn a_shared_rotation_that_is_not_due_sends_nothing() {
    let (host, mut state, _) = setup_authed_engine(true);
    let (sign_pub, _) = ml_dsa87_keygen(&[21_u8; 32]).unwrap();
    let (rec_pub, _) = ml_kem1024_keygen(&[22_u8; 64]).unwrap();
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
            "actor": { "kind": "enrolledDevice" },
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
    const ROTATED: &[&str] = &["org-manager", "explorer", "system-monitor"];
    const REFUSED: &[&str] = &["system-monitor"];
    let answer_for = |rotated: &[&str], renewed: &[&str], state, refused_now| {
        let owned = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect();
        encode_shared_rotation(&SharedOrgRotationOutcome {
            rotated_group_ids: owned(rotated),
            renewed_folder_ids: owned(renewed),
            state,
            refused_now,
            effects: PersonalOrgRotationEffects::default(),
        })
    };
    let answer =
        |rotated: &[&str], state, refused_now| answer_for(rotated, &[], state, refused_now);
    let refused = || {
        KeyLookState::Refused(vec![KeyRefusal {
            holder: KeyHolder::Group("team".to_owned()),
            user_id: Some(DAVE.to_owned()),
            error: SyncError::protocol("nobody vouches").into(),
        }])
    };
    let members = &["members"][..];
    for (rotated, state, refused_now, status, announced) in [
        (&[][..], KeyLookState::Finished, false, "none", &[][..]),
        (members, KeyLookState::Finished, false, "rotated", ROTATED),
        (
            &[][..],
            KeyLookState::Unfinished,
            false,
            "continue",
            &[][..],
        ),
        (&[][..], KeyLookState::Unfinished, true, "continue", REFUSED),
        (
            members,
            KeyLookState::Unfinished,
            false,
            "continue",
            ROTATED,
        ),
        (&[][..], refused(), true, "refused", REFUSED),
        (members, refused(), true, "refused", ROTATED),
    ] {
        let (data, slices) = answer(rotated, state, refused_now);
        assert_eq!(data["status"], status);
        assert_eq!(data["rotatedGroupIds"], json!(rotated));
        // Whoever shows a group or an incident hears of it, also between two runs.
        assert_eq!(slices, announced, "{status}");
    }
    let (data, _) = answer(&[], refused(), true);
    let refusal = &data["refusals"][0];
    assert_eq!(refusal["groupId"], "team");
    assert_eq!(refusal["userId"], DAVE);
    assert!(
        refusal["reason"]
            .as_str()
            .unwrap()
            .contains("nobody vouches")
    );

    // A folder that got a new key by itself has changed for whoever shows it.
    let (data, slices) = answer_for(&[], &["folder"], KeyLookState::Finished, false);
    assert_eq!(data["status"], "rotated");
    assert_eq!(data["rotatedGroupIds"], json!([]));
    assert_eq!(slices, ROTATED);
}

/// The groups may look different, and the user may have been told something.
#[test]
fn a_settled_change_is_announced_although_nothing_was_rotated() {
    let (data, slices) = encode_shared_rotation(&SharedOrgRotationOutcome {
        rotated_group_ids: Vec::new(),
        renewed_folder_ids: Vec::new(),
        state: KeyLookState::Finished,
        refused_now: false,
        effects: PersonalOrgRotationEffects {
            settled_change: true,
            ..PersonalOrgRotationEffects::default()
        },
    });
    assert_eq!(data["status"], "none");
    assert_eq!(slices, ["org-manager", "explorer"]);
}

/// Whoever tells the user about groups must not take a folder for one.
#[test]
fn the_refusal_of_a_folder_names_no_group() {
    let refusal = KeyRefusal {
        holder: KeyHolder::Folder("folder".to_owned()),
        user_id: None,
        error: SyncError::protocol("not allowed").into(),
    };
    let (data, _) = encode_shared_rotation(&SharedOrgRotationOutcome {
        rotated_group_ids: Vec::new(),
        renewed_folder_ids: Vec::new(),
        state: KeyLookState::Refused(vec![refusal]),
        refused_now: true,
        effects: PersonalOrgRotationEffects::default(),
    });
    let refusal = &data["refusals"][0];
    assert_eq!(refusal["containerId"], "folder");
    assert_eq!(refusal["groupId"], json!(null));
}
