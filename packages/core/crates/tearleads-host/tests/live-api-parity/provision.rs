//! Ephemeral temp-dir management and live-API provisioned credential parsing
//! (`TEARLEADS_LIVE_API_ORIGIN` + `TEARLEADS_LIVE_API_PROVISION_FILE`).

#![allow(clippy::unwrap_used, clippy::expect_used, dead_code, unreachable_pub)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;
use tearleads_core::keying::base64::decode_canonical_base64;
use zeroize::Zeroizing;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

pub struct TempDir(PathBuf);

impl TempDir {
    pub fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tearleads-live-{prefix}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone)]
pub struct ProvisionedDevice {
    pub device_id: String,
    pub signing_pk: Vec<u8>,
    pub signing_sk: Zeroizing<Vec<u8>>,
    pub enc_pk: Vec<u8>,
    pub enc_sk: Zeroizing<Vec<u8>>,
}

#[derive(Clone)]
pub struct ProvisionedUser {
    pub user_id: String,
    pub organization_id: String,
    pub root_container_id: String,
    pub root_signing_pk: Vec<u8>,
    pub root_recovery_pk: Vec<u8>,
    pub user_enc_pk: Vec<u8>,
    pub user_device_state_hash: String,
    pub user_key_epoch: u32,
    pub devices: Vec<ProvisionedDevice>,
}

#[derive(Clone)]
pub struct ProvisionData {
    pub api_origin: String,
    pub alice: ProvisionedUser,
    pub bob: ProvisionedUser,
    pub alice_member_group_id: String,
    pub transparency_log_id: String,
    pub transparency_trust_manifest_json: String,
    pub transparency_test_log_signing_sk: Zeroizing<Vec<u8>>,
    pub transparency_test_witness_id: String,
    pub transparency_test_witness_seed: Zeroizing<[u8; 32]>,
}

fn b64_field(v: &Value, key: &str) -> Vec<u8> {
    let raw = v
        .get(key)
        .and_then(Value::as_str)
        .expect("missing b64 field");
    decode_canonical_base64(raw).expect("valid canonical base64")
}

fn str_field(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(Value::as_str)
        .expect("missing string field")
        .to_owned()
}

fn parse_user(v: &Value) -> ProvisionedUser {
    let devices = v
        .get("devices")
        .and_then(Value::as_array)
        .expect("devices array")
        .iter()
        .map(|d| ProvisionedDevice {
            device_id: str_field(d, "deviceId"),
            signing_pk: b64_field(d, "signingPublicKeyB64"),
            signing_sk: Zeroizing::new(b64_field(d, "signingSecretKeyB64")),
            enc_pk: b64_field(d, "encapsulationPublicKeyB64"),
            enc_sk: Zeroizing::new(b64_field(d, "encapsulationSecretKeyB64")),
        })
        .collect();
    ProvisionedUser {
        user_id: str_field(v, "userId"),
        organization_id: str_field(v, "organizationId"),
        root_container_id: str_field(v, "rootContainerId"),
        root_signing_pk: b64_field(v, "rootSigningPublicKeyB64"),
        root_recovery_pk: b64_field(v, "rootRecoveryPublicKeyB64"),
        user_enc_pk: b64_field(v, "userEncryptionPublicKeyB64"),
        user_device_state_hash: str_field(v, "userDeviceStateHash"),
        user_key_epoch: u32::try_from(v.get("userKeyEpoch").and_then(Value::as_u64).unwrap_or(1))
            .unwrap(),
        devices,
    }
}

pub fn load_provision_data() -> ProvisionData {
    let origin = std::env::var("TEARLEADS_LIVE_API_ORIGIN")
        .expect("TEARLEADS_LIVE_API_ORIGIN must be set (run via `bun run test:rust-live-api`)");
    let file = std::env::var("TEARLEADS_LIVE_API_PROVISION_FILE")
        .expect("TEARLEADS_LIVE_API_PROVISION_FILE must be set");
    let raw = fs::read_to_string(&file).expect("read provision file");
    let json: Value = serde_json::from_str(&raw).expect("parse provision json");
    assert_eq!(str_field(&json, "apiOrigin"), origin);
    let wit_seed_vec = b64_field(&json, "transparencyTestWitnessSeedB64");
    let mut wit_seed = [0_u8; 32];
    wit_seed.copy_from_slice(&wit_seed_vec);
    ProvisionData {
        api_origin: origin,
        alice: parse_user(json.get("alice").expect("alice")),
        bob: parse_user(json.get("bob").expect("bob")),
        alice_member_group_id: str_field(&json, "aliceMemberGroupId"),
        transparency_log_id: str_field(&json, "transparencyLogId"),
        transparency_trust_manifest_json: str_field(&json, "transparencyTrustManifestJson"),
        transparency_test_log_signing_sk: Zeroizing::new(b64_field(
            &json,
            "transparencyTestLogSigningKeyB64",
        )),
        transparency_test_witness_id: str_field(&json, "transparencyTestWitnessId"),
        transparency_test_witness_seed: Zeroizing::new(wit_seed),
    }
}
