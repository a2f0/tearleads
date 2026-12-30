#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::transparency::verify_root_identity_pop;

use super::auth_device_enrollment_tests::gen_root_keys;
use super::auth_register_tests::RegisterCaptureHttp;
use crate::auth::register::{
    LEGAL_TERMS_VERSION, RegisterUserInput, RegisterUserOutcome, register_user,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::auth::fetch_and_pin_user_identity_for_org;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::sync::{SyncError, artifact_from_json, hex_lower};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

fn keying_code(err: &SyncError) -> KeyingVerificationCode {
    match err {
        SyncError::Keying(refusal) => match refusal.kind {
            KeyingRefusalKind::Verification(code) => code,
            other => panic!("unexpected refusal kind: {other:?}"),
        },
        other => panic!("expected SyncError::Keying, got {other:?}"),
    }
}

fn register_and_capture_pop(
    dir: &TempTestDir,
    alice: &crate::auth::device_enrollment::RootKeyMaterial,
    rng: &mut TestRng,
    origin: &str,
    now: &str,
) -> (String, Value) {
    let mut reg_db = open_chacha_db(dir, "reg.db", 0x71);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);
    let mut http = RegisterCaptureHttp {
        captured_body: None,
    };
    let registered = {
        let mut client = SyncHttpClient::new(origin, &mut http, &clock).unwrap();
        let RegisterUserOutcome::Registered(reg) = register_user(
            &mut reg_db,
            &mut client,
            &crypto,
            rng,
            &RegisterUserInput {
                root_keys: alice,
                accepted_legal_terms_version: LEGAL_TERMS_VERSION,
                user_id: None,
                root_container_id: None,
                device_label: Some("Primary"),
                device_descriptor: None,
                organization_profile_name: Some("Alice"),
                roster_profile_nickname: Some("Alice"),
                system_containers: &[],
                now_iso: now,
            },
        )
        .unwrap() else {
            panic!("expected Registered");
        };
        *reg
    };
    let body = http.captured_body.expect("captured POST /auth/register");
    let pop = body
        .get("rootIdentityPop")
        .expect("POST /auth/register must emit rootIdentityPop")
        .clone();
    assert_eq!(pop["version"], 1);
    assert_eq!(pop["suite"], "ml-dsa87-root-identity-pop-v1");
    assert_eq!(pop["userId"], registered.user_id);
    assert_eq!(pop["identityTrustDomain"], origin);
    assert_eq!(pop["signedAt"], now);
    let canonical = artifact_from_json(&pop).unwrap();
    let verified = verify_root_identity_pop(
        &canonical.json,
        &alice.signing_public_key,
        &alice.recovery_public_key,
        origin,
        Some(&registered.user_id),
    )
    .unwrap();
    assert_eq!(verified.signed.unsigned.user_id, registered.user_id);
    (registered.user_id, pop)
}

#[test]
fn register_emits_verified_root_identity_pop_and_identity_read_enforces_it() {
    let dir = TempTestDir::new("auth-root-pop");
    let mut peer_db = open_chacha_db(&dir, "peer.db", 0x72);
    let mut rng = TestRng(23);
    let mut attacker_rng = TestRng(99);
    let clock = FixedClock(1_765_000_000_000);
    let origin = "https://api.tearleads.test";
    let now = "2026-06-01T00:00:00.000Z";
    let alice = gen_root_keys(&mut rng);
    let attacker = gen_root_keys(&mut attacker_rng);

    let (user_id, pop) = register_and_capture_pop(&dir, &alice, &mut rng, origin, now);
    let base_identity_resp = json!({
        "userId": user_id,
        "signingPublicKey": encode_canonical_base64(&alice.signing_public_key),
        "signingKeyFingerprint": hex_lower(&sha256_bytes(&alice.signing_public_key)),
        "encapsulationPublicKey": encode_canonical_base64(&alice.recovery_public_key),
        "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&alice.recovery_public_key)),
        "rootIdentityPop": pop,
    });

    let mut swapped_kem = base_identity_resp.clone();
    swapped_kem["encapsulationPublicKey"] =
        json!(encode_canonical_base64(&attacker.recovery_public_key));
    swapped_kem["encapsulationKeyFingerprint"] =
        json!(hex_lower(&sha256_bytes(&attacker.recovery_public_key)));

    let mut bad_sig = base_identity_resp.clone();
    let mut sig_bytes = bad_sig["rootIdentityPop"]["signature"]
        .as_str()
        .unwrap()
        .as_bytes()
        .to_vec();
    sig_bytes[0] = if sig_bytes[0] == b'A' { b'B' } else { b'A' };
    bad_sig["rootIdentityPop"]["signature"] = json!(String::from_utf8(sig_bytes).unwrap());

    let mut bad_domain = base_identity_resp.clone();
    bad_domain["rootIdentityPop"]["identityTrustDomain"] = json!("https://evil.tearleads.test");

    let mut null_pop = base_identity_resp.clone();
    null_pop["rootIdentityPop"] = Value::Null;

    let mut stripped_pop = swapped_kem.clone();
    let _ = stripped_pop
        .as_object_mut()
        .unwrap()
        .remove("rootIdentityPop");

    let peer_session = SessionContext {
        user_id: "peer-user".to_owned(),
        token: "test-token".to_owned(),
        issued_at_ms: 1_765_000_000_000,
        login_ws_ticket: None,
    };

    for (bad_resp, expected_code) in [
        (swapped_kem, KeyingVerificationCode::ObjectMismatch),
        (stripped_pop, KeyingVerificationCode::MissingDependency),
        (bad_sig, KeyingVerificationCode::SignatureMismatch),
        (bad_domain, KeyingVerificationCode::ObjectMismatch),
        (null_pop, KeyingVerificationCode::InvalidShape),
    ] {
        let mut scripted = ScriptedHttp::new(vec![json_resp(200, &bad_resp)]);
        let mut client = SyncHttpClient::new(origin, &mut scripted, &clock).unwrap();
        client.set_session(peer_session.clone()).unwrap();
        let err = fetch_and_pin_user_identity_for_org(
            &mut peer_db,
            &mut client,
            None,
            &user_id,
            IdentityPinProvenance::Link,
            now,
        )
        .unwrap_err();
        assert_eq!(keying_code(&err), expected_code);
        assert!(
            get_trusted_user_identity_pin(&mut peer_db, origin, &user_id)
                .unwrap()
                .is_none(),
            "refused rootIdentityPop must never pin user identity"
        );
    }

    let mut ok_http = ScriptedHttp::new(vec![json_resp(200, &base_identity_resp)]);
    let mut ok_client = SyncHttpClient::new(origin, &mut ok_http, &clock).unwrap();
    ok_client.set_session(peer_session).unwrap();
    let pinned = fetch_and_pin_user_identity_for_org(
        &mut peer_db,
        &mut ok_client,
        None,
        &user_id,
        IdentityPinProvenance::Link,
        now,
    )
    .unwrap();
    assert_eq!(pinned.user_id, user_id);
    assert_eq!(
        pinned.encapsulation_key_fingerprint,
        hex_lower(&sha256_bytes(&alice.recovery_public_key))
    );
}
