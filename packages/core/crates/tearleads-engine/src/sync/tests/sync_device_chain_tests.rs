#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::limits::USER_DEVICE_STATE_SUITE;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode, read_artifact};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_sign, ml_kem1024_keygen};
use zeroize::Zeroizing;

use super::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
use super::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::crypto::{
    compute_user_encryption_key_fingerprint, derive_user_encryption_key_pair, seal_user_keyring,
};
use crate::sync::device_chain::{
    SyncUserDeviceChainParams, SyncedUserDeviceChain, fetch_and_open_user_device_keys,
    sync_user_device_chain,
};
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::{SyncError, artifact_from_json, hex_lower};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(crate) fn pin_fixture_root_identity<S: StoragePort + ?Sized>(
    storage: &mut S,
    fx: &DeviceChainFixture,
) {
    upsert_trusted_user_identity_pin(
        storage,
        &TrustedUserIdentityPin::of_root_keys(
            "https://api.tearleads.test",
            fx.user_id,
            &fx.root_sign_pk,
            &fx.root_rec_pk,
            IdentityPinProvenance::SelfPin,
            "2026-06-01T00:00:00.000Z",
        ),
    )
    .unwrap();
}

pub(crate) fn make_session(user_id: &str) -> SessionContext {
    crate::test_support::test_session(user_id, 100_000)
}

pub(crate) fn sign_device_state(unsigned: &Value, signer_sk: &[u8]) -> (Value, String) {
    let art = artifact_from_json(unsigned).unwrap();
    let (signing_bytes, hash_hex) = read_artifact(Some(&art), "state", |val| {
        let st = UserDeviceState::normalize(val)?;
        Ok((st.signing_bytes()?, hex_lower(&st.hash()?)))
    })
    .unwrap()
    .unwrap();
    let sig = ml_dsa87_sign(&signing_bytes, signer_sk, &[], &[], true).unwrap();
    let mut signed = unsigned.clone();
    signed.as_object_mut().unwrap().insert(
        "signature".to_owned(),
        Value::String(encode_canonical_base64(&sig)),
    );
    (signed, hash_hex)
}

fn compute_envelopes_hash(envelopes: &Value) -> String {
    let art = artifact_from_json(envelopes).unwrap();
    read_artifact(Some(&art), "envelopes", |val| {
        let normalized =
            tearleads_core::keying::device::envelopes::normalize_user_key_envelopes(val)?;
        let digest =
            tearleads_core::keying::device::envelopes::user_key_envelopes_hash(&normalized)?;
        Ok(hex_lower(&digest))
    })
    .unwrap()
    .unwrap()
}

fn compute_sealed_keyring_hash(kr: &Value) -> String {
    let art = artifact_from_json(kr).unwrap();
    read_artifact(Some(&art), "keyring", |val| {
        let parsed = tearleads_core::keying::device::keyring::SealedUserKeyring::normalize(val)?;
        Ok(hex_lower(&parsed.hash()?))
    })
    .unwrap()
    .unwrap()
}

fn build_device_envelopes(
    secret: &[u8; 32],
    dev_id: &str,
    dev_kem_pk: &[u8],
    dev_kem_fp: &str,
    root_rec_pk: &[u8],
    root_rec_fp: &str,
    seed_byte: u8,
) -> (Value, String) {
    let wrap_dev = &wrap_dek(
        secret,
        &[DekRecipient {
            public_key: dev_kem_pk,
            encapsulation_seed: &[seed_byte; 32],
        }],
    )
    .unwrap()[0];
    let wrap_rec = &wrap_dek(
        secret,
        &[DekRecipient {
            public_key: root_rec_pk,
            encapsulation_seed: &[seed_byte.wrapping_add(10); 32],
        }],
    )
    .unwrap()[0];
    let envs = json!([
        {
            "recipientKind": "device",
            "deviceId": dev_id,
            "recipientKeyFingerprint": dev_kem_fp,
            "kemCipherText": encode_canonical_base64(&wrap_dev.kem_ciphertext),
            "wrappedKey": encode_canonical_base64(&wrap_dev.wrapped_key),
        },
        {
            "recipientKind": "recovery",
            "deviceId": Value::Null,
            "recipientKeyFingerprint": root_rec_fp,
            "kemCipherText": encode_canonical_base64(&wrap_rec.kem_ciphertext),
            "wrappedKey": encode_canonical_base64(&wrap_rec.wrapped_key),
        }
    ]);
    let hash = compute_envelopes_hash(&envs);
    (envs, hash)
}

pub(crate) struct DeviceChainFixture {
    pub(crate) user_id: &'static str,
    pub(crate) root_sign_pk: Vec<u8>,
    pub(crate) root_rec_pk: Vec<u8>,
    pub(crate) root_sign_priv: Vec<u8>,
    pub(crate) dev_sign_priv: Vec<u8>,
    pub(crate) dev_kem_sk: Vec<u8>,
    pub(crate) ep1_secret: [u8; 32],
    pub(crate) ep2_secret: [u8; 32],
    pub(crate) hash1: String,
    pub(crate) hash2: String,
    pub(crate) alt_hash2: String,
    pub(crate) link1: Value,
    pub(crate) link2: Value,
    pub(crate) alt_link2: Value,
    pub(crate) forged_link2: Value,
    pub(crate) envs2: Value,
    pub(crate) sealed_kr_json: Value,
}

/// Extends a device-signed link at `version` (same key epoch and devices) with a
/// fresh ML-DSA-87 signature over `prev_hash`.
pub(crate) fn extend_chain_link(
    template_link: &Value,
    prev_hash: &str,
    version: u64,
    signed_at: &str,
    dev_sign_priv: &[u8],
) -> (Value, String) {
    let mut unsigned = template_link["state"].clone();
    let obj = unsigned.as_object_mut().unwrap();
    obj.remove("signature");
    obj.insert("version".to_owned(), json!(version));
    obj.insert("prevStateHash".to_owned(), json!(prev_hash));
    obj.insert("signedAt".to_owned(), json!(signed_at));
    let (signed, hash) = sign_device_state(&unsigned, dev_sign_priv);
    let link = json!({
        "state": signed,
        "addedDeviceKeys": [],
        "userEncryptionPublicKey": Value::Null,
    });
    (link, hash)
}

fn build_unsigned_device_state(
    user_id: &str,
    (version, prev_state_hash, key_epoch): (u64, Option<&str>, u32),
    k: &FixtureKeys,
    (user_enc_fp, devices): (&str, &Value),
    (envs_hash, kr_hash): (&str, Option<&str>),
    (signed_at, signer_device_id): (&str, Option<&str>),
) -> Value {
    let (signer_kind, signer_fp) = if signer_device_id.is_some() {
        ("device", k.dev_sign_fp.as_str())
    } else {
        ("root", k.root_sign_fp.as_str())
    };
    json!({
        "suite": USER_DEVICE_STATE_SUITE,
        "userId": user_id,
        "version": version,
        "prevStateHash": prev_state_hash,
        "keyEpoch": key_epoch,
        "rootSigningKeyFingerprint": k.root_sign_fp,
        "rootRecoveryKeyFingerprint": k.root_rec_fp,
        "userEncryptionKeyFingerprint": user_enc_fp,
        "devices": devices,
        "keyEnvelopesHash": envs_hash,
        "sealedUserKeyringHash": kr_hash,
        "signedAt": signed_at,
        "signerKind": signer_kind,
        "signerDeviceId": signer_device_id,
        "signerKeyFingerprint": signer_fp,
    })
}

fn build_sealed_keyring_json(
    user_id: &str,
    head_secret: &[u8; 32],
    prev_secret: [u8; 32],
) -> (Value, String) {
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(8);
    let sealed_kr = seal_user_keyring(
        &crypto,
        &mut rng,
        user_id,
        head_secret,
        &[Zeroizing::new(prev_secret)],
    )
    .unwrap();
    let sealed_kr_json = json!({
        "version": sealed_kr.version,
        "sealingSuite": sealed_kr.sealing_suite,
        "userId": sealed_kr.user_id,
        "keyEpoch": sealed_kr.key_epoch,
        "userEncryptionKeyFingerprint": sealed_kr.user_encryption_key_fingerprint,
        "iv": sealed_kr.iv,
        "sealed": sealed_kr.sealed,
    });
    let kr_hash = compute_sealed_keyring_hash(&sealed_kr_json);
    (sealed_kr_json, kr_hash)
}

struct FixtureKeys {
    root_sign_pub: Vec<u8>,
    root_sign_priv: Vec<u8>,
    root_rec_pub: Vec<u8>,
    dev_sign_pub: Vec<u8>,
    dev_sign_priv: Vec<u8>,
    dev_kem_pub: Vec<u8>,
    dev_kem_priv: Vec<u8>,
    root_sign_fp: String,
    root_rec_fp: String,
    dev_sign_fp: String,
    dev_kem_fp: String,
}

fn generate_fixture_keys(seed: u8) -> FixtureKeys {
    let (root_sign_pub, root_sign_priv) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    let (root_rec_pub, _) = ml_kem1024_keygen(&[seed + 1; 64]).unwrap();
    let (dev_sign_pub, dev_sign_priv) = ml_dsa87_keygen(&[seed + 2; 32]).unwrap();
    let (dev_kem_pub, dev_kem_priv) = ml_kem1024_keygen(&[seed + 3; 64]).unwrap();
    FixtureKeys {
        root_sign_fp: hex_lower(&sha256_bytes(&root_sign_pub)),
        root_rec_fp: hex_lower(&sha256_bytes(&root_rec_pub)),
        dev_sign_fp: hex_lower(&sha256_bytes(&dev_sign_pub)),
        dev_kem_fp: hex_lower(&sha256_bytes(&dev_kem_pub)),
        root_sign_pub,
        root_sign_priv,
        root_rec_pub,
        dev_sign_pub,
        dev_sign_priv,
        dev_kem_pub,
        dev_kem_priv,
    }
}

fn build_v2_variants(
    unsigned2: &Value,
    k: &FixtureKeys,
    ep2_pub_b64: &str,
) -> (Value, String, Value, String, Value) {
    let (signed2, hash2) = sign_device_state(unsigned2, &k.dev_sign_priv);
    let link2 = json!({
        "state": signed2,
        "addedDeviceKeys": [],
        "userEncryptionPublicKey": ep2_pub_b64,
    });
    let mut forged_link2 = link2.clone();
    let (wrong_sig, _) = sign_device_state(unsigned2, &k.root_sign_priv);
    forged_link2["state"]["signature"] = wrong_sig["signature"].clone();

    let mut alt_unsigned2 = unsigned2.clone();
    alt_unsigned2["signedAt"] = json!("2026-06-02T00:00:01.000Z");
    let (alt_signed2, alt_hash2) = sign_device_state(&alt_unsigned2, &k.dev_sign_priv);
    let alt_link2 = json!({
        "state": alt_signed2,
        "addedDeviceKeys": [],
        "userEncryptionPublicKey": ep2_pub_b64,
    });
    (link2, hash2, alt_link2, alt_hash2, forged_link2)
}

pub(crate) fn build_device_chain_fixture() -> DeviceChainFixture {
    build_device_chain_fixture_of(0x10)
}

/// The same user with the root and device keys that are made from `seed`.
pub(crate) fn build_device_chain_fixture_of(seed: u8) -> DeviceChainFixture {
    device_chain_fixture_for("11111111-1111-4111-8111-111111111111", seed)
}

pub(crate) fn device_chain_fixture_for(user_id: &'static str, seed: u8) -> DeviceChainFixture {
    let dev_id = "22222222-2222-4222-8222-222222222222";
    let k = generate_fixture_keys(seed);
    let [ep1_secret, ep2_secret] = [[0x41_u8; 32], [0x42_u8; 32]];
    let [ep1_pair, ep2_pair] =
        [&ep1_secret, &ep2_secret].map(|s| derive_user_encryption_key_pair(s).unwrap());
    let [ep1_fp, ep2_fp] =
        [&ep1_secret, &ep2_secret].map(|s| compute_user_encryption_key_fingerprint(s).unwrap());

    let (_, envs1_hash) = build_device_envelopes(
        &ep1_secret,
        dev_id,
        &k.dev_kem_pub,
        &k.dev_kem_fp,
        &k.root_rec_pub,
        &k.root_rec_fp,
        0x21,
    );
    let devices_json = json!([{
        "deviceId": dev_id,
        "signingKeyFingerprint": k.dev_sign_fp,
        "encapsulationKeyFingerprint": k.dev_kem_fp,
        "addedAt": "2026-06-01T00:00:00.000Z",
        "encryptedLabel": Value::Null,
        "encryptedDescriptor": Value::Null
    }]);
    let unsigned1 = build_unsigned_device_state(
        user_id,
        (1, None, 1),
        &k,
        (&ep1_fp, &devices_json),
        (&envs1_hash, None),
        ("2026-06-01T00:00:00.000Z", None),
    );
    let (signed1, hash1) = sign_device_state(&unsigned1, &k.root_sign_priv);
    let link1 = json!({
        "state": signed1,
        "addedDeviceKeys": [{
            "deviceId": dev_id,
            "signingPublicKey": encode_canonical_base64(&k.dev_sign_pub),
            "encapsulationPublicKey": encode_canonical_base64(&k.dev_kem_pub),
        }],
        "userEncryptionPublicKey": encode_canonical_base64(&ep1_pair.public_key),
    });

    let (sealed_kr_json, kr_hash) = build_sealed_keyring_json(user_id, &ep2_secret, ep1_secret);
    let (envs2, envs2_hash) = build_device_envelopes(
        &ep2_secret,
        dev_id,
        &k.dev_kem_pub,
        &k.dev_kem_fp,
        &k.root_rec_pub,
        &k.root_rec_fp,
        0x22,
    );
    let unsigned2 = build_unsigned_device_state(
        user_id,
        (2, Some(&hash1), 2),
        &k,
        (&ep2_fp, &devices_json),
        (&envs2_hash, Some(&kr_hash)),
        ("2026-06-02T00:00:00.000Z", Some(dev_id)),
    );
    let ep2_pub_b64 = encode_canonical_base64(&ep2_pair.public_key);
    let (link2, hash2, alt_link2, alt_hash2, forged_link2) =
        build_v2_variants(&unsigned2, &k, &ep2_pub_b64);

    DeviceChainFixture {
        user_id,
        root_sign_pk: k.root_sign_pub,
        root_rec_pk: k.root_rec_pub,
        root_sign_priv: k.root_sign_priv,
        dev_sign_priv: k.dev_sign_priv,
        dev_kem_sk: k.dev_kem_priv,
        ep1_secret,
        ep2_secret,
        hash1,
        hash2,
        alt_hash2,
        link1,
        link2,
        alt_link2,
        forged_link2,
        envs2,
        sealed_kr_json,
    }
}

impl DeviceChainFixture {
    /// How to read the devices of this user from the first on.
    pub(crate) fn chain_params<'a>(&'a self, now_iso: &'a str) -> SyncUserDeviceChainParams<'a> {
        SyncUserDeviceChainParams {
            user_id: self.user_id,
            root_signing_public_key: &self.root_sign_pk,
            root_recovery_public_key: &self.root_rec_pk,
            starting_chain: None,
            now_iso,
        }
    }

    /// Pins this user and reads their devices from a server that holds `links`, of which
    /// the last has the hash `state_hash`.
    pub(crate) fn pin_and_sync<S: StoragePort + ?Sized>(
        &self,
        db: &mut S,
        links: &[&Value],
        state_hash: &str,
    ) -> SyncedUserDeviceChain {
        pin_fixture_root_identity(db, self);
        let body = json!({
            "head": { "userId": self.user_id, "version": links.len(), "stateHash": state_hash },
            "links": links,
        });
        let mut http = DynamicMockHttp::new(move |_: &HttpRequest| json_resp(200, &body));
        let clock = FixedClock(1_780_358_400_000);
        let mut client = authed_mock_client(&mut http, &clock);
        let params = self.chain_params("2026-06-02T00:00:00.000Z");
        sync_user_device_chain(db, &mut client, params).unwrap()
    }
}

#[test]
fn device_chain_sync_verifies_ml_dsa_87_recovers_all_epochs_and_refuses_forgery_or_rollback() {
    let fx = build_device_chain_fixture();
    let dir = TempTestDir::new("sync-device-chain");
    let mut conn = open_chacha_db(&dir, "dc.db", 0x18);
    pin_fixture_root_identity(&mut conn, &fx);
    let head2 = json!({ "userId": fx.user_id, "version": 2, "stateHash": fx.hash2 });
    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({ "head": head2, "links": [fx.link1, fx.link2] }),
        ),
        json_resp(
            200,
            &json!({ "head": head2, "keyEnvelopes": fx.envs2, "sealedUserKeyring": fx.sealed_kr_json }),
        ),
        json_resp(
            200,
            &json!({ "head": head2, "links": [fx.link1, fx.forged_link2] }),
        ),
        json_resp(
            200,
            &json!({
                "head": { "userId": fx.user_id, "version": 1, "stateHash": fx.hash1 },
                "links": [fx.link1]
            }),
        ),
    ]);
    let clock = FixedClock(100_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client.set_session(make_session(fx.user_id)).unwrap();

    let sync_once = |conn: &mut _, client: &mut _, ts: &str| {
        sync_user_device_chain(conn, client, fx.chain_params(ts))
    };

    let synced = sync_once(&mut conn, &mut client, "2026-06-02T00:00:00.000Z").unwrap();
    assert_eq!(synced.checkpoint.version, 2);
    assert_eq!(synced.checkpoint.state_hash, fx.hash2);
    let head_state = synced.advance.head.as_ref().unwrap();
    let keys = fetch_and_open_user_device_keys(
        &mut conn,
        &mut client,
        &PureRustBulkCrypto,
        &synced.chain,
        head_state,
        &fx.dev_kem_sk,
    )
    .unwrap();
    assert_eq!(keys.head_key_epoch, 2);
    assert_eq!(**keys.secrets_by_epoch.get(&1).unwrap(), fx.ep1_secret);
    assert_eq!(**keys.secrets_by_epoch.get(&2).unwrap(), fx.ep2_secret);

    let forged_err = sync_once(&mut conn, &mut client, "2026-06-03T00:00:00.000Z").unwrap_err();
    assert!(matches!(
        forged_err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::SignatureMismatch)
    ));

    let rollback_err = sync_once(&mut conn, &mut client, "2026-06-03T00:00:00.000Z").unwrap_err();
    assert!(matches!(
        rollback_err,
        SyncError::Repo(RepoError::RollbackDetected(_))
    ));
}
