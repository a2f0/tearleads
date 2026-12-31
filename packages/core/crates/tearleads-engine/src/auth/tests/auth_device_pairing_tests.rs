#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::ml_dsa87_verify;

use super::auth_device_enrollment_tests::{StatefulDeviceChainHttp, gen_root_keys};
use crate::auth::device_enrollment::{DeviceEnrollmentOutcome, EnrollUserDeviceInput};
use crate::auth::device_keys::{UserDeviceDescriptor, UserDevicePlatform};
use crate::auth::device_management::{
    DeviceMutationActor, RotateUserDeviceKeyEpochInput, rotate_user_device_key_epoch,
};
use crate::auth::device_pairing::{
    ApproveDevicePairingInput, DevicePairingPollOutcome, InitiatorPairingState,
    PAIRING_STATUS_TOKEN_HEADER, approve_device_pairing, cancel_device_pairing,
    finish_device_pairing, inspect_device_pairing, poll_device_pairing, start_device_pairing,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::auth::AuthenticateOptions;
use crate::sync::crypto::auth_challenge_signing_bytes;
use crate::sync::error::find_header;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

#[derive(Clone, Copy, PartialEq, Eq)]
enum PairingFault {
    None,
    TamperInspectSigningKey,
    TamperApprovalTag,
    HideHeadStateHashOnSync,
    FailCompleteOnce,
}

struct StatefulPairingHttp {
    chain: StatefulDeviceChainHttp,
    pairing_id: String,
    status_token: String,
    pending_request: Option<Value>,
    completion: Option<Value>,
    cancelled: bool,
    challenge: String,
    fault: PairingFault,
    paired_user_id: String,
    paired_device_pk: Vec<u8>,
}

impl StatefulPairingHttp {
    fn new(user_id: &str) -> Self {
        Self {
            chain: StatefulDeviceChainHttp::new(),
            pairing_id: "0123456789abcdef0123456789abcdef".to_owned(),
            status_token: "aa".repeat(32),
            pending_request: None,
            completion: None,
            cancelled: false,
            challenge: "55".repeat(32),
            fault: PairingFault::None,
            paired_user_id: user_id.to_owned(),
            paired_device_pk: Vec::new(),
        }
    }

    fn handle_pairing_route(&mut self, request: &HttpRequest) -> Option<HttpResponse> {
        if request.method == HttpMethod::Post && request.url.ends_with("/auth/device-pairing") {
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            self.paired_device_pk =
                decode_canonical_base64(body["signingPublicKey"].as_str().unwrap()).unwrap();
            self.pending_request = Some(body);
            return Some(json_resp(
                201,
                &json!({
                    "pairingId": self.pairing_id,
                    "statusToken": self.status_token,
                    "expiresAt": "2026-06-01T00:10:00.000Z",
                }),
            ));
        }
        if request.method == HttpMethod::Get && request.url.ends_with("/status") {
            if find_header(&request.headers, PAIRING_STATUS_TOKEN_HEADER)
                != Some(self.status_token.as_str())
            {
                return Some(json_resp(403, &json!({ "error": "invalid status token" })));
            }
            if let Some(comp) = &self.completion {
                let mut resp = comp.clone();
                if self.fault == PairingFault::TamperApprovalTag {
                    resp["approvalTag"] = Value::String("ff".repeat(32));
                }
                return Some(json_resp(200, &resp));
            }
            return Some(json_resp(
                200,
                &json!({
                    "pairingId": self.pairing_id,
                    "status": "pending",
                    "expiresAt": "2026-06-01T00:10:00.000Z",
                }),
            ));
        }
        if request.method == HttpMethod::Delete && request.url.contains("/auth/device-pairing/") {
            if find_header(&request.headers, PAIRING_STATUS_TOKEN_HEADER)
                != Some(self.status_token.as_str())
            {
                return Some(json_resp(403, &json!({ "error": "invalid status token" })));
            }
            self.cancelled = true;
            return Some(json_resp(200, &json!({ "cancelled": true })));
        }
        if request.method == HttpMethod::Post && request.url.ends_with("/complete") {
            if self.fault == PairingFault::FailCompleteOnce {
                self.fault = PairingFault::None;
                return Some(json_resp(503, &json!({ "error": "transient failure" })));
            }
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            self.completion = Some(json!({
                "pairingId": self.pairing_id,
                "status": "completed",
                "expiresAt": "2026-06-01T00:10:00.000Z",
                "userId": body["userId"],
                "rootSigningPublicKey": body["rootSigningPublicKey"],
                "rootRecoveryPublicKey": body["rootRecoveryPublicKey"],
                "headStateHash": body["headStateHash"],
                "approvalTag": body["approvalTag"],
            }));
            return Some(json_resp(
                200,
                &json!({ "pairingId": self.pairing_id, "status": "completed" }),
            ));
        }
        if request.method == HttpMethod::Get && request.url.contains("/auth/device-pairing/") {
            let req = self.pending_request.as_ref().unwrap();
            let mut sign_pk_b64 = req["signingPublicKey"].as_str().unwrap().to_owned();
            if self.fault == PairingFault::TamperInspectSigningKey {
                let mut mutated = decode_canonical_base64(&sign_pk_b64).unwrap();
                mutated[0] ^= 0xff;
                sign_pk_b64 = encode_canonical_base64(&mutated);
            }
            return Some(json_resp(
                200,
                &json!({
                    "pairingId": self.pairing_id,
                    "deviceId": req["deviceId"],
                    "signingPublicKey": sign_pk_b64,
                    "encapsulationPublicKey": req["encapsulationPublicKey"],
                    "sealedDescriptor": req["sealedDescriptor"],
                    "selfSignature": req["selfSignature"],
                    "expiresAt": "2026-06-01T00:10:00.000Z",
                }),
            ));
        }
        None
    }
}

impl HttpPort for StatefulPairingHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        if let Some(resp) = self.handle_pairing_route(request) {
            return Ok(resp);
        }
        if request.method == HttpMethod::Post && request.url.ends_with("/auth/challenge") {
            return Ok(json_resp(200, &json!({ "challenge": self.challenge })));
        }
        if request.method == HttpMethod::Post && request.url.ends_with("/auth/verify") {
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let fp = body["fingerprint"].as_str().unwrap();
            let sig = decode_canonical_base64(body["signature"].as_str().unwrap()).unwrap();
            let msg =
                auth_challenge_signing_bytes("https://api.tearleads.test", &self.challenge, fp)
                    .unwrap();
            assert!(ml_dsa87_verify(&sig, &msg, &self.paired_device_pk, &[]));
            return Ok(json_resp(
                200,
                &json!({
                    "authenticated": true,
                    "token": "tok-paired-device",
                    "userId": self.paired_user_id,
                    "isRoot": false,
                }),
            ));
        }
        if self.fault == PairingFault::HideHeadStateHashOnSync
            && request.method == HttpMethod::Get
            && request.url.contains("/auth/device-states/")
        {
            let genesis = self.chain.links[0].clone();
            let art = crate::sync::artifact_from_json(&genesis["state"]).unwrap();
            let h0 = tearleads_core::keying::read_artifact(Some(&art), "st", |v| {
                let (st, _) =
                    tearleads_core::keying::device::state::UserDeviceState::normalize_signed(v)?;
                Ok::<_, tearleads_core::keying::KeyingRefusal>(crate::sync::hex_lower(&st.hash()?))
            })
            .unwrap()
            .unwrap();
            return Ok(json_resp(
                200,
                &json!({
                    "head": { "userId": self.paired_user_id, "version": 1, "stateHash": h0 },
                    "links": [genesis],
                }),
            ));
        }
        self.chain.send(request)
    }
}

fn make_approver_session(user_id: &str) -> SessionContext {
    SessionContext {
        user_id: user_id.to_owned(),
        token: "tok-a".to_owned(),
        issued_at_ms: 1_765_000_000_000,
        login_ws_ticket: None,
    }
}

struct ApproverSetup {
    device_id: String,
    sign_sk: Vec<u8>,
    kem_sk: Vec<u8>,
    secrets: Vec<zeroize::Zeroizing<[u8; 32]>>,
}

struct PairingEnv<'a> {
    http: &'a mut StatefulPairingHttp,
    clock: &'a FixedClock,
    rng: &'a mut TestRng,
    origin: &'a str,
    user_id: &'a str,
}

fn setup_epoch2_approver(
    db_a: &mut impl tearleads_client::ports::StoragePort,
    http: &mut StatefulPairingHttp,
    clock: &FixedClock,
    rng: &mut TestRng,
    origin: &str,
    user_id: &str,
    root: &crate::auth::device_enrollment::RootKeyMaterial,
) -> ApproverSetup {
    let crypto = PureRustBulkCrypto;
    let DeviceEnrollmentOutcome::Enrolled { enrollment, .. } = http.chain.seed_genesis_for_db(
        db_a,
        origin,
        rng,
        &EnrollUserDeviceInput {
            user_id,
            root_keys: root,
            label: Some("Approver Laptop"),
            descriptor: None,
            now_iso: "2026-06-01T00:00:00.000Z",
        },
    ) else {
        panic!("expected Enrolled");
    };
    let mut client = SyncHttpClient::new(origin, http, clock).unwrap();
    client.set_session(make_approver_session(user_id)).unwrap();
    let sk = decode_canonical_base64(&enrollment.signing_private_key).unwrap();
    let kem = decode_canonical_base64(&enrollment.encapsulation_secret_key).unwrap();
    let actor_a = DeviceMutationActor::Device {
        device_id: &enrollment.device_id,
        signing_secret_key: &sk,
        encapsulation_secret_key: &kem,
        root_key: None,
    };
    let rotated = rotate_user_device_key_epoch(
        db_a,
        &mut client,
        &crypto,
        rng,
        &RotateUserDeviceKeyEpochInput {
            user_id,
            root_signing_public_key: &root.signing_public_key,
            root_recovery_public_key: &root.recovery_public_key,
            actor: actor_a,
            now_iso: "2026-06-01T00:01:00.000Z",
        },
    )
    .unwrap();
    assert_eq!(rotated.key_epoch, 2);
    ApproverSetup {
        device_id: enrollment.device_id,
        sign_sk: sk,
        kem_sk: kem,
        secrets: rotated.key_epoch_secrets,
    }
}

#[test]
fn end_to_end_two_device_pairing_recovers_all_epochs_and_verifies_security_guards() {
    let dir = TempTestDir::new("auth-pairing");
    let mut db_a = open_chacha_db(&dir, "approver.db", 0x51);
    let mut db_b = open_chacha_db(&dir, "initiator.db", 0x52);
    let mut rng = TestRng(11);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);
    let origin = "https://api.tearleads.test";
    let user_id = "33333333-3333-4333-8333-333333333333";
    let root = gen_root_keys(&mut rng);
    let mut http = StatefulPairingHttp::new(user_id);

    let approver = setup_epoch2_approver(
        &mut db_a, &mut http, &clock, &mut rng, origin, user_id, &root,
    );

    let desc_b = UserDeviceDescriptor {
        platform: UserDevicePlatform::Ios,
        os: Some("iOS 19".to_owned()),
    };
    let mut session =
        start_device_pairing(origin, &mut http, &crypto, &mut rng, Some(&desc_b)).unwrap();
    assert_eq!(session.state, InitiatorPairingState::Pending);
    assert!(session.token.starts_with("tearleads-pair:v1:"));
    assert_eq!(session.sas_code.len(), 9);
    assert!(matches!(
        poll_device_pairing(origin, &mut http, &mut session).unwrap(),
        DevicePairingPollOutcome::Pending { .. }
    ));

    // Tampered server signing key is refused by inspect_device_pairing!
    http.fault = PairingFault::TamperInspectSigningKey;
    {
        let mut client_a = SyncHttpClient::new(origin, &mut http, &clock).unwrap();
        client_a
            .set_session(make_approver_session(user_id))
            .unwrap();
        let err = inspect_device_pairing(&mut client_a, &crypto, &session.token).unwrap_err();
        assert!(matches!(err, SyncError::Keying(_) | SyncError::Crypto(_)));
    }
    http.fault = PairingFault::None;

    // Device A inspects & approves Device B: 1x 409 conflict retry + transient 503 on `/complete`
    // -> idempotent retry skips a second PUT /auth/device-state and finishes `/complete`!
    http.chain.remaining_put_conflicts = 1;
    http.fault = PairingFault::FailCompleteOnce;
    let mut env = PairingEnv {
        http: &mut http,
        clock: &clock,
        rng: &mut rng,
        origin,
        user_id,
    };
    let approval_outcome = approve_with_transient_complete_retry(
        &mut db_a, &mut env, &root, &approver, &session, &desc_b,
    );
    assert_eq!(approval_outcome.version, 3);

    verify_initiator_guards_and_finish(&mut db_b, &mut env, &mut session, &approver.secrets);
}

fn approve_with_transient_complete_retry(
    db_a: &mut impl tearleads_client::ports::StoragePort,
    env: &mut PairingEnv<'_>,
    root: &crate::auth::device_enrollment::RootKeyMaterial,
    approver: &ApproverSetup,
    session: &crate::auth::device_pairing::InitiatorPairingSession,
    desc_b: &UserDeviceDescriptor,
) -> crate::auth::device_pairing::ApprovedDevicePairingOutcome {
    let crypto = PureRustBulkCrypto;
    let mut client_a = SyncHttpClient::new(env.origin, env.http, env.clock).unwrap();
    client_a
        .set_session(make_approver_session(env.user_id))
        .unwrap();
    let candidate = inspect_device_pairing(&mut client_a, &crypto, &session.token).unwrap();
    assert_eq!(candidate.sas_code, session.sas_code);
    assert_eq!(candidate.descriptor.as_ref(), Some(desc_b));
    let actor_a = DeviceMutationActor::Device {
        device_id: &approver.device_id,
        signing_secret_key: &approver.sign_sk,
        encapsulation_secret_key: &approver.kem_sk,
        root_key: None,
    };
    let err = approve_device_pairing(
        db_a,
        &mut client_a,
        &crypto,
        env.rng,
        &ApproveDevicePairingInput {
            user_id: env.user_id,
            root_signing_public_key: &root.signing_public_key,
            root_recovery_public_key: &root.recovery_public_key,
            actor: actor_a,
            candidate: &candidate,
            label: Some("New iPhone"),
            now_iso: "2026-06-01T00:02:00.000Z",
        },
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::HttpStatus(http) if http.status == 503));
    let puts_after_first = client_a.http().chain.put_count;
    let outcome = approve_device_pairing(
        db_a,
        &mut client_a,
        &crypto,
        env.rng,
        &ApproveDevicePairingInput {
            user_id: env.user_id,
            root_signing_public_key: &root.signing_public_key,
            root_recovery_public_key: &root.recovery_public_key,
            actor: actor_a,
            candidate: &candidate,
            label: Some("New iPhone"),
            now_iso: "2026-06-01T00:02:01.000Z",
        },
    )
    .unwrap();
    // Idempotent retry MUST NOT issue another PUT /auth/device-state!
    assert_eq!(client_a.http().chain.put_count, puts_after_first);
    outcome
}

fn verify_initiator_guards_and_finish(
    db_b: &mut impl tearleads_client::ports::StoragePort,
    env: &mut PairingEnv<'_>,
    session: &mut crate::auth::device_pairing::InitiatorPairingSession,
    expected_secrets: &[zeroize::Zeroizing<[u8; 32]>],
) {
    let crypto = PureRustBulkCrypto;
    let (origin, user_id) = (env.origin, env.user_id);
    env.http.fault = PairingFault::TamperApprovalTag;
    assert!(matches!(
        poll_device_pairing(origin, env.http, session).unwrap_err(),
        SyncError::Crypto(_)
    ));
    assert_eq!(session.state, InitiatorPairingState::Pending);
    env.http.fault = PairingFault::None;

    assert!(matches!(
        poll_device_pairing(origin, env.http, session).unwrap(),
        DevicePairingPollOutcome::Approved(_)
    ));
    assert!(matches!(session.state, InitiatorPairingState::Approved(_)));

    env.http.fault = PairingFault::HideHeadStateHashOnSync;
    {
        let mut client_b = SyncHttpClient::new(origin, env.http, env.clock).unwrap();
        let err = finish_device_pairing(
            db_b,
            &mut client_b,
            &crypto,
            env.rng,
            session,
            &AuthenticateOptions::default(),
            "2026-06-01T00:03:00.000Z",
        )
        .unwrap_err();
        assert!(matches!(err, SyncError::Crypto(_)));
        assert!(matches!(session.state, InitiatorPairingState::Approved(_)));
        // Failed finish leaves ZERO root identity pin or enrollment persisted!
        assert!(
            get_trusted_user_identity_pin(db_b, origin, user_id)
                .unwrap()
                .is_none()
        );
        assert!(
            get_user_device_enrollment(db_b, origin, user_id)
                .unwrap()
                .is_none()
        );
    }
    env.http.fault = PairingFault::None;

    let finished = {
        let mut client_b = SyncHttpClient::new(origin, env.http, env.clock).unwrap();
        finish_device_pairing(
            db_b,
            &mut client_b,
            &crypto,
            env.rng,
            session,
            &AuthenticateOptions::default(),
            "2026-06-01T00:03:00.000Z",
        )
        .unwrap()
    };
    assert_eq!(session.state, InitiatorPairingState::Finished);
    assert_eq!(finished.chain_version, 3);
    assert_eq!(finished.key_epoch_secrets.len(), 2);
    assert_eq!(finished.key_epoch_secrets[0], expected_secrets[0]);
    assert_eq!(finished.key_epoch_secrets[1], expected_secrets[1]);
    assert!(
        get_trusted_user_identity_pin(db_b, origin, user_id)
            .unwrap()
            .is_some()
    );
    let saved = get_user_device_enrollment(db_b, origin, user_id)
        .unwrap()
        .unwrap();
    assert_eq!(saved.status, DeviceEnrollmentStatus::Enrolled);
    assert_eq!(saved.device_id, session.device_keys.device_id);
    // Terminal Finished state refuses polling and cancellation!
    assert!(poll_device_pairing(origin, env.http, session).is_err());
    assert!(cancel_device_pairing(origin, env.http, session).is_err());
}
