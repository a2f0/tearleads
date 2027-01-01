#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_verify};

use crate::auth::sessions::{list_active_sessions, revoke_session};
use crate::auth::two_factor::{
    TWO_FACTOR_REQUIRED_BY_ORGANIZATION_CODE, TWO_FACTOR_ROOT_KEY_REQUIRED_CODE, TwoFactorMethod,
    begin_two_factor_setup, disable_two_factor, enable_two_factor, get_two_factor_status,
    regenerate_two_factor_recovery_codes,
};
use crate::sync::SyncError;
use crate::sync::crypto::{two_factor_enable_signing_bytes, two_factor_setup_signing_bytes};
use crate::sync::hex_lower;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TestRng};

fn make_session(user_id: &str) -> SessionContext {
    SessionContext {
        user_id: user_id.to_owned(),
        token: "tok-auth-test".to_owned(),
        issued_at_ms: 1_765_000_000_000,
        login_ws_ticket: None,
    }
}

fn gen_root_signing_keypair(rng: &mut TestRng) -> (Vec<u8>, Vec<u8>, String) {
    let mut seed = [0_u8; 32];
    rng.fill_bytes(&mut seed).unwrap();
    let (pk, sk) = ml_dsa87_keygen(&seed).unwrap();
    let fp = hex_lower(&sha256_bytes(&pk));
    (pk, sk, fp)
}

#[test]
fn two_factor_full_lifecycle_verifies_root_signatures_and_challenge_retry() {
    let mut rng = TestRng(17);
    let (root_pub, root_secret, root_fp) = gen_root_signing_keypair(&mut rng);
    let ch1 = "11".repeat(32);
    let ch2 = "22".repeat(32);
    let setup_ch = "33".repeat(32);
    let origin = "https://api.tearleads.test";

    let mut http = ScriptedHttp::new(vec![
        // 1. GET /auth/two-factor
        json_resp(
            200,
            &json!({
                "enabled": false,
                "recoveryCodesRemaining": 0,
                "requiredByOrganizationIds": ["org-1"],
                "sessionVerified": false,
            }),
        ),
        // 2. begin_two_factor_setup attempt 1 -> challenge 1 -> 403 two_factor_root_key_required
        json_resp(200, &json!({ "challenge": ch1 })),
        json_resp(
            403,
            &json!({
                "code": TWO_FACTOR_ROOT_KEY_REQUIRED_CODE,
                "error": "Fresh root challenge required",
            }),
        ),
        // 3. begin_two_factor_setup attempt 2 -> challenge 2 -> 200 setup
        json_resp(200, &json!({ "challenge": ch2 })),
        json_resp(
            200,
            &json!({
                "otpauthUri": "otpauth://totp/Tearleads:user?secret=JBSWY3DPEHPK3PXP",
                "secret": "JBSWY3DPEHPK3PXP",
                "setupChallenge": setup_ch,
            }),
        ),
        // 4. enable_two_factor -> 200
        json_resp(
            200,
            &json!({
                "enabled": true,
                "recoveryCodes": ["ABCD-1234", "EFGH-5678"],
                "deviceToken": "trusted-device-tok",
            }),
        ),
        // 5. regenerate_two_factor_recovery_codes -> 200
        json_resp(
            200,
            &json!({
                "recoveryCodes": ["NEW1-AAAA", "NEW2-BBBB"],
            }),
        ),
        // 6. disable_two_factor -> 200
        json_resp(
            200,
            &json!({
                "enabled": false,
                "recoveryCodesRemaining": 0,
                "requiredByOrganizationIds": [],
                "sessionVerified": true,
            }),
        ),
    ]);
    let clock = FixedClock(1_765_000_000_000);
    let mut client = SyncHttpClient::new(origin, &mut http, &clock).unwrap();
    client.set_session(make_session("user-1")).unwrap();

    let status = get_two_factor_status(&mut client).unwrap();
    assert!(!status.enabled);
    assert_eq!(status.required_by_organization_ids, vec!["org-1"]);

    let setup = begin_two_factor_setup(&mut client, &mut rng, &root_pub, &root_secret).unwrap();
    assert_eq!(*setup.secret, "JBSWY3DPEHPK3PXP");
    assert_eq!(setup.setup_challenge, setup_ch);

    let enabled = enable_two_factor(
        &mut client,
        &mut rng,
        &root_pub,
        &root_secret,
        &setup.setup_challenge,
        "123456",
        true,
    )
    .unwrap();
    assert!(enabled.enabled);
    assert_eq!(enabled.recovery_codes.len(), 2);
    assert_eq!(
        enabled.device_token.as_deref().map(String::as_str),
        Some("trusted-device-tok")
    );

    let regen =
        regenerate_two_factor_recovery_codes(&mut client, "654321", TwoFactorMethod::Totp).unwrap();
    assert_eq!(regen.recovery_codes.len(), 2);
    assert_eq!(*regen.recovery_codes[0], "NEW1-AAAA");

    let disabled =
        disable_two_factor(&mut client, "NEW1-AAAA", TwoFactorMethod::RecoveryCode).unwrap();
    assert!(!disabled.enabled);

    assert_two_factor_lifecycle_requests(
        &client.http().seen,
        origin,
        &ch1,
        &ch2,
        &setup_ch,
        &root_pub,
        &root_fp,
    );
}

fn assert_two_factor_lifecycle_requests(
    reqs: &[tearleads_client::ports::HttpRequest],
    origin: &str,
    ch1: &str,
    ch2: &str,
    setup_ch: &str,
    root_pub: &[u8],
    root_fp: &str,
) {
    assert_eq!(reqs.len(), 8);
    assert!(reqs[0].url.ends_with("/auth/two-factor"));
    assert!(reqs[1].url.ends_with("/auth/challenge"));
    assert!(reqs[2].url.ends_with("/auth/two-factor/setup"));
    assert!(reqs[3].url.ends_with("/auth/challenge"));
    assert!(reqs[4].url.ends_with("/auth/two-factor/setup"));
    assert!(reqs[5].url.ends_with("/auth/two-factor/enable"));
    assert!(reqs[6].url.ends_with("/auth/two-factor/recovery-codes"));
    assert!(reqs[7].url.ends_with("/auth/two-factor/disable"));

    for (req_idx, ch) in [(2, ch1), (4, ch2)] {
        let body: Value = serde_json::from_slice(&reqs[req_idx].body).unwrap();
        let sig = decode_canonical_base64(body["rootSignature"].as_str().unwrap()).unwrap();
        let expected_msg = two_factor_setup_signing_bytes(origin, ch, root_fp).unwrap();
        assert!(ml_dsa87_verify(&sig, &expected_msg, root_pub, &[]));
    }

    let enable_body: Value = serde_json::from_slice(&reqs[5].body).unwrap();
    let enable_sig =
        decode_canonical_base64(enable_body["rootSignature"].as_str().unwrap()).unwrap();
    let expected_enable_msg = two_factor_enable_signing_bytes(origin, root_fp, setup_ch).unwrap();
    assert!(ml_dsa87_verify(
        &enable_sig,
        &expected_enable_msg,
        root_pub,
        &[]
    ));
    assert_eq!(enable_body["rememberDevice"], Value::Bool(true));
    assert_eq!(enable_body["code"], Value::String("123456".to_owned()));

    let regen_body: Value = serde_json::from_slice(&reqs[6].body).unwrap();
    assert_eq!(regen_body["method"], Value::String("totp".to_owned()));
    let disable_body: Value = serde_json::from_slice(&reqs[7].body).unwrap();
    assert_eq!(
        disable_body["method"],
        Value::String("recovery_code".to_owned())
    );
}

#[test]
fn two_factor_setup_stops_after_second_403_and_surfaces_org_required_error() {
    let mut rng = TestRng(42);
    let (root_pub, root_secret, _) = gen_root_signing_keypair(&mut rng);
    let ch = "aa".repeat(32);

    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &json!({ "challenge": ch })),
        json_resp(
            403,
            &json!({ "code": TWO_FACTOR_ROOT_KEY_REQUIRED_CODE, "error": "stale 1" }),
        ),
        json_resp(200, &json!({ "challenge": ch })),
        json_resp(
            403,
            &json!({ "code": TWO_FACTOR_ROOT_KEY_REQUIRED_CODE, "error": "stale 2" }),
        ),
        json_resp(
            403,
            &json!({
                "code": TWO_FACTOR_REQUIRED_BY_ORGANIZATION_CODE,
                "error": "Required by org policy",
            }),
        ),
    ]);
    let clock = FixedClock(1_765_000_000_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client.set_session(make_session("user-1")).unwrap();

    let err = begin_two_factor_setup(&mut client, &mut rng, &root_pub, &root_secret).unwrap_err();
    assert!(matches!(
        err,
        SyncError::HttpStatus(ref http)
            if http.status == 403 && http.code.as_deref() == Some(TWO_FACTOR_ROOT_KEY_REQUIRED_CODE)
    ));

    let disable_err = disable_two_factor(&mut client, "123456", TwoFactorMethod::Totp).unwrap_err();
    assert!(matches!(
        disable_err,
        SyncError::HttpStatus(ref http)
            if http.status == 403
                && http.code.as_deref() == Some(TWO_FACTOR_REQUIRED_BY_ORGANIZATION_CODE)
    ));

    // Malformed setupChallenge rejected locally without issuing HTTP requests!
    let sent_before = client.http().seen.len();
    let bad_challenge = enable_two_factor(
        &mut client,
        &mut rng,
        &root_pub,
        &root_secret,
        "not-64-hex",
        "123456",
        false,
    )
    .unwrap_err();
    assert!(matches!(bad_challenge, SyncError::Protocol(_)));
    assert_eq!(client.http().seen.len(), sent_before);
}

#[test]
fn second_factor_changes_need_a_code_and_a_complete_status() {
    let status = |enabled: bool, verified: bool| {
        json!({
            "enabled": enabled,
            "recoveryCodesRemaining": 4,
            "sessionVerified": verified,
            "requiredByOrganizationIds": [],
        })
    };
    let mut incomplete = status(true, true);
    incomplete
        .as_object_mut()
        .unwrap()
        .remove("sessionVerified");
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &status(true, false)),
        json_resp(200, &status(false, true)),
        json_resp(200, &incomplete),
    ]);
    let clock = FixedClock(1_765_000_000_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client.set_session(make_session("user-1")).unwrap();

    for no_code in ["", " \t"] {
        let disabled = disable_two_factor(&mut client, no_code, TwoFactorMethod::Totp);
        assert_eq!(
            disabled.unwrap_err().to_string(),
            SyncError::protocol("two-factor disable requires a non-empty verification code")
                .to_string()
        );
        let codes =
            regenerate_two_factor_recovery_codes(&mut client, no_code, TwoFactorMethod::Totp);
        assert_eq!(
            codes.unwrap_err().to_string(),
            SyncError::protocol(
                "recovery-code regeneration requires a non-empty verification code"
            )
            .to_string()
        );
    }
    assert_eq!(client.http().seen, []);

    for (enabled, verified) in [(true, false), (false, true)] {
        let read = get_two_factor_status(&mut client).unwrap();
        assert_eq!((read.enabled, read.session_verified), (enabled, verified));
    }
    let refusal = get_two_factor_status(&mut client).unwrap_err();
    assert!(
        refusal
            .to_string()
            .contains("GET /auth/two-factor missing sessionVerified bool"),
        "{refusal}"
    );
}

#[test]
fn active_sessions_list_revoke_and_validation() {
    let sid_current = "a1".repeat(32);
    let sid_other = "b2".repeat(32);
    let fp = "c3".repeat(32);

    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({
                "sessions": [
                    {
                        "id": sid_current,
                        "createdAt": "2026-06-01T00:00:00.000Z",
                        "lastActiveAt": "2026-06-01T01:00:00.000Z",
                        "deviceId": "11111111-1111-4111-8111-111111111111",
                        "ipAddresses": ["198.51.100.1", "198.51.100.2"],
                        "lastActiveIp": "198.51.100.2",
                        "isCurrent": true,
                        "signingKeyFingerprint": fp,
                    },
                    {
                        "id": sid_other,
                        "createdAt": "2026-06-01T00:00:00.000Z",
                        "lastActiveAt": "2026-06-01T00:10:00.000Z",
                        "deviceId": Value::Null,
                        "ipAddresses": [],
                        "lastActiveIp": Value::Null,
                        "isCurrent": false,
                        "signingKeyFingerprint": fp,
                    }
                ]
            }),
        ),
        json_resp(200, &json!({ "message": "ok" })),
        json_resp(404, &json!({ "error": "Session not found" })),
    ]);
    let clock = FixedClock(1_765_000_000_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client.set_session(make_session("user-1")).unwrap();

    let sessions = list_active_sessions(&mut client).unwrap();
    assert_eq!(sessions.len(), 2);
    assert!(sessions[0].is_current);
    assert_eq!(
        sessions[0].device_id.as_deref(),
        Some("11111111-1111-4111-8111-111111111111")
    );
    assert_eq!(sessions[0].ip_addresses.len(), 2);
    assert!(!sessions[1].is_current);
    assert!(sessions[1].device_id.is_none());

    assert!(revoke_session(&mut client, &sid_other).unwrap());
    assert!(!revoke_session(&mut client, &sid_other).unwrap());

    // Invalid session ID rejected locally without emitting any HTTP request.
    let sent_before = client.http().seen.len();
    let bad = revoke_session(&mut client, "../etc/passwd").unwrap_err();
    assert!(matches!(bad, SyncError::Protocol(_)));
    assert_eq!(client.http().seen.len(), sent_before);
}

#[test]
fn deterministic_registration_ids_match_typescript_golden_vectors() {
    use crate::auth::{
        derive_organization_system_slot, derive_registration_organization_id,
        derive_stable_document_id, derive_system_container_id,
    };

    let root_id = "11111111-1111-4111-8111-111111111111";
    let org_id = derive_registration_organization_id(root_id);
    assert_eq!(org_id, "45594910-9e2b-412e-993d-138dc16a7494");
    let slot = derive_organization_system_slot("tearleads.organization-metadata", &org_id).unwrap();
    assert_eq!(slot, "sys_v1_63BmcKX7fiQEzBqV5bidAUx7QFtzhKzsvzrpl-LaQZA");
    assert_eq!(
        derive_system_container_id(root_id, &slot),
        "88382936-4263-4c6d-8d5c-3b2f49e4bd46"
    );
    assert_eq!(
        derive_stable_document_id(&format!("org-profile:{org_id}")),
        "669a204e-acca-4b54-8fbe-9b3974fcff06"
    );
}

#[test]
fn pairing_cancel_transitions_to_terminal_cancelled_and_requires_cancelled_bool() {
    use crate::auth::device_pairing::{
        InitiatorPairingState, cancel_device_pairing, finish_device_pairing, poll_device_pairing,
        start_device_pairing,
    };
    use crate::blobs::PureRustBulkCrypto;
    use crate::sync::auth::AuthenticateOptions;
    use crate::test_support::{TempTestDir, open_chacha_db};

    let dir = TempTestDir::new("auth-pairing-cancel");
    let mut db = open_chacha_db(&dir, "init.db", 0x53);
    let mut rng = TestRng(19);
    let clock = FixedClock(1_765_000_000_000);
    let origin = "https://api.tearleads.test";
    let mut http = ScriptedHttp::new(vec![
        json_resp(
            201,
            &json!({
                "pairingId": "0123456789abcdef0123456789abcdef",
                "statusToken": "aa".repeat(32),
                "expiresAt": "2026-06-01T00:10:00.000Z",
            }),
        ),
        json_resp(200, &json!({})),
        json_resp(200, &json!({ "cancelled": true })),
    ]);
    let mut session =
        start_device_pairing(origin, &mut http, &PureRustBulkCrypto, &mut rng, None).unwrap();

    // Missing `cancelled` bool field in 200 response fails without transitioning!
    assert!(matches!(
        cancel_device_pairing(origin, &mut http, &mut session).unwrap_err(),
        SyncError::Protocol(_)
    ));
    assert_eq!(session.state, InitiatorPairingState::Pending);

    assert!(cancel_device_pairing(origin, &mut http, &mut session).unwrap());
    assert_eq!(session.state, InitiatorPairingState::Cancelled);
    // Terminal Cancelled state refuses poll, finish, and second cancel!
    assert!(poll_device_pairing(origin, &mut http, &mut session).is_err());
    assert!(cancel_device_pairing(origin, &mut http, &mut session).is_err());
    let mut client = SyncHttpClient::new(origin, &mut http, &clock).unwrap();
    assert!(
        finish_device_pairing(
            &mut db,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut session,
            &AuthenticateOptions::default(),
            "2026-06-01T00:04:00.000Z",
        )
        .is_err()
    );
}

#[test]
fn device_self_removal_scrubs_local_enrollment_and_drops_new_epoch_secret() {
    use tearleads_client::repos::device_enrollments::{
        DeviceEnrollmentStatus, get_pending_personal_org_rotation, get_user_device_enrollment,
    };

    use super::auth_device_enrollment_tests::{StatefulDeviceChainHttp, gen_root_keys};
    use crate::auth::device_enrollment::{DeviceEnrollmentOutcome, EnrollUserDeviceInput};
    use crate::auth::device_management::{
        DeviceMutationActor, RemoveUserDeviceInput, remove_user_device,
    };
    use crate::blobs::PureRustBulkCrypto;
    use crate::test_support::{TempTestDir, open_chacha_db};

    let dir = TempTestDir::new("auth-self-remove");
    let (mut db, mut rng, clock) = (
        open_chacha_db(&dir, "self.db", 0x74),
        TestRng(74),
        FixedClock(1_765_000_000_000),
    );
    let origin = "https://api.tearleads.test";
    let uid = "99999999-9999-4999-8999-999999999999";
    let root = gen_root_keys(&mut rng);
    let mut http = StatefulDeviceChainHttp::new();
    let DeviceEnrollmentOutcome::Enrolled { enrollment, .. } = http.seed_genesis_for_db(
        &mut db,
        origin,
        &mut rng,
        &EnrollUserDeviceInput {
            user_id: uid,
            root_keys: &root,
            label: Some("SelfMac"),
            descriptor: None,
            now_iso: "2026-06-01T00:00:00.000Z",
        },
    ) else {
        panic!("expected Enrolled");
    };
    let mut client = SyncHttpClient::new(origin, &mut http, &clock).unwrap();
    client.set_session(make_session(uid)).unwrap();
    let sign_sk = decode_canonical_base64(&enrollment.signing_private_key).unwrap();
    let kem_sk = decode_canonical_base64(&enrollment.encapsulation_secret_key).unwrap();
    let outcome = remove_user_device(
        &mut db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &RemoveUserDeviceInput {
            user_id: uid,
            root_signing_public_key: &root.signing_public_key,
            root_recovery_public_key: &root.recovery_public_key,
            actor: DeviceMutationActor::Device {
                device_id: &enrollment.device_id,
                signing_secret_key: &sign_sk,
                encapsulation_secret_key: &kem_sk,
                root_key: None,
            },
            target_device_id: &enrollment.device_id,
            now_iso: "2026-06-01T00:01:00.000Z",
        },
    )
    .unwrap();
    assert!(outcome.removed_current_device);
    assert_eq!(
        outcome.key_epoch_secrets,
        [] as [zeroize::Zeroizing<[u8; 32]>; 0]
    );
    assert_eq!(
        get_pending_personal_org_rotation(&mut db, origin, uid).unwrap(),
        None
    );
    let stored = get_user_device_enrollment(&mut db, origin, uid)
        .unwrap()
        .unwrap();
    assert_eq!(stored.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(stored.signing_private_key, "");
    assert_eq!(stored.encapsulation_secret_key, "");
    assert_eq!(stored.key_epoch_secrets, "[]");
}
