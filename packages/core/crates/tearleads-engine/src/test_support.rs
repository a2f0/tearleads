#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;
use tearleads_client::ports::{ClockPort, HttpHeader, HttpResponse, PortError, RngPort};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::attachments::{
    AttachmentAccessMaterial, AttachmentEventSigner, BlobContentKeyTargetRef,
};
use crate::sync::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::hex_lower;

pub(crate) struct FixedClock(pub(crate) u64);

impl ClockPort for FixedClock {
    fn now_ms(&self) -> u64 {
        self.0
    }
}

pub(crate) struct TestRng(pub(crate) u8);

impl RngPort for TestRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        for slot in dest.iter_mut() {
            self.0 = self.0.wrapping_add(29);
            *slot = self.0;
        }
        Ok(())
    }
}

pub(crate) fn open_chacha_db(
    dir: &TempTestDir,
    name: &str,
    key_byte: u8,
) -> NativeSqliteConnection {
    let path = dir.path().join(name);
    let key = [key_byte; 32];
    let mut conn = NativeSqliteConnection::open_persistent(path.to_str().unwrap(), &key).unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

static TEMP_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Self-cleaning temporary test directory removed automatically on [`Drop`],
/// even if a test panics.
pub(crate) struct TempTestDir(PathBuf);

impl TempTestDir {
    pub(crate) fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let seq = TEMP_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tearleads-engine-{prefix}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempTestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(crate) struct AttachmentTestFixture {
    pub(crate) dsa_pk: Vec<u8>,
    pub(crate) dsa_sk: Vec<u8>,
    pub(crate) dsa_fp: String,
    pub(crate) container_kek: [u8; 32],
    pub(crate) kem_pk: Vec<u8>,
}

impl AttachmentTestFixture {
    pub(crate) fn new(rng: &mut TestRng) -> Self {
        let mut dsa_seed = [0_u8; 32];
        rng.fill_bytes(&mut dsa_seed).unwrap();
        let (verify_pk, sign_sk) = ml_dsa87_keygen(&dsa_seed).unwrap();
        let dsa_fp = hex_lower(&sha256_bytes(&verify_pk));
        let mut container_kek = [0_u8; 32];
        rng.fill_bytes(&mut container_kek).unwrap();
        let kp = derive_container_kek_wrapping_key_pair("ctr-1", &container_kek).unwrap();
        Self {
            dsa_pk: verify_pk,
            dsa_sk: sign_sk,
            dsa_fp,
            container_kek,
            kem_pk: kp.public_key,
        }
    }

    pub(crate) fn signer(&self) -> AttachmentEventSigner<'_> {
        AttachmentEventSigner {
            signer_user_id: "user-test",
            signer_device_id: "dev-test",
            signer_public_key: &self.dsa_pk,
            signer_secret_key: &self.dsa_sk,
        }
    }

    pub(crate) fn access(
        &self,
        doc_manifest_hash: &str,
        ctr_manifest_hash: &str,
    ) -> AttachmentAccessMaterial {
        let mut pks = BTreeMap::new();
        pks.insert("cke-1".to_owned(), self.kem_pk.clone());
        AttachmentAccessMaterial {
            organization_id: "org-1".to_owned(),
            document_manifest_hash: doc_manifest_hash.to_owned(),
            authorizing_container_path_refs: json!([[ctr_manifest_hash]]),
            authorizing_container_manifest_hashes: vec![ctr_manifest_hash.to_owned()],
            wrap_targets: vec![BlobContentKeyTargetRef {
                binding_id: String::new(),
                document_id: "doc-1".to_owned(),
                container_id: "ctr-1".to_owned(),
                container_manifest_hash: ctr_manifest_hash.to_owned(),
                container_key_epoch_id: "cke-1".to_owned(),
                container_key_epoch: 1,
            }],
            container_public_keys_by_epoch_id: pks,
        }
    }
}

pub(crate) fn raw_resp(status: u16, body: Vec<u8>) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "X-Tearleads-Api-Version".to_owned(),
            value: "7".to_owned(),
        }],
        body,
    }
}

pub(crate) fn make_bind_ack_from_request(
    req_body: &serde_json::Value,
    blob_id: &str,
) -> serde_json::Value {
    use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
    let (ev, body, ckb, wh) = (
        &req_body["event"],
        &req_body["body"],
        &req_body["contentKeyBundle"],
        &req_body["stagedBlob"]["writeHeader"],
    );
    let ev_str = serde_json::to_string(ev).unwrap();
    let event_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&ev_str).unwrap(),
    ));
    let wh_str = serde_json::to_string(wh).unwrap();
    let write_header_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::WriteHeader,
        &parse_canonical_json(&wh_str).unwrap(),
    ));
    json!({
        "bindingId": body["bindingId"],
        "blobId": blob_id,
        "documentId": body["documentId"],
        "slotId": body["slotId"],
        "previousBindingId": body["previousBindingId"],
        "documentManifestHash": body["documentManifestHash"],
        "blobAccessManifestHash": wh["accessManifestHash"],
        "blobKeyTargetHash": ckb["targetHash"],
        "contentKeyEpoch": ckb["contentKeyEpoch"],
        "eventHash": event_hash,
        "writeHeaderHash": write_header_hash,
    })
}
