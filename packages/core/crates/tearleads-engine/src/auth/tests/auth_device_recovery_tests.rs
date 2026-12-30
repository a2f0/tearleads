#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_pending_personal_org_rotation, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_core::identity::{derive_identity_key_pairs, read_seed_phrase};

const VALID_TEST_PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";

use super::auth_device_enrollment_tests::StatefulDeviceChainHttp;
use crate::auth::device_recovery::{
    SeedPhraseRecoveryOptions, SeedPhraseRecoveryOutcome, recover_with_seed_phrase,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::http::SyncHttpClient;
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const API_ORIGIN: &str = "https://api.tearleads.test";
const NOW_ISO: &str = "2026-04-01T12:00:00.000Z";

struct RecoveryTestServer {
    chain: StatefulDeviceChainHttp,
    user_id: String,
    seen_paths: Vec<String>,
    token_seq: u32,
}

impl RecoveryTestServer {
    fn new(user_id: &str) -> Self {
        Self {
            chain: StatefulDeviceChainHttp::new(),
            user_id: user_id.to_owned(),
            seen_paths: Vec::new(),
            token_seq: 0,
        }
    }
}

impl HttpPort for RecoveryTestServer {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.seen_paths
            .push(format!("{:?} {}", request.method, request.url));
        if request.method == HttpMethod::Post && request.url.ends_with("/auth/challenge") {
            return Ok(json_resp(200, &json!({ "challenge": "a".repeat(64) })));
        }
        if request.method == HttpMethod::Post && request.url.ends_with("/auth/verify") {
            self.token_seq += 1;
            let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
            let single_use = body
                .get("twoFactor")
                .and_then(|t| t.get("singleUseDeviceToken"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let tf_tok = single_use.then_some("single-use-handoff-tok");
            return Ok(json_resp(
                200,
                &json!({
                    "authenticated": true,
                    "userId": self.user_id,
                    "token": format!("tok-{}", self.token_seq),
                    "wsTicket": format!("ws-{}", self.token_seq),
                    "organizationId": "org-personal",
                    "rootContainerId": "ctr-root",
                    "isRoot": false,
                    "twoFactorDeviceToken": tf_tok,
                }),
            ));
        }
        if request.method == HttpMethod::Post && request.url.ends_with("/auth/logout") {
            return Ok(json_resp(200, &json!({ "loggedOut": true })));
        }
        self.chain.send(request)
    }
}

const TEST_USER_ID: &str = "11111111-1111-4111-8111-111111111111";

#[test]
fn recover_with_seed_phrase_refuses_invalid_phrase_and_wrong_expected_fingerprint_locally() {
    let dir = TempTestDir::new("recover-invalid");
    let mut db = open_chacha_db(&dir, "db.sqlite", 0x11);
    let mut http = RecoveryTestServer::new(TEST_USER_ID);
    let clock = FixedClock(1_775_044_800_000);
    let mut rng = TestRng(11);
    let crypto = PureRustBulkCrypto;
    let mut client = SyncHttpClient::new(API_ORIGIN, &mut http, &clock).unwrap();

    let bad = recover_with_seed_phrase(
        &mut db,
        &mut client,
        &crypto,
        &mut rng,
        "too few words",
        &SeedPhraseRecoveryOptions::default(),
        NOW_ISO,
    )
    .unwrap();
    assert!(matches!(
        bad,
        SeedPhraseRecoveryOutcome::InvalidSeedPhrase { .. }
    ));
    assert_eq!(client.http().seen_paths, Vec::<String>::new());

    let wrong_fp_err = recover_with_seed_phrase(
        &mut db,
        &mut client,
        &crypto,
        &mut rng,
        VALID_TEST_PHRASE,
        &SeedPhraseRecoveryOptions {
            expected_root_fingerprint: Some(&"0".repeat(64)),
            ..SeedPhraseRecoveryOptions::default()
        },
        NOW_ISO,
    )
    .unwrap_err();
    assert!(
        wrong_fp_err.to_string().contains("active identity"),
        "unexpected error: {wrong_fp_err}"
    );
    assert_eq!(client.http().seen_paths, Vec::<String>::new());
}

#[test]
fn recover_with_seed_phrase_enrolls_device_and_rotates_on_remove_other_devices() {
    let parsed = read_seed_phrase(VALID_TEST_PHRASE).unwrap();
    let derived = derive_identity_key_pairs(&parsed.entropy).unwrap();
    assert_eq!(derived.signing_public_key.len(), 2592);
    let root = crate::auth::device_enrollment::RootKeyMaterial {
        signing_public_key: derived.signing_public_key,
        signing_secret_key: derived.signing_secret_key,
        recovery_public_key: derived.encapsulation_public_key,
        recovery_secret_key: derived.encapsulation_secret_key,
    };

    let dir1 = TempTestDir::new("recover-dev1");
    let mut db1 = open_chacha_db(&dir1, "db1.sqlite", 0x22);
    let mut http = RecoveryTestServer::new(TEST_USER_ID);
    let clock = FixedClock(1_775_044_800_000);
    let mut rng = TestRng(21);
    let _ = http.chain.seed_genesis(
        TEST_USER_ID,
        &root,
        &mut rng,
        Some("Genesis Desktop"),
        None,
        NOW_ISO,
    );
    let crypto = PureRustBulkCrypto;

    let dev1_id = {
        let mut client = SyncHttpClient::new(API_ORIGIN, &mut http, &clock).unwrap();
        let outcome = recover_with_seed_phrase(
            &mut db1,
            &mut client,
            &crypto,
            &mut rng,
            VALID_TEST_PHRASE,
            &SeedPhraseRecoveryOptions {
                label: Some("Laptop 1"),
                ..SeedPhraseRecoveryOptions::default()
            },
            NOW_ISO,
        )
        .unwrap();
        let SeedPhraseRecoveryOutcome::Recovered(rec) = outcome else {
            panic!("expected Recovered");
        };
        assert_eq!(rec.authenticated.session.user_id, TEST_USER_ID);
        assert_eq!(rec.chain_version, 2);
        assert_eq!(rec.key_epoch, 1);
        assert_eq!(rec.removed_device_count, 0);
        assert_eq!(rec.enrollment.status, DeviceEnrollmentStatus::Enrolled);
        assert!(
            get_trusted_user_identity_pin(&mut db1, API_ORIGIN, TEST_USER_ID)
                .unwrap()
                .is_some()
        );
        assert!(
            get_user_device_enrollment(&mut db1, API_ORIGIN, TEST_USER_ID)
                .unwrap()
                .is_some()
        );
        rec.enrollment.device_id
    };

    // Second fresh install recovers with remove_other_devices: true -> revokes dev1, opens epoch 2, marks pending personal-org rotation.
    let dir2 = TempTestDir::new("recover-dev2");
    let mut db2 = open_chacha_db(&dir2, "db2.sqlite", 0x33);
    let mut rng2 = TestRng(99);
    let mut client2 = SyncHttpClient::new(API_ORIGIN, &mut http, &clock).unwrap();
    let outcome2 = recover_with_seed_phrase(
        &mut db2,
        &mut client2,
        &crypto,
        &mut rng2,
        VALID_TEST_PHRASE,
        &SeedPhraseRecoveryOptions {
            label: Some("Phone 2"),
            remove_other_devices: true,
            ..SeedPhraseRecoveryOptions::default()
        },
        NOW_ISO,
    )
    .unwrap();
    let SeedPhraseRecoveryOutcome::Recovered(rec2) = outcome2 else {
        panic!("expected second Recovered");
    };
    assert_ne!(rec2.enrollment.device_id, dev1_id);
    assert_eq!(rec2.chain_version, 3);
    assert_eq!(rec2.key_epoch, 2);
    assert_eq!(rec2.removed_device_count, 2);
    assert_eq!(rec2.key_epoch_secrets.len(), 2);
    let pending_rot = get_pending_personal_org_rotation(&mut db2, API_ORIGIN, TEST_USER_ID)
        .unwrap()
        .expect("expected pending personal org rotation row");
    assert_eq!(pending_rot, 2);
}
