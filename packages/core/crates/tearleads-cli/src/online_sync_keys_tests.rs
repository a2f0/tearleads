//! Unit and security tests for canonical `device:<uuid>:<state_hash>` signer
//! key resolution, historical device-chain activity windows, and mid-session
//! chain refreshes in [`crate::online_sync_keys`].

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::envelopes::{
    normalize_user_key_envelopes, user_key_envelopes_hash,
};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::limits::USER_DEVICE_STATE_SUITE;
use tearleads_core::keying::{JsValue, KeyingRefusal, read_artifact};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_sign, ml_kem1024_keygen};
use tearleads_core::transparency::{UnsignedRootIdentityPop, sign_root_identity_pop};
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
use tearleads_engine::sync::{SyncError, artifact_from_json, hex_lower};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeClock;
use tearleads_host::targets::TargetName;

use crate::error::CliError;
use crate::online_sync_keys::CliSyncSession;

pub(crate) const TEST_ORIGIN: &str = "https://api.example.test";
pub(crate) const NOW_ISO: &str = "2026-04-07T00:05:00.000Z";
pub(crate) const PEER_UID: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
pub(crate) const D1_ID: &str = "11111111-1111-4111-8111-111111111111";
pub(crate) const D2_ID: &str = "22222222-2222-4222-8222-222222222222";
const TEST_ORG_ID: &str = "org-keys-test";

pub(crate) struct ScriptedHttp {
    pub(crate) routes: BTreeMap<String, (u16, Value)>,
    pub(crate) policy_gets: usize,
    pub(crate) identity_gets: usize,
    pub(crate) device_state_gets: usize,
}

impl ScriptedHttp {
    pub(crate) fn ok_routes(routes: BTreeMap<String, Value>) -> Self {
        Self {
            routes: routes.into_iter().map(|(k, v)| (k, (200, v))).collect(),
            policy_gets: 0,
            identity_gets: 0,
            device_state_gets: 0,
        }
    }
}

impl HttpPort for ScriptedHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let path = request
            .url
            .strip_prefix(TEST_ORIGIN)
            .unwrap_or(&request.url);
        let path_no_q = path.split('?').next().unwrap_or(path);
        if path_no_q.ends_with("/policy") {
            self.policy_gets += 1;
        }
        if path_no_q.starts_with("/auth/user-identity/") {
            self.identity_gets += 1;
        }
        if path_no_q.starts_with("/auth/device-states/") {
            self.device_state_gets += 1;
        }
        let (status, body) = self
            .routes
            .get(path_no_q)
            .ok_or_else(|| PortError::Io(format!("unexpected route {path_no_q}")))?;
        Ok(HttpResponse {
            status: *status,
            headers: Vec::new(),
            body: serde_json::to_vec(body).unwrap(),
        })
    }
}

pub(crate) struct ThreeStepChainFixture {
    pub(crate) root_pk: Vec<u8>,
    pub(crate) root_fp: String,
    pub(crate) identity_bundle_fp: String,
    pub(crate) d1_pk: Vec<u8>,
    pub(crate) d1_sk: Vec<u8>,
    pub(crate) d1_fp: String,
    pub(crate) d2_pk: Vec<u8>,
    pub(crate) d2_sk: Vec<u8>,
    pub(crate) d2_fp: String,
    pub(crate) hashes: [String; 3],
    pub(crate) identity_resp: Value,
    pub(crate) device_states_v1_resp: Value,
    pub(crate) device_states_v2_resp: Value,
    pub(crate) device_states_resp: Value,
}

impl ThreeStepChainFixture {
    pub(crate) fn signer(&self, dev_id: &str, version_idx: usize) -> String {
        device_signer_name(dev_id, &self.hashes[version_idx]).unwrap()
    }
}

fn sign_device_state(mut unsigned: Value, sk: &[u8]) -> (Value, String) {
    let art = artifact_from_json(&unsigned).unwrap();
    let (sign_bytes, hash_hex) = read_artifact(Some(&art), "state", |v| {
        let st = UserDeviceState::normalize(v)?;
        Ok::<_, KeyingRefusal>((st.signing_bytes()?, hex_lower(&st.hash()?)))
    })
    .unwrap()
    .unwrap();
    let sig = ml_dsa87_sign(&sign_bytes, sk, &[], &[], true).unwrap();
    let _ = unsigned
        .as_object_mut()
        .unwrap()
        .insert("signature".to_owned(), json!(encode_canonical_base64(&sig)));
    (unsigned, hash_hex)
}

pub(crate) fn hash_root(
    val: &Value,
    label: &str,
    f: impl for<'t> FnOnce(JsValue<'t>) -> Result<[u8; 32], KeyingRefusal>,
) -> String {
    let art = artifact_from_json(val).unwrap();
    hex_lower(&read_artifact(Some(&art), label, f).unwrap().unwrap())
}

pub(crate) fn build_three_step_chain(seed: u8) -> ThreeStepChainFixture {
    let (root_pub, root_priv) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    let (root_kem_pub, _) = ml_kem1024_keygen(&[seed.wrapping_add(1); 64]).unwrap();
    let (first_pub, first_priv) = ml_dsa87_keygen(&[seed.wrapping_add(2); 32]).unwrap();
    let (first_kem_pub, _) = ml_kem1024_keygen(&[seed.wrapping_add(3); 64]).unwrap();
    let (second_pub, second_priv) = ml_dsa87_keygen(&[seed.wrapping_add(4); 32]).unwrap();
    let (second_kem_pub, _) = ml_kem1024_keygen(&[seed.wrapping_add(5); 64]).unwrap();
    let (epoch1_enc_pub, _) = ml_kem1024_keygen(&[seed.wrapping_add(6); 64]).unwrap();
    let (epoch2_enc_pub, _) = ml_kem1024_keygen(&[seed.wrapping_add(7); 64]).unwrap();

    let root_fp = hex_lower(&sha256_bytes(&root_pub));
    let root_rec_fp = hex_lower(&sha256_bytes(&root_kem_pub));
    let identity_bundle_fp =
        user_identity_bundle_fingerprint(TEST_ORIGIN, PEER_UID, &root_pub, &root_kem_pub);
    let first_fp = hex_lower(&sha256_bytes(&first_pub));
    let first_kem_fp = hex_lower(&sha256_bytes(&first_kem_pub));
    let second_fp = hex_lower(&sha256_bytes(&second_pub));
    let second_kem_fp = hex_lower(&sha256_bytes(&second_kem_pub));
    let epoch1_enc_fp = hex_lower(&sha256_bytes(&epoch1_enc_pub));
    let epoch2_enc_fp = hex_lower(&sha256_bytes(&epoch2_enc_pub));
    let envs_val = json!([{
        "recipientKind": "recovery", "deviceId": Value::Null,
        "recipientKeyFingerprint": root_rec_fp,
        "kemCipherText": encode_canonical_base64(&[0x11_u8; 1568]),
        "wrappedKey": encode_canonical_base64(&[0x22_u8; 48]),
    }]);
    let envs_hash = hash_root(&envs_val, "envelopes", |v| {
        user_key_envelopes_hash(&normalize_user_key_envelopes(v)?)
    });

    let dev_entry = |id: &str, sfp: &str, kfp: &str, at: &str| {
        json!({
            "deviceId": id, "signingKeyFingerprint": sfp, "encapsulationKeyFingerprint": kfp,
            "addedAt": at, "encryptedLabel": Value::Null, "encryptedDescriptor": Value::Null,
        })
    };
    let d1_entry = dev_entry(D1_ID, &first_fp, &first_kem_fp, "2026-04-07T00:00:00.000Z");
    let d2_entry = dev_entry(
        D2_ID,
        &second_fp,
        &second_kem_fp,
        "2026-04-07T00:01:00.000Z",
    );
    let mk_st = |ver: u64, prev: Value, ep: u64, enc_fp: &str, kr: Value, devs: Value, at: &str| {
        sign_device_state(
            json!({
                "suite": USER_DEVICE_STATE_SUITE, "userId": PEER_UID,
                "version": ver, "prevStateHash": prev, "keyEpoch": ep,
                "rootSigningKeyFingerprint": root_fp, "rootRecoveryKeyFingerprint": root_rec_fp,
                "userEncryptionKeyFingerprint": enc_fp, "devices": devs,
                "keyEnvelopesHash": envs_hash, "sealedUserKeyringHash": kr,
                "signedAt": at, "signerKind": "root",
                "signerDeviceId": Value::Null, "signerKeyFingerprint": root_fp,
            }),
            &root_priv,
        )
    };
    let (st1, h1) = mk_st(
        1,
        Value::Null,
        1,
        &epoch1_enc_fp,
        Value::Null,
        json!([d1_entry]),
        "2026-04-07T00:00:00.000Z",
    );
    let (st2, h2) = mk_st(
        2,
        json!(h1),
        1,
        &epoch1_enc_fp,
        Value::Null,
        json!([d1_entry, d2_entry]),
        "2026-04-07T00:01:00.000Z",
    );
    let (st3, h3) = mk_st(
        3,
        json!(h2),
        2,
        &epoch2_enc_fp,
        json!("e".repeat(64)),
        json!([d2_entry]),
        "2026-04-07T00:02:00.000Z",
    );
    let b64 = encode_canonical_base64;
    let added = |id: &str, spk: &[u8], kpk: &[u8]| json!([{ "deviceId": id, "signingPublicKey": b64(spk), "encapsulationPublicKey": b64(kpk) }]);
    let link1 = json!({
        "state": st1, "addedDeviceKeys": added(D1_ID, &first_pub, &first_kem_pub),
        "userEncryptionPublicKey": b64(&epoch1_enc_pub),
    });
    let link2 = json!({
        "state": st2, "addedDeviceKeys": added(D2_ID, &second_pub, &second_kem_pub),
        "userEncryptionPublicKey": Value::Null,
    });
    let link3 = json!({
        "state": st3, "addedDeviceKeys": [], "userEncryptionPublicKey": b64(&epoch2_enc_pub),
    });
    let device_states_v1_resp =
        json!({ "head": { "version": 1, "stateHash": h1 }, "links": [link1] });
    let device_states_v2_resp =
        json!({ "head": { "version": 2, "stateHash": h2 }, "links": [link1, link2] });
    let device_states_resp =
        json!({ "head": { "version": 3, "stateHash": h3 }, "links": [link1, link2, link3] });
    let pop = UnsignedRootIdentityPop::from_root_keys(
        PEER_UID,
        TEST_ORIGIN,
        &root_pub,
        &root_kem_pub,
        "2026-04-07T00:00:00.000Z",
    )
    .and_then(|u| sign_root_identity_pop(u, &root_priv, &[], true))
    .and_then(|s| s.to_canonical_json())
    .unwrap();
    let identity_resp = json!({
        "userId": PEER_UID, "formatVersion": 1, "signingSuite": "ML-DSA-87",
        "signingPublicKey": b64(&root_pub), "signingKeyFingerprint": root_fp,
        "encapsulationSuite": "ML-KEM-1024", "encapsulationPublicKey": b64(&root_kem_pub),
        "encapsulationKeyFingerprint": root_rec_fp,
        "rootIdentityPop": serde_json::from_str::<Value>(&pop).unwrap(),
    });

    ThreeStepChainFixture {
        root_pk: root_pub,
        root_fp,
        identity_bundle_fp,
        d1_pk: first_pub,
        d1_sk: first_priv,
        d1_fp: first_fp,
        d2_pk: second_pub,
        d2_sk: second_priv,
        d2_fp: second_fp,
        hashes: [h1, h2, h3],
        identity_resp,
        device_states_v1_resp,
        device_states_v2_resp,
        device_states_resp,
    }
}

pub(crate) fn make_authed_client<'a>(
    http: &'a mut ScriptedHttp,
    clock: &'a NativeClock,
) -> SyncHttpClient<'a, ScriptedHttp, NativeClock> {
    let mut client = SyncHttpClient::new(TEST_ORIGIN, http, clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: "00000000-0000-4000-8000-000000000000".to_owned(),
            token: "tok-test".to_owned(),
            issued_at_ms: 1_775_520_000_000,
            login_ws_ticket: None,
        })
        .unwrap();
    client
}

pub(crate) fn peer_routes(fx: &ThreeStepChainFixture) -> BTreeMap<String, Value> {
    BTreeMap::from([
        (
            format!("/auth/user-identity/{PEER_UID}"),
            fx.identity_resp.clone(),
        ),
        (
            format!("/auth/device-states/{PEER_UID}"),
            fx.device_states_resp.clone(),
        ),
    ])
}

#[test]
fn resolve_signer_key_enforces_canonical_device_history_and_root_separation() {
    let fx = build_three_step_chain(0x21);
    let mut store =
        NativeAccountStore::open_ephemeral(TargetName::Development, &fx.root_fp, 1_775_520_000_000)
            .unwrap();
    let mut keys = CliSyncSession::empty_for_test();
    let mut http = ScriptedHttp::ok_routes(peer_routes(&fx));
    let clock = NativeClock;
    let mut client = make_authed_client(&mut http, &clock);

    for (did, fp, expected_pk) in [
        (fx.signer(D1_ID, 0), fx.d1_fp.as_str(), fx.d1_pk.as_slice()),
        (fx.signer(D1_ID, 1), fx.d1_fp.as_str(), fx.d1_pk.as_slice()),
        (fx.signer(D2_ID, 1), fx.d2_fp.as_str(), fx.d2_pk.as_slice()),
        (fx.signer(D2_ID, 2), fx.d2_fp.as_str(), fx.d2_pk.as_slice()),
        (
            "root".to_owned(),
            fx.root_fp.as_str(),
            fx.root_pk.as_slice(),
        ),
        (
            format!("signing-key:{}", fx.root_fp),
            fx.root_fp.as_str(),
            fx.root_pk.as_slice(),
        ),
        (
            "cli-legacy".to_owned(),
            fx.root_fp.as_str(),
            fx.root_pk.as_slice(),
        ),
    ] {
        assert_eq!(
            keys.resolve_signer_key(
                store.db_mut(),
                &mut client,
                crate::online_sync_keys::SignerKeyQuery::new(TEST_ORG_ID, PEER_UID, &did, fp),
                NOW_ISO,
            )
            .unwrap(),
            expected_pk
        );
    }

    let unknown_state = device_signer_name(D1_ID, &"f".repeat(64)).unwrap();
    for (label, device_id, fp) in [
        (
            "post-removal citation",
            fx.signer(D1_ID, 2),
            fx.d1_fp.as_str(),
        ),
        (
            "pre-enrollment citation",
            fx.signer(D2_ID, 0),
            fx.d2_fp.as_str(),
        ),
        ("unverified state hash", unknown_state, fx.d1_fp.as_str()),
        (
            "removed bare device UUID",
            D1_ID.to_owned(),
            fx.d1_fp.as_str(),
        ),
        (
            "root key spoofing device name",
            fx.signer(D1_ID, 0),
            fx.root_fp.as_str(),
        ),
    ] {
        let err = keys
            .resolve_signer_key(
                store.db_mut(),
                &mut client,
                crate::online_sync_keys::SignerKeyQuery::new(TEST_ORG_ID, PEER_UID, &device_id, fp),
                NOW_ISO,
            )
            .expect_err(&format!("{label} MUST be refused"));
        assert!(
            matches!(err, CliError::Sync(SyncError::Crypto(_))),
            "{label}: expected crypto error, got {err:?}"
        );
    }
}

#[test]
fn resolve_signer_key_refreshes_cached_chain_once_for_newly_enrolled_device_state() {
    let fx = build_three_step_chain(0x29);
    let mut store =
        NativeAccountStore::open_ephemeral(TargetName::Development, &fx.root_fp, 1_775_520_000_000)
            .unwrap();
    let mut keys = CliSyncSession::empty_for_test();
    let dev_route = format!("/auth/device-states/{PEER_UID}");
    let mut routes = BTreeMap::new();
    let _ = routes.insert(
        format!("/auth/user-identity/{PEER_UID}"),
        fx.identity_resp.clone(),
    );
    let _ = routes.insert(dev_route.clone(), fx.device_states_v1_resp.clone());
    let mut http = ScriptedHttp::ok_routes(routes);
    let clock = NativeClock;

    // 1. Initial resolution syncs v1 (`d1@h1`).
    {
        let mut client = make_authed_client(&mut http, &clock);
        assert_eq!(
            keys.resolve_signer_key(
                store.db_mut(),
                &mut client,
                crate::online_sync_keys::SignerKeyQuery::new(
                    TEST_ORG_ID,
                    PEER_UID,
                    &fx.signer(D1_ID, 0),
                    &fx.d1_fp,
                ),
                NOW_ISO,
            )
            .unwrap(),
            fx.d1_pk
        );
    }
    assert_eq!(http.device_state_gets, 1);

    // 2. Transient 503 on refresh must NOT poison the refresh slot; once the
    //    server recovers at v2, the refresh succeeds using the cached identity pin.
    let _ = http
        .routes
        .insert(dev_route.clone(), (503, json!({ "error": "unavailable" })));
    {
        let mut client = make_authed_client(&mut http, &clock);
        let err = keys
            .resolve_signer_key(
                store.db_mut(),
                &mut client,
                crate::online_sync_keys::SignerKeyQuery::new(
                    TEST_ORG_ID,
                    PEER_UID,
                    &fx.signer(D2_ID, 1),
                    &fx.d2_fp,
                ),
                NOW_ISO,
            )
            .expect_err("transient 503 must propagate");
        assert!(matches!(
            err,
            CliError::Sync(SyncError::HttpStatus(http)) if http.status == 503
        ));
    }
    let _ = http
        .routes
        .insert(dev_route, (200, fx.device_states_v2_resp.clone()));
    {
        let mut client = make_authed_client(&mut http, &clock);
        assert_eq!(
            keys.resolve_signer_key(
                store.db_mut(),
                &mut client,
                crate::online_sync_keys::SignerKeyQuery::new(
                    TEST_ORG_ID,
                    PEER_UID,
                    &fx.signer(D2_ID, 1),
                    &fx.d2_fp,
                ),
                NOW_ISO,
            )
            .unwrap(),
            fx.d2_pk
        );
    }
    assert_eq!(http.identity_gets, 1, "refresh must reuse pinned identity");
    assert_eq!(http.device_state_gets, 3);

    // 3. After one successful refresh for this user, distinct forged unknown state
    //    hashes fail closed without triggering additional chain refetches.
    for forged in [
        device_signer_name(D2_ID, &"9".repeat(64)).unwrap(),
        device_signer_name(D2_ID, &"8".repeat(64)).unwrap(),
    ] {
        let mut client = make_authed_client(&mut http, &clock);
        let err = keys
            .resolve_signer_key(
                store.db_mut(),
                &mut client,
                crate::online_sync_keys::SignerKeyQuery::new(
                    TEST_ORG_ID,
                    PEER_UID,
                    &forged,
                    &fx.d2_fp,
                ),
                NOW_ISO,
            )
            .expect_err("forged state hash MUST be refused");
        assert!(matches!(err, CliError::Sync(SyncError::Crypto(_))));
    }
    assert_eq!(http.device_state_gets, 3);
}
