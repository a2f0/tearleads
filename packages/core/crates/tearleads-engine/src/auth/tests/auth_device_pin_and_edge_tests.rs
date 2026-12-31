#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::device_enrollments::get_pending_personal_org_rotation;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::progress::{ChainDevice, HeldSigningKey, UserDeviceChain};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use super::auth_device_enrollment_tests::{StatefulDeviceChainHttp, gen_root_keys};
use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, EnrollUserDeviceInput, RootKeyMaterial, enroll_user_device,
    fetch_optional_verified_device_chain, self_pin_root_identity,
};
use crate::auth::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, DevicePublicKeys, DeviceStateSigner,
    PreviousChainContext, author_user_device_state, generate_user_device_keys,
};
use crate::auth::device_management::{
    DeviceMutationActor, RemoveUserDeviceInput, remove_user_device,
};
use crate::auth::device_pairing::{
    DevicePairingPollOutcome, InitiatorPairingState, poll_device_pairing, start_device_pairing,
};
use crate::auth::fetch_optional_verified_device_chain_unpersisted;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::device_chain::USER_DEVICE_CHAIN_PAGE_LIMIT;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const ORIGIN: &str = "https://api.tearleads.test";
const NOW: &str = "2026-06-01T00:00:00.000Z";

fn pin_root(db: &mut impl tearleads_client::ports::StoragePort, uid: &str, root: &RootKeyMaterial) {
    self_pin_root_identity(
        db,
        ORIGIN,
        uid,
        &root.signing_public_key,
        &root.recovery_public_key,
        NOW,
    )
    .unwrap();
}

fn fetch_chain<H: HttpPort>(
    db: &mut impl tearleads_client::ports::StoragePort,
    client: &mut SyncHttpClient<'_, H, FixedClock>,
    uid: &str,
    root: &RootKeyMaterial,
) -> Result<Option<crate::auth::device_enrollment::VerifiedDeviceChainSnapshot>, SyncError> {
    fetch_optional_verified_device_chain(
        db,
        client,
        uid,
        &root.signing_public_key,
        &root.recovery_public_key,
        NOW,
    )
}

fn make_session(user_id: &str) -> SessionContext {
    SessionContext {
        user_id: user_id.to_owned(),
        token: "tok-pin-edge".to_owned(),
        issued_at_ms: 1_765_000_000_000,
        login_ws_ticket: None,
    }
}

fn author_genesis(
    rng: &mut TestRng,
    uid: &str,
    root: &RootKeyMaterial,
    secret: &[u8; 32],
) -> (
    crate::auth::device_keys::AuthoredDeviceStateBundle,
    crate::auth::device_keys::GeneratedDeviceKeys,
) {
    let dev = generate_user_device_keys(rng).unwrap();
    let add = AuthoredDeviceSpec {
        device_id: &dev.device_id,
        signing_public_key: &dev.signing_public_key,
        encapsulation_public_key: &dev.encapsulation_public_key,
        label: Some("Primary"),
        descriptor: None,
    };
    let empty_labels = StringMap::new();
    let bundle = author_user_device_state(
        &PureRustBulkCrypto,
        rng,
        &AuthorDeviceStateInput {
            user_id: uid,
            root_signing_public_key: &root.signing_public_key,
            root_recovery_public_key: &root.recovery_public_key,
            previous: None,
            add_devices: &[add],
            remove_device_ids: &[],
            update_device_labels: &empty_labels,
            update_device_descriptors: &StringMap::new(),
            key_epoch_secrets: &[*secret],
            signer: DeviceStateSigner::Root {
                signing_secret_key: &root.signing_secret_key,
            },
            signed_at: NOW,
        },
    )
    .unwrap();
    (bundle, dev)
}

#[test]
fn device_chain_fetch_refuses_unpinned_root_identity() {
    let dir = TempTestDir::new("auth-unpinned-root");
    let (mut db, mut rng, clock) = (
        open_chacha_db(&dir, "unpinned.db", 0x81),
        TestRng(81),
        FixedClock(1_765_000_000_000),
    );
    let uid = "10101010-1010-4010-8010-101010101010";
    let root = gen_root_keys(&mut rng);
    let (genesis, _) = author_genesis(&mut rng, uid, &root, &[0x11; 32]);
    let mut http = ScriptedHttp::new(vec![json_resp(
        200,
        &json!({
            "head": { "userId": uid, "version": 1, "stateHash": genesis.state_hash },
            "links": [genesis.bundle_json["link"].clone()],
        }),
    )]);
    let mut client = SyncHttpClient::new(ORIGIN, &mut http, &clock).unwrap();
    client.set_session(make_session(uid)).unwrap();

    let err = fetch_chain(&mut db, &mut client, uid, &root).unwrap_err();
    assert!(
        matches!(&err, SyncError::Protocol(msg) if msg.contains("not pinned")),
        "expected unpinned root identity Protocol error, got {err:?}"
    );
    assert_eq!(
        http.seen.len(),
        0,
        "unpinned chain fetch must fail closed before issuing HTTP requests"
    );
}

#[test]
fn device_chain_fetch_refuses_mismatched_root_identity_pin() {
    let dir = TempTestDir::new("auth-mismatched-root");
    let (mut db, mut rng, clock) = (
        open_chacha_db(&dir, "mismatch.db", 0x82),
        TestRng(82),
        FixedClock(1_765_000_000_000),
    );
    let uid = "20202020-2020-4020-8020-202020202020";
    let (root_a, root_b) = (gen_root_keys(&mut rng), gen_root_keys(&mut rng));
    let (genesis_a, _) = author_genesis(&mut rng, uid, &root_a, &[0x22; 32]);
    let (genesis_b, _) = author_genesis(&mut rng, uid, &root_b, &[0x33; 32]);

    pin_root(&mut db, uid, &root_a);
    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({
                "head": { "userId": uid, "version": 1, "stateHash": genesis_a.state_hash },
                "links": [genesis_a.bundle_json["link"].clone()],
            }),
        ),
        json_resp(
            200,
            &json!({
                "head": { "userId": uid, "version": 1, "stateHash": genesis_b.state_hash },
                "links": [genesis_b.bundle_json["link"].clone()],
            }),
        ),
    ]);
    let mut client = SyncHttpClient::new(ORIGIN, &mut http, &clock).unwrap();
    client.set_session(make_session(uid)).unwrap();
    let snap = fetch_chain(&mut db, &mut client, uid, &root_a)
        .unwrap()
        .unwrap();
    assert_eq!(snap.checkpoint.version, 1);

    // Alternate root keys must fail closed with EquivocationDetected rather
    // than silently resetting rollback protection against an empty checkpoint.
    let err = fetch_chain(&mut db, &mut client, uid, &root_b).unwrap_err();
    assert!(matches!(
        err,
        SyncError::Repo(RepoError::EquivocationDetected(_))
    ));
    let err_pair = fetch_optional_verified_device_chain_unpersisted(
        &mut db,
        &mut client,
        uid,
        &root_b.signing_public_key,
        &root_b.recovery_public_key,
        NOW,
    )
    .unwrap_err();
    assert!(matches!(
        err_pair,
        SyncError::Repo(RepoError::EquivocationDetected(_))
    ));
}

#[test]
fn device_chain_fetch_verifies_signatures_before_structural_error() {
    let dir = TempTestDir::new("auth-sig-order");
    let (mut db, mut rng, clock) = (
        open_chacha_db(&dir, "sig-order.db", 0x83),
        TestRng(83),
        FixedClock(1_765_000_000_000),
    );
    let uid = "30303030-3030-4030-8030-303030303030";
    let root = gen_root_keys(&mut rng);
    pin_root(&mut db, uid, &root);
    let (genesis, _) = author_genesis(&mut rng, uid, &root, &[0x44; 32]);
    let mut forged_link1 = genesis.bundle_json["link"].clone();
    forged_link1["state"]["signature"] = json!(encode_canonical_base64(&vec![0x55_u8; 4627]));
    let malformed_link2 = json!({ "state": { "version": 2 }, "unexpected": true });

    let mut http = ScriptedHttp::new(vec![json_resp(
        200,
        &json!({ "head": Value::Null, "links": [forged_link1, malformed_link2] }),
    )]);
    let mut client = SyncHttpClient::new(ORIGIN, &mut http, &clock).unwrap();
    client.set_session(make_session(uid)).unwrap();
    let err = fetch_chain(&mut db, &mut client, uid, &root).unwrap_err();
    assert!(
        matches!(
            &err,
            SyncError::Keying(r)
                if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::SignatureMismatch)
        ),
        "expected link 1 ML-DSA SignatureMismatch before link 2 structural error, got {err:?}"
    );
}

fn build_multi_link_chain(
    rng: &mut TestRng,
    uid: &str,
    root: &RootKeyMaterial,
    total_links: usize,
) -> (Vec<Value>, String) {
    let secret = [0x55_u8; 32];
    let (mut prev, dev) = author_genesis(rng, uid, root, &secret);
    let mut links = Vec::with_capacity(total_links);
    links.push(prev.bundle_json["link"].clone());
    let mut pub_keys = StringMap::new();
    pub_keys.insert(
        dev.device_id.clone(),
        DevicePublicKeys {
            signing_public_key: dev.signing_public_key.clone(),
            encapsulation_public_key: dev.encapsulation_public_key.clone(),
        },
    );
    let mut chain = UserDeviceChain {
        user_id: uid.to_owned(),
        root_signing_key_fingerprint: prev.head_state.root_signing_key_fingerprint.clone(),
        root_recovery_key_fingerprint: prev.head_state.root_recovery_key_fingerprint.clone(),
        head_version: 1.0,
        head_key_epoch: 1.0,
        head_user_encryption_key_fingerprint: prev
            .head_state
            .user_encryption_key_fingerprint
            .clone(),
        head_state_hash: Some(prev.state_hash.clone()),
        devices: vec![ChainDevice {
            device_id: dev.device_id.clone(),
            signing_key_fingerprint: prev.head_state.devices[0].signing_key_fingerprint.clone(),
            encapsulation_key_fingerprint: prev.head_state.devices[0]
                .encapsulation_key_fingerprint
                .clone(),
            added_at: prev.head_state.devices[0].added_at.clone(),
            active: true,
            signing_public_key: HeldSigningKey::Bytes(dev.signing_public_key.clone()),
        }],
        key_epoch_fingerprints: vec![prev.head_state.user_encryption_key_fingerprint.clone()],
    };
    for ver in 2..=total_links {
        let mut updates = StringMap::new();
        updates.insert(dev.device_id.clone(), Some(format!("D-{ver}")));
        let next = author_user_device_state(
            &PureRustBulkCrypto,
            rng,
            &AuthorDeviceStateInput {
                user_id: uid,
                root_signing_public_key: &root.signing_public_key,
                root_recovery_public_key: &root.recovery_public_key,
                previous: Some(PreviousChainContext {
                    chain: &chain,
                    head_state: &prev.head_state,
                    device_public_keys: &pub_keys,
                }),
                add_devices: &[],
                remove_device_ids: &[],
                update_device_labels: &updates,
                update_device_descriptors: &StringMap::new(),
                key_epoch_secrets: &[secret],
                signer: DeviceStateSigner::Device {
                    device_id: &dev.device_id,
                    signing_secret_key: &dev.signing_secret_key,
                },
                signed_at: NOW,
            },
        )
        .unwrap();
        chain.head_version = f64::from(next.version);
        chain.head_state_hash = Some(next.state_hash.clone());
        links.push(next.bundle_json["link"].clone());
        prev = next;
    }
    (links, prev.state_hash)
}

#[test]
fn device_chain_fetch_paginates_across_multiple_after_version_pages() {
    let dir = TempTestDir::new("auth-chain-paging");
    let (mut db, mut rng, clock) = (
        open_chacha_db(&dir, "paging.db", 0x84),
        TestRng(84),
        FixedClock(1_765_000_000_000),
    );
    let uid = "40404040-4040-4040-8040-404040404040";
    let root = gen_root_keys(&mut rng);
    pin_root(&mut db, uid, &root);
    let total_links = USER_DEVICE_CHAIN_PAGE_LIMIT + 2;
    let (links, head_hash) = build_multi_link_chain(&mut rng, uid, &root, total_links);

    let head = json!({ "userId": uid, "version": total_links, "stateHash": head_hash });
    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({ "head": head, "links": links[..USER_DEVICE_CHAIN_PAGE_LIMIT] }),
        ),
        json_resp(
            200,
            &json!({ "head": head, "links": links[USER_DEVICE_CHAIN_PAGE_LIMIT..] }),
        ),
    ]);
    let mut client = SyncHttpClient::new(ORIGIN, &mut http, &clock).unwrap();
    client.set_session(make_session(uid)).unwrap();
    let snap = fetch_chain(&mut db, &mut client, uid, &root)
        .unwrap()
        .unwrap();
    assert_eq!(snap.checkpoint.version, i64::try_from(total_links).unwrap());
    assert_eq!(snap.state_hashes.len(), total_links);
    assert_eq!(http.seen.len(), 2);
    assert!(
        http.seen[0]
            .url
            .ends_with(&format!("/auth/device-states/{uid}"))
    );
    assert!(http.seen[1].url.ends_with(&format!(
        "/auth/device-states/{uid}?afterVersion={USER_DEVICE_CHAIN_PAGE_LIMIT}"
    )));
}

struct FailPutWith500Http {
    inner: StatefulDeviceChainHttp,
    fail_put: bool,
}

impl HttpPort for FailPutWith500Http {
    fn send(&mut self, req: &HttpRequest) -> Result<HttpResponse, PortError> {
        if self.fail_put && req.method == HttpMethod::Put && req.url.ends_with("/auth/device-state")
        {
            return Ok(json_resp(500, &json!({ "error": "upstream timeout" })));
        }
        self.inner.send(req)
    }
}

#[test]
fn device_removal_preserves_pending_org_rotation_marker_on_non_conflict_failure() {
    let dir = TempTestDir::new("auth-remove-fail-marker");
    let (mut db1, mut db2, mut rng, clock) = (
        open_chacha_db(&dir, "d1.db", 0x85),
        open_chacha_db(&dir, "d2.db", 0x86),
        TestRng(85),
        FixedClock(1_765_000_000_000),
    );
    let uid = "50505050-5050-4050-8050-505050505050";
    let root = gen_root_keys(&mut rng);
    let mut http = FailPutWith500Http {
        inner: StatefulDeviceChainHttp::new(),
        fail_put: false,
    };

    let _ = http.inner.seed_genesis_for_db(
        &mut db1,
        ORIGIN,
        &mut rng,
        &EnrollUserDeviceInput {
            user_id: uid,
            root_keys: &root,
            label: Some("D1"),
            descriptor: None,
            now_iso: NOW,
        },
    );
    let dev2_id = {
        let mut c2 = SyncHttpClient::new(ORIGIN, &mut http, &clock).unwrap();
        c2.set_session(make_session(uid)).unwrap();
        match enroll_user_device(
            &mut db2,
            &mut c2,
            &PureRustBulkCrypto,
            &mut rng,
            &EnrollUserDeviceInput {
                user_id: uid,
                root_keys: &root,
                label: Some("D2"),
                descriptor: None,
                now_iso: NOW,
            },
        )
        .unwrap()
        {
            DeviceEnrollmentOutcome::Enrolled { enrollment, .. } => enrollment.device_id,
            DeviceEnrollmentOutcome::Removed { .. } => panic!("expected Enrolled"),
        }
    };

    http.fail_put = true;
    let mut c1 = SyncHttpClient::new(ORIGIN, &mut http, &clock).unwrap();
    c1.set_session(make_session(uid)).unwrap();
    let err = remove_user_device(
        &mut db1,
        &mut c1,
        &PureRustBulkCrypto,
        &mut rng,
        &RemoveUserDeviceInput {
            user_id: uid,
            root_signing_public_key: &root.signing_public_key,
            root_recovery_public_key: &root.recovery_public_key,
            actor: DeviceMutationActor::Root(&root),
            target_device_id: &dev2_id,
            now_iso: NOW,
        },
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::HttpStatus(http) if http.status == 500));
    assert_eq!(
        get_pending_personal_org_rotation(&mut db1, ORIGIN, uid).unwrap(),
        Some(2)
    );
}

#[test]
fn poll_device_pairing_handles_404_expired_and_rejects_unexpected_status_values() {
    let mut rng = TestRng(87);
    let pid1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let pid2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let tok = "cc".repeat(32);
    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({ "pairingId": pid1, "statusToken": tok, "expiresAt": NOW }),
        ),
        json_resp(404, &json!({ "error": "Pairing expired" })),
        json_resp(
            200,
            &json!({ "pairingId": pid2, "statusToken": tok, "expiresAt": NOW }),
        ),
        json_resp(
            200,
            &json!({ "pairingId": pid2, "status": "cancelled", "expiresAt": NOW }),
        ),
        json_resp(
            200,
            &json!({ "pairingId": pid2, "status": "expired", "expiresAt": NOW }),
        ),
    ]);

    let mut s1 =
        start_device_pairing(ORIGIN, &mut http, &PureRustBulkCrypto, &mut rng, None).unwrap();
    assert_eq!(
        poll_device_pairing(ORIGIN, &mut http, &mut s1).unwrap(),
        DevicePairingPollOutcome::Expired
    );
    assert_eq!(s1.state, InitiatorPairingState::Expired);
    let seen_after_404 = http.seen.len();
    assert_eq!(
        poll_device_pairing(ORIGIN, &mut http, &mut s1).unwrap(),
        DevicePairingPollOutcome::Expired
    );
    assert_eq!(http.seen.len(), seen_after_404);

    let mut s2 =
        start_device_pairing(ORIGIN, &mut http, &PureRustBulkCrypto, &mut rng, None).unwrap();
    for expected in ["cancelled", "expired"] {
        let err = poll_device_pairing(ORIGIN, &mut http, &mut s2).unwrap_err();
        assert!(matches!(&err, SyncError::Protocol(msg) if msg.contains(expected)));
        assert_eq!(s2.state, InitiatorPairingState::Pending);
    }
}
