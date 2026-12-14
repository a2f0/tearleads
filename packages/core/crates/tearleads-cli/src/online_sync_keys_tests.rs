//! Unit and security tests for canonical `device:<uuid>:<state_hash>` signer
//! key resolution, historical device-chain activity windows, and per-state
//! principal policy signer binding in [`crate::online_sync_keys`] and
//! [`crate::online_sync_orgs`].

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::envelopes::{
    normalize_user_key_envelopes, user_key_envelopes_hash,
};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::limits::USER_DEVICE_STATE_SUITE;
use tearleads_core::keying::principal::{
    PrincipalState, principal_container_grant_root, principal_member_envelopes_root,
    principal_membership_root, principal_projection_root, principal_state_payload_ciphertext_hash,
};
use tearleads_core::keying::{JsValue, KeyingRefusal, read_artifact};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_sign, ml_kem1024_keygen};
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
use tearleads_engine::sync::{SyncError, artifact_from_json, hex_lower};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeClock;
use tearleads_host::targets::TargetName;

use crate::error::CliError;
use crate::online_sync_keys::SyncKeyContext;
use crate::online_sync_orgs::sync_principal_and_unwrap;

const TEST_ORIGIN: &str = "https://api.example.test";
const NOW_ISO: &str = "2026-04-07T00:05:00.000Z";
const PEER_UID: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const D1_ID: &str = "11111111-1111-4111-8111-111111111111";
const D2_ID: &str = "22222222-2222-4222-8222-222222222222";
const ORG_ID: &str = "org-device-policy";

struct ScriptedHttp {
    routes: BTreeMap<String, Value>,
    policy_gets: usize,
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
        let body = self
            .routes
            .get(path_no_q)
            .ok_or_else(|| PortError::Io(format!("unexpected route {path_no_q}")))?;
        Ok(HttpResponse {
            status: 200,
            headers: Vec::new(),
            body: serde_json::to_vec(body).unwrap(),
        })
    }
}

struct ThreeStepChainFixture {
    root_pk: Vec<u8>,
    root_fp: String,
    d1_pk: Vec<u8>,
    d1_sk: Vec<u8>,
    d1_fp: String,
    d2_pk: Vec<u8>,
    d2_sk: Vec<u8>,
    d2_fp: String,
    hashes: [String; 3],
    identity_resp: Value,
    device_states_resp: Value,
}

impl ThreeStepChainFixture {
    fn signer(&self, dev_id: &str, version_idx: usize) -> String {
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

fn hash_root(
    val: &Value,
    label: &str,
    f: impl for<'t> FnOnce(JsValue<'t>) -> Result<[u8; 32], KeyingRefusal>,
) -> String {
    let art = artifact_from_json(val).unwrap();
    hex_lower(&read_artifact(Some(&art), label, f).unwrap().unwrap())
}

fn build_three_step_chain(seed: u8) -> ThreeStepChainFixture {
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
    let t1 = "2026-04-07T00:00:00.000Z";
    let t2 = "2026-04-07T00:01:00.000Z";
    let t3 = "2026-04-07T00:02:00.000Z";
    let (st1, h1) = mk_st(
        1,
        Value::Null,
        1,
        &epoch1_enc_fp,
        Value::Null,
        json!([d1_entry]),
        t1,
    );
    let (st2, h2) = mk_st(
        2,
        json!(h1),
        1,
        &epoch1_enc_fp,
        Value::Null,
        json!([d1_entry, d2_entry]),
        t2,
    );
    let (st3, h3) = mk_st(
        3,
        json!(h2),
        2,
        &epoch2_enc_fp,
        json!("e".repeat(64)),
        json!([d2_entry]),
        t3,
    );
    let b64 = encode_canonical_base64;
    let added = |id: &str, spk: &[u8], kpk: &[u8]| json!([{ "deviceId": id, "signingPublicKey": b64(spk), "encapsulationPublicKey": b64(kpk) }]);
    let device_states_resp = json!({
        "head": { "version": 3, "stateHash": h3 },
        "links": [
            { "state": st1, "addedDeviceKeys": added(D1_ID, &first_pub, &first_kem_pub), "userEncryptionPublicKey": b64(&epoch1_enc_pub) },
            { "state": st2, "addedDeviceKeys": added(D2_ID, &second_pub, &second_kem_pub), "userEncryptionPublicKey": Value::Null },
            { "state": st3, "addedDeviceKeys": [], "userEncryptionPublicKey": b64(&epoch2_enc_pub) },
        ],
    });
    let identity_resp = json!({
        "userId": PEER_UID, "formatVersion": 1, "signingSuite": "ML-DSA-87",
        "signingPublicKey": b64(&root_pub), "signingKeyFingerprint": root_fp,
        "encapsulationSuite": "ML-KEM-1024", "encapsulationPublicKey": b64(&root_kem_pub),
        "encapsulationKeyFingerprint": root_rec_fp,
    });

    ThreeStepChainFixture {
        root_pk: root_pub,
        root_fp,
        d1_pk: first_pub,
        d1_sk: first_priv,
        d1_fp: first_fp,
        d2_pk: second_pub,
        d2_sk: second_priv,
        d2_fp: second_fp,
        hashes: [h1, h2, h3],
        identity_resp,
        device_states_resp,
    }
}

fn sign_policy_bundle(
    version: u64,
    prev: Option<(&str, &Value)>,
    signer_device_id: &str,
    signer_keys: (&[u8], &[u8]),
    principal_kem_pub: &[u8],
) -> (Value, Value, String) {
    let signer_fp = hex_lower(&sha256_bytes(signer_keys.0));
    let key_fp = hex_lower(&sha256_bytes(principal_kem_pub));
    let projection = json!([{
        "userId": PEER_UID, "role": "admin", "identityBundleFingerprint": "a".repeat(64),
    }]);
    let grants = json!([]);
    let envelopes = json!([{
        "userId": PEER_UID, "userKeyEpoch": 1,
        "userDeviceStateHash": "b".repeat(64), "memberKeyFingerprint": "c".repeat(64),
        "kemCipherText": encode_canonical_base64(&[0x01_u8; 1568]),
        "wrappedKey": encode_canonical_base64(&[0x02_u8; 3184]),
    }]);
    let payload_ct = format!("org-policy-payload-v{version}");
    let mut state = json!({
        "principalType": "organization", "principalId": ORG_ID,
        "version": version, "prevStateHash": prev.map(|(h, _)| h),
        "keyEpoch": version,
        "encapsulationPublicKey": encode_canonical_base64(principal_kem_pub),
        "keyFingerprint": key_fp, "membershipMode": "projection",
        "membershipRoot": hash_root(&projection, "m", principal_membership_root),
        "memberEnvelopesRoot": hash_root(&envelopes, "e", principal_member_envelopes_root),
        "projectionRoot": hash_root(&projection, "p", principal_projection_root),
        "grantRoot": hash_root(&grants, "g", principal_container_grant_root),
        "payloadCiphertextHash": hex_lower(&principal_state_payload_ciphertext_hash(&payload_ct)),
        "memberCount": 1, "grantCount": 0, "externalAuthority": Value::Null,
        "signedAt": NOW_ISO, "signerDeviceId": signer_device_id,
        "signerUserId": PEER_UID, "signerUserKeyFingerprint": signer_fp,
    });
    let st_art = artifact_from_json(&state).unwrap();
    let (frame, state_hash) = read_artifact(Some(&st_art), "state", |v| {
        let st = PrincipalState::normalize(v)?;
        Ok::<_, KeyingRefusal>((st.frame(), hex_lower(&st.hash())))
    })
    .unwrap()
    .unwrap();
    let sig = ml_dsa87_sign(&frame, signer_keys.1, &[], &[], true).unwrap();
    let obj = state.as_object_mut().unwrap();
    let _ = obj.insert("signature".to_owned(), json!(encode_canonical_base64(&sig)));
    let _ = obj.insert("stateHash".to_owned(), json!(state_hash));
    let prev_entry = json!({ "state": state, "projection": projection, "grants": grants });
    let previous_states = match prev {
        Some((_, entry)) => json!([entry]),
        None => json!([]),
    };
    let bundle = json!({
        "currentState": state, "currentPayload": { "ciphertext": payload_ct },
        "currentProjection": projection, "currentGrants": grants,
        "currentMemberEnvelopes": {
            "principalType": "organization", "principalId": ORG_ID,
            "epoch": version, "stateHash": state_hash, "envelopes": envelopes,
        },
        "previousStates": previous_states,
    });
    (bundle, prev_entry, state_hash)
}

fn make_authed_client<'a>(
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

fn peer_routes(fx: &ThreeStepChainFixture) -> BTreeMap<String, Value> {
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
    let mut keys = SyncKeyContext::default();
    let mut http = ScriptedHttp {
        routes: peer_routes(&fx),
        policy_gets: 0,
    };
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
            keys.resolve_signer_key(store.db_mut(), &mut client, PEER_UID, &did, fp, NOW_ISO)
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
                PEER_UID,
                &device_id,
                fp,
                NOW_ISO,
            )
            .expect_err(&format!("{label} MUST be refused"));
        assert!(
            matches!(err, CliError::Sync(SyncError::Crypto(_))),
            "{label}: expected crypto error, got {err:?}"
        );
    }
}

fn run_policy_sync_case(
    fx: &ThreeStepChainFixture,
    policy_bundle: Value,
) -> (Result<(), CliError>, usize, PrincipalPolicyPin) {
    let mut store =
        NativeAccountStore::open_ephemeral(TargetName::Development, &fx.root_fp, 1_775_520_000_000)
            .unwrap();
    let mut keys = SyncKeyContext::default();
    let mut routes = peer_routes(fx);
    let _ = routes.insert(
        format!("/principals/organization/{ORG_ID}/policy"),
        policy_bundle,
    );
    let mut http = ScriptedHttp {
        routes,
        policy_gets: 0,
    };
    let clock = NativeClock;
    let res = {
        let mut client = make_authed_client(&mut http, &clock);
        sync_principal_and_unwrap(
            &mut keys,
            store.db_mut(),
            &mut client,
            ORG_ID,
            "organization",
            ORG_ID,
            NOW_ISO,
        )
    };
    let pin = get_principal_policy_checkpoint(store.db_mut(), "organization", ORG_ID)
        .unwrap()
        .map_or(PrincipalPolicyPin::OwnerOnly, |cp| cp.pin);
    (res, http.policy_gets, pin)
}

#[test]
fn sync_principal_and_unwrap_verifies_device_signed_policy_and_refuses_removed_or_spoofed_signers()
{
    let fx = build_three_step_chain(0x31);
    let (org_kem_v1, _) = ml_kem1024_keygen(&[0x71; 64]).unwrap();
    let (org_kem_v2, _) = ml_kem1024_keygen(&[0x72; 64]).unwrap();
    let d1 = (fx.d1_pk.as_slice(), fx.d1_sk.as_slice());
    let d2 = (fx.d2_pk.as_slice(), fx.d2_sk.as_slice());
    let v1 = |did: &str, kp| sign_policy_bundle(1, None, did, kp, &org_kem_v1);
    let v2 =
        |p: (&str, &Value), did: &str, kp| sign_policy_bundle(2, Some(p), did, kp, &org_kem_v2);

    // 1. Valid multi-version policy: v1 signed by d1@h1 (before removal), v2 by d2@h2.
    let (_, v1_prev, v1_hash) = v1(&fx.signer(D1_ID, 0), d1);
    let (valid_v2, _, v2_hash) = v2((&v1_hash, &v1_prev), &fx.signer(D2_ID, 1), d2);
    let (res, gets, pin) = run_policy_sync_case(&fx, valid_v2);
    res.expect("valid device-signed policy bundle must verify");
    assert_eq!(gets, 1, "peer chain warming must verify in one policy GET");
    assert!(
        matches!(pin, PrincipalPolicyPin::Pinned { version: 2, ref state_hash, .. } if state_hash == &v2_hash)
    );

    // 2. Post-removal, monotonicity-violation, and root-spoof bundles MUST fail closed.
    let (removed, _, _) = v1(&fx.signer(D1_ID, 2), d1);
    let (_, v1_h3_prev, v1_h3_hash) = v1(&fx.signer(D2_ID, 2), d2);
    let (backdated, _, _) = v2((&v1_h3_hash, &v1_h3_prev), &fx.signer(D1_ID, 0), d1);
    let (root_spoof, _, _) = v1("root", d2);
    for (label, bundle) in [
        ("post-removal device policy state", removed),
        ("backdated removed-device policy state", backdated),
        ("device key claiming signerDeviceId=root", root_spoof),
    ] {
        let (res, _, pin) = run_policy_sync_case(&fx, bundle);
        assert!(res.is_err(), "{label} MUST be refused");
        assert_eq!(
            pin,
            PrincipalPolicyPin::OwnerOnly,
            "{label} MUST NOT advance checkpoint"
        );
    }
}
