#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;
use std::fs;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::transparency_pins::list_transparency_log_pins;
use tearleads_core::encode_lower_hex;
use tearleads_core::keying::canonical_text;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_core::transparency::{
    Digest, GenesisSnapshotAnchor, MAX_CHECKPOINT_AGE_SECONDS, PinnedWitnessKey,
    RootIdentityPopLeaf, SignedTransparencyCheckpoint, TRANSPARENCY_TRUST_MANIFEST_VERSION,
    TransparencyDeploymentTier, TransparencyLeaf, TransparencyTrustManifest,
    TrustedTransparencyLog, UnsignedTransparencyCheckpoint, UserDeviceStateHeadLeaf,
    WitnessCosignatureAlgorithm, ed25519_public_key_from_seed, rfc6962_create_consistency_proof,
    rfc6962_create_inclusion_proof, rfc6962_leaf_hash, rfc6962_merkle_root,
    serialize_transparency_trust_manifest, sign_transparency_checkpoint,
    sign_witness_cosignature_ed25519,
};
use tearleads_engine::keyring::format_unix_ms_iso8601;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::identity_index::SavedIdentity;
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;
use zeroize::Zeroizing;

use crate::args::{Command, TransparencyCommand, parse_cli_args};
use crate::error::CliError;
use crate::io_ctx::{CliEnv, HttpPortFactory};
use crate::runner::run_cli;
use crate::test_support::{MockIo, TempDirGuard, argv, make_identity};

const LOG_ID: &str = "transparency.tearleads.com/v1/local";
const WITNESS_ID: &str = "witness.local.test/v1";

#[derive(Clone)]
struct MockLogEntry {
    leaf_hash: Digest,
    visible_leaf: Option<TransparencyLeaf>,
    tamper_json: Option<String>,
}

#[derive(Clone, Default)]
struct Faults {
    override_fingerprint: Option<String>,
    drop_witnessed_checkpoint: bool,
    witness_age_override_secs: Option<u64>,
    corrupt_consistency_proof: bool,
    corrupt_inclusion_proof: bool,
    override_checkpoint_size: Option<usize>,
    equivocate_root_salt: Option<u8>,
}

struct MockServerState {
    log_pk: Vec<u8>,
    log_sk: Vec<u8>,
    c2sp_seed: [u8; 32],
    witness_seed: [u8; 32],
    entries: Vec<MockLogEntry>,
    faults: Faults,
    now_secs: u64,
}

impl MockServerState {
    fn new(now_secs: u64) -> Self {
        let (public_key, secret_key) = ml_dsa87_keygen(&[0x41; 32]).unwrap();
        Self {
            log_pk: public_key,
            log_sk: secret_key,
            c2sp_seed: [0x42; 32],
            witness_seed: [0x43; 32],
            entries: Vec::new(),
            faults: Faults::default(),
            now_secs,
        }
    }

    fn manifest(&self) -> TransparencyTrustManifest {
        let witness = PinnedWitnessKey {
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: ed25519_public_key_from_seed(&self.witness_seed).to_vec(),
            witness_id: WITNESS_ID.to_owned(),
        };
        let global_log = TrustedTransparencyLog {
            c2sp_ed25519_public_key: Some(ed25519_public_key_from_seed(&self.c2sp_seed)),
            genesis_anchor: GenesisSnapshotAnchor::greenfield(),
            log_id: LOG_ID.to_owned(),
            log_ml_dsa87_public_key: self.log_pk.clone(),
            max_colluding_faults: 0,
            required_witnesses: 1,
            witnesses: vec![witness],
        };
        TransparencyTrustManifest {
            global_log,
            org_shards: BTreeMap::new(),
            tier: TransparencyDeploymentTier::Local,
            version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        }
    }

    fn leaf_hashes_prefix(&self, count: u64) -> Vec<Digest> {
        let n = usize::try_from(count).unwrap();
        self.entries[..n].iter().map(|e| e.leaf_hash).collect()
    }

    fn push_visible(&mut self, leaf: TransparencyLeaf) {
        let hash = leaf.leaf_hash().unwrap();
        self.entries.push(MockLogEntry {
            leaf_hash: hash,
            visible_leaf: Some(leaf),
            tamper_json: None,
        });
    }

    fn push_opaque(&mut self, label: &str) {
        let hash = rfc6962_leaf_hash(label.as_bytes());
        self.entries.push(MockLogEntry {
            leaf_hash: hash,
            visible_leaf: None,
            tamper_json: None,
        });
    }

    fn signed_and_witnessed(&self) -> SignedTransparencyCheckpoint {
        let size = self
            .faults
            .override_checkpoint_size
            .unwrap_or(self.entries.len());
        let mut hashes: Vec<Digest> = self.entries[..size].iter().map(|e| e.leaf_hash).collect();
        if let Some(salt) = self.faults.equivocate_root_salt
            && let Some(last) = hashes.last_mut()
        {
            last[0] ^= salt;
        }
        let root_hex = encode_lower_hex(&rfc6962_merkle_root(&hashes));
        let issued_at = format_unix_ms_iso8601(self.now_secs * 1_000);
        let unsigned = UnsignedTransparencyCheckpoint {
            log_id: LOG_ID.to_owned(),
            tree_size: size as u64,
            log_root: root_hex,
            map_root: None,
            issued_at,
            log_key_fingerprint: self.manifest().global_log.log_key_fingerprint(),
        };
        let mut cp =
            sign_transparency_checkpoint(unsigned, &self.log_sk, &[], true, Some(&self.c2sp_seed))
                .unwrap();
        let cosig_ts = self
            .now_secs
            .saturating_sub(self.faults.witness_age_override_secs.unwrap_or(5));
        let note_body = cp.unsigned.to_c2sp_note_body().unwrap();
        let cosig =
            sign_witness_cosignature_ed25519(WITNESS_ID, &self.witness_seed, &note_body, cosig_ts)
                .unwrap();
        cp.witness_cosignatures.push(cosig);
        cp
    }

    fn handle_request(&self, req: &HttpRequest) -> HttpResponse {
        let path = req
            .url
            .find("://")
            .and_then(|scheme_end| {
                let after = &req.url[scheme_end + 3..];
                after.find('/').map(|slash| &after[slash..])
            })
            .unwrap_or(&req.url);
        let (status, body) = match path {
            "/auth/challenge" => (200, json!({ "challenge": "aa".repeat(32) })),
            "/auth/verify" => (
                200,
                json!({
                    "authenticated": true,
                    "token": "tok-monitor",
                    "userId": "user-monitor",
                    "organizationId": "org-personal",
                    "rootContainerId": "root-1",
                    "isRoot": false
                }),
            ),
            "/auth/logout" => (200, json!({ "ok": true })),
            p if p.ends_with("/checkpoint") => self.handle_checkpoint(),
            p if p.contains("/proofs/consistency?") => self.handle_consistency(p),
            p if p.contains("/proofs/inclusion?") => self.handle_inclusion(p),
            p if p.contains("/entries?") => self.handle_entries(p),
            _ => (404, json!({ "error": format!("unhandled path: {path}") })),
        };
        HttpResponse {
            status,
            headers: Vec::new(),
            body: body.to_string().into_bytes(),
        }
    }

    fn handle_checkpoint(&self) -> (u16, Value) {
        let manifest = self.manifest();
        let cp = self.signed_and_witnessed();
        let cp_val: Value = serde_json::from_str(&cp.to_canonical_json().unwrap()).unwrap();
        let witnessed_val = if self.faults.drop_witnessed_checkpoint {
            Value::Null
        } else {
            cp_val.clone()
        };
        let witnessed_size = if self.faults.drop_witnessed_checkpoint {
            0
        } else {
            cp.unsigned.tree_size
        };
        let fp = self
            .faults
            .override_fingerprint
            .clone()
            .unwrap_or_else(|| manifest.global_log.log_key_fingerprint());
        (
            200,
            json!({
                "logId": LOG_ID,
                "status": "active",
                "logKeyFingerprint": fp,
                "c2spLogVkey": null,
                "genesisTreeSize": 0,
                "genesisLogRoot": manifest.global_log.genesis_anchor.log_root,
                "sourceCheckpoint": null,
                "sequencedTreeSize": cp.unsigned.tree_size,
                "signedTreeSize": cp.unsigned.tree_size,
                "witnessedTreeSize": witnessed_size,
                "witnessedAt": cp.unsigned.issued_at,
                "signedCheckpoint": cp_val,
                "witnessedCheckpoint": witnessed_val,
            }),
        )
    }

    fn handle_consistency(&self, path: &str) -> (u16, Value) {
        let query = path.split_once('?').map_or("", |(_, q)| q);
        let (first, second) = (query_u64(query, "first"), query_u64(query, "second"));
        let hashes = self.leaf_hashes_prefix(second);
        let mut proof = rfc6962_create_consistency_proof(&hashes, first).unwrap();
        if self.faults.corrupt_consistency_proof
            && let Some(node) = proof.first_mut()
        {
            node[0] ^= 0xff;
        }
        (
            200,
            json!({
                "logId": LOG_ID,
                "firstTreeSize": first,
                "secondTreeSize": second,
                "nodeHashes": proof.iter().map(|h| encode_lower_hex(h)).collect::<Vec<_>>(),
            }),
        )
    }

    fn handle_inclusion(&self, path: &str) -> (u16, Value) {
        let query = path.split_once('?').map_or("", |(_, q)| q);
        let (tree_size, leaf_index) = (query_u64(query, "treeSize"), query_u64(query, "leafIndex"));
        let hashes = self.leaf_hashes_prefix(tree_size);
        let mut audit_path = rfc6962_create_inclusion_proof(&hashes, leaf_index).unwrap();
        if self.faults.corrupt_inclusion_proof
            && let Some(node) = audit_path.first_mut()
        {
            node[0] ^= 0xff;
        }
        let leaf_idx = usize::try_from(leaf_index).unwrap();
        (
            200,
            json!({
                "logId": LOG_ID,
                "treeSize": tree_size,
                "leafIndex": leaf_index,
                "leafHash": encode_lower_hex(&hashes[leaf_idx]),
                "auditPath": audit_path.iter().map(|h| encode_lower_hex(h)).collect::<Vec<_>>(),
            }),
        )
    }

    fn handle_entries(&self, path: &str) -> (u16, Value) {
        let query = path.split_once('?').map_or("", |(_, q)| q);
        let start = query_u64(query, "start");
        let limit = query_u64(query, "limit").max(1);
        let total = self
            .faults
            .override_checkpoint_size
            .unwrap_or(self.entries.len()) as u64;
        let end = total.min(start.saturating_add(limit));
        let mut items = Vec::new();
        for idx in start..end {
            let entry = &self.entries[usize::try_from(idx).unwrap()];
            let hash_hex = encode_lower_hex(&entry.leaf_hash);
            if let Some(leaf) = &entry.visible_leaf {
                let canon = entry
                    .tamper_json
                    .clone()
                    .unwrap_or_else(|| canonical_text(leaf.draft()).unwrap());
                let is_terminal = matches!(
                    leaf,
                    TransparencyLeaf::RootIdentityPop(_) | TransparencyLeaf::PurgeProof(_)
                );
                items.push(json!({
                    "leafIndex": idx,
                    "leafHash": hash_hex,
                    "visible": true,
                    "canonicalLeafJson": canon,
                    "leafKind": leaf.kind().as_str(),
                    "objectKey": leaf.object_key(),
                    "lineageHash": leaf.commitment_hash(),
                    "prevHash": leaf.prev_hash(),
                    "isTerminal": is_terminal,
                    "sequencedAt": "2026-12-30T00:00:00.000Z",
                }));
            } else {
                items.push(json!({
                    "leafIndex": idx,
                    "leafHash": hash_hex,
                    "visible": false,
                }));
            }
        }
        let has_more = end < total;
        (
            200,
            json!({
                "logId": LOG_ID,
                "treeSize": total,
                "startIndex": start,
                "hasMore": has_more,
                "nextStartIndex": if has_more { json!(end) } else { Value::Null },
                "entries": items,
                "twoFactorWithheldOrganizationIds": [],
            }),
        )
    }
}

fn query_u64(query: &str, key: &str) -> u64 {
    query
        .split('&')
        .find_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            (k == key).then(|| v.parse::<u64>().ok())?
        })
        .unwrap_or(0)
}

#[derive(Clone)]
struct MockMonitorFactory {
    state: Arc<Mutex<MockServerState>>,
}

struct MockMonitorPort {
    state: Arc<Mutex<MockServerState>>,
}

impl HttpPort for MockMonitorPort {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let guard = self.state.lock().unwrap();
        Ok(guard.handle_request(request))
    }
}

impl HttpPortFactory for MockMonitorFactory {
    type Port = MockMonitorPort;

    fn create(&self, _api_origin: &str) -> Result<Self::Port, CliError> {
        Ok(MockMonitorPort {
            state: Arc::clone(&self.state),
        })
    }
}

fn device_leaf(version: u64, prev: Option<&str>, state_fill: char) -> TransparencyLeaf {
    let mut state_hash = String::with_capacity(64);
    for _ in 0..64 {
        state_hash.push(state_fill);
    }
    let mut enc_fp = String::with_capacity(64);
    for _ in 0..64 {
        enc_fp.push(char::from_digit(u32::try_from(version % 16).unwrap(), 16).unwrap());
    }
    TransparencyLeaf::UserDeviceStateHead(UserDeviceStateHeadLeaf {
        user_id: "user-monitor".to_owned(),
        device_state_version: version,
        prev_hash: prev.map(ToOwned::to_owned),
        state_hash,
        key_epoch: version,
        user_encryption_key_fingerprint: enc_fp,
    })
}

fn pop_leaf(user_id: &str, stmt_fill: char) -> TransparencyLeaf {
    let hash = |c: char| std::iter::repeat_n(c, 64).collect::<String>();
    TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: hash('1'),
        root_recovery_key_fingerprint: hash('2'),
        identity_bundle_fingerprint: hash('3'),
        statement_hash: hash(stmt_fill),
    })
}

fn setup_saved_env(
    state: Arc<Mutex<MockServerState>>,
) -> (
    CliEnv<MemoryKeychain, MockMonitorFactory>,
    TempDirGuard,
    String,
) {
    let tmp = TempDirGuard::new("transparency-monitor").unwrap();
    let ident = make_identity(0x5a).unwrap();
    let keychain = MemoryKeychain::new();
    let key_store = RecoveryKeyStore::new(keychain);
    key_store
        .save_identity(
            TargetName::Development,
            SavedIdentity {
                signing_fingerprint: ident.fingerprint.clone(),
                user_id: "user-monitor".to_owned(),
                label: Some("monitor".to_owned()),
            },
            &Zeroizing::new(ident.phrase.clone()),
        )
        .unwrap();
    let manifest_json =
        serialize_transparency_trust_manifest(&state.lock().unwrap().manifest()).unwrap();
    let manifest_path = tmp.path().join("manifest.json");
    fs::write(&manifest_path, manifest_json).unwrap();
    let env = CliEnv {
        key_store,
        http_factory: MockMonitorFactory { state },
        data_dir: Some(tmp.path().to_path_buf()),
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    };
    (env, tmp, manifest_path.to_string_lossy().into_owned())
}

fn current_pin_size(env: &CliEnv<MemoryKeychain, MockMonitorFactory>) -> Option<u64> {
    let ident = make_identity(0x5a).unwrap();
    let mut store = NativeAccountStore::open_persistent(
        env.data_dir.as_deref().unwrap(),
        TargetName::Development,
        &ident.fingerprint,
        &ident.secret_key,
        0,
    )
    .unwrap();
    list_transparency_log_pins(store.db_mut())
        .unwrap()
        .first()
        .map(|p| p.latest_seen_checkpoint.unsigned.tree_size)
}

#[test]
fn parses_transparency_subcommands_and_rejects_invalid_flags() {
    let parsed = parse_cli_args(&argv(&[
        "transparency",
        "verify-manifest",
        "--trust-manifest",
        "/tmp/m.json",
        "--json",
    ]))
    .unwrap();
    assert!(matches!(
        parsed.command,
        Command::Transparency(TransparencyCommand::VerifyManifest { json: true, .. })
    ));

    let pins = parse_cli_args(&argv(&["transparency", "pins", "--json"])).unwrap();
    assert!(matches!(
        pins.command,
        Command::Transparency(TransparencyCommand::Pins { json: true })
    ));

    let audit = parse_cli_args(&argv(&[
        "transparency",
        "audit",
        "--trust-manifest",
        "/tmp/m.json",
        "--ephemeral",
    ]))
    .unwrap();
    assert!(matches!(
        audit.command,
        Command::Transparency(TransparencyCommand::Audit { json: false, .. })
    ));

    for bad in [
        argv(&["transparency"]),
        argv(&["transparency", "unknown"]),
        argv(&["transparency", "pins", "--trust-manifest", "/tmp/m.json"]),
        argv(&["transparency", "verify-manifest", "--ephemeral"]),
        argv(&["transparency", "verify-manifest", "--identity", "dev"]),
    ] {
        assert!(
            parse_cli_args(&bad).is_err(),
            "expected usage error for {bad:?}"
        );
    }
}

#[test]
fn verify_manifest_and_pins_work_offline() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let state = Arc::new(Mutex::new(MockServerState::new(now_secs)));
    let (mut env, tmp, manifest_arg) = setup_saved_env(state);

    let mut io = MockIo::new();
    run_cli(
        &argv(&[
            "transparency",
            "verify-manifest",
            "--trust-manifest",
            &manifest_arg,
            "--json",
        ]),
        &mut env,
        &mut io,
    )
    .unwrap();
    let json_val: Value = serde_json::from_str(&io.stdout_str()).unwrap();
    assert_eq!(json_val["status"].as_str(), Some("valid"));
    assert_eq!(json_val["tier"].as_str(), Some("local"));
    assert_eq!(json_val["globalLog"]["logId"].as_str(), Some(LOG_ID));

    let bad_path = tmp.path().join("bad.json");
    fs::write(&bad_path, r#"{"version":99}"#).unwrap();
    let mut bad_io = MockIo::new();
    let bad_err = run_cli(
        &argv(&[
            "transparency",
            "verify-manifest",
            "--trust-manifest",
            &bad_path.to_string_lossy(),
        ]),
        &mut env,
        &mut bad_io,
    )
    .unwrap_err();
    assert!(
        bad_err
            .to_string()
            .contains("invalid transparency trust manifest")
    );

    let mut pins_io = MockIo::new();
    run_cli(
        &argv(&["transparency", "pins", "--env", "development"]),
        &mut env,
        &mut pins_io,
    )
    .unwrap();
    assert!(
        pins_io
            .stdout_str()
            .contains("no transparency log pins recorded")
    );
}

#[test]
fn honest_full_and_incremental_audit_verifies_root_consistency_and_persists_pins() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let state = Arc::new(Mutex::new(MockServerState::new(now_secs)));
    {
        let mut s = state.lock().unwrap();
        let v1 = device_leaf(1, None, 'a');
        let v2 = device_leaf(2, Some(v1.commitment_hash()), 'b');
        s.push_visible(v1);
        s.push_opaque("other-tenant-leaf-1");
        s.push_visible(v2);
    }
    let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));

    // Round 1: cold audit from genesis -> size 3 verifies full RFC 6962 root & lineage.
    let mut json_args = audit_args(&manifest_arg);
    json_args.push("--json".to_owned());
    let mut io1 = MockIo::new();
    run_cli(&json_args, &mut env, &mut io1).unwrap();
    let rep1: Value = serde_json::from_str(&io1.stdout_str()).unwrap();
    assert_eq!(rep1["status"].as_str(), Some("verified"));
    assert_eq!(rep1["logs"][0]["signedTreeSize"].as_u64(), Some(3));
    assert_eq!(rep1["logs"][0]["entriesAudited"].as_u64(), Some(3));
    assert_eq!(rep1["logs"][0]["visibleEntriesVerified"].as_u64(), Some(2));
    assert_eq!(rep1["logs"][0]["opaqueEntriesCount"].as_u64(), Some(1));
    assert_eq!(rep1["logs"][0]["merkleRootVerified"].as_bool(), Some(true));
    assert_eq!(current_pin_size(&env), Some(3));

    // Pins command now reports the persisted pin.
    let mut pins_io = MockIo::new();
    run_cli(
        &argv(&["transparency", "pins", "--env", "development", "--json"]),
        &mut env,
        &mut pins_io,
    )
    .unwrap();
    let pins_json: Value = serde_json::from_str(&pins_io.stdout_str()).unwrap();
    assert_eq!(pins_json["pins"][0]["seenTreeSize"].as_u64(), Some(3));

    // Round 2: grow log to size 5 -> incremental audit checks consistency + inclusion proofs.
    {
        let mut s = state.lock().unwrap();
        let prev_hash = s.entries[2]
            .visible_leaf
            .as_ref()
            .unwrap()
            .commitment_hash()
            .to_owned();
        s.push_visible(device_leaf(3, Some(&prev_hash), 'c'));
        s.push_opaque("other-tenant-leaf-4");
    }
    let mut io2 = MockIo::new();
    run_cli(&json_args, &mut env, &mut io2).unwrap();
    let rep2: Value = serde_json::from_str(&io2.stdout_str()).unwrap();
    assert_eq!(rep2["logs"][0]["previousTreeSize"].as_u64(), Some(3));
    assert_eq!(rep2["logs"][0]["signedTreeSize"].as_u64(), Some(5));
    assert_eq!(rep2["logs"][0]["entriesAudited"].as_u64(), Some(2));
    assert_eq!(rep2["logs"][0]["consistencyVerified"].as_bool(), Some(true));
    assert_eq!(current_pin_size(&env), Some(5));
}

fn audit_args(manifest_arg: &str) -> Vec<String> {
    argv(&[
        "transparency",
        "audit",
        "--env",
        "development",
        "--trust-manifest",
        manifest_arg,
    ])
}

fn assert_audit_refused(
    env: &mut CliEnv<MemoryKeychain, MockMonitorFactory>,
    args: &[String],
    expected_substr: &str,
    expected_pin: Option<u64>,
) {
    let err = run_cli(args, env, &mut MockIo::new()).unwrap_err();
    assert!(
        err.to_string().contains(expected_substr),
        "expected error containing '{expected_substr}', got: {err}"
    );
    assert_eq!(current_pin_size(env), expected_pin);
}

#[test]
fn adversarial_attacks_fail_closed_and_leave_durable_pins_unchanged() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let state = Arc::new(Mutex::new(MockServerState::new(now_secs)));
    {
        let mut s = state.lock().unwrap();
        let v1 = device_leaf(1, None, 'a');
        let v2 = device_leaf(2, Some(v1.commitment_hash()), 'b');
        s.push_visible(v1);
        s.push_visible(v2);
        s.push_opaque("tenant-2");
    }
    let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
    let args = audit_args(&manifest_arg);
    run_cli(&args, &mut env, &mut MockIo::new()).unwrap();
    assert_eq!(current_pin_size(&env), Some(3));

    for (faults, expected) in [
        (
            Faults {
                override_checkpoint_size: Some(2),
                ..Faults::default()
            },
            "rollback",
        ),
        (
            Faults {
                equivocate_root_salt: Some(0x55),
                ..Faults::default()
            },
            "equivocation",
        ),
        (
            Faults {
                witness_age_override_secs: Some(MAX_CHECKPOINT_AGE_SECONDS + 60),
                ..Faults::default()
            },
            "freshness expired",
        ),
        (
            Faults {
                drop_witnessed_checkpoint: true,
                ..Faults::default()
            },
            "no witnessed checkpoint",
        ),
        (
            Faults {
                override_fingerprint: Some("0".repeat(64)),
                ..Faults::default()
            },
            "logKeyFingerprint",
        ),
    ] {
        state.lock().unwrap().faults = faults;
        assert_audit_refused(&mut env, &args, expected, Some(3));
    }

    // Grow log 3 -> 4 and verify forged consistency and inclusion proofs are refused.
    {
        let mut s = state.lock().unwrap();
        let prev = s.entries[1]
            .visible_leaf
            .as_ref()
            .unwrap()
            .commitment_hash()
            .to_owned();
        s.push_visible(device_leaf(3, Some(&prev), 'c'));
        s.faults = Faults {
            corrupt_consistency_proof: true,
            ..Faults::default()
        };
    }
    assert_audit_refused(&mut env, &args, "consistency proof failed", Some(3));

    state.lock().unwrap().faults = Faults {
        corrupt_inclusion_proof: true,
        ..Faults::default()
    };
    assert_audit_refused(&mut env, &args, "inclusion proof failed", Some(3));
}

#[test]
fn refuses_tampered_visible_leaf_broken_lineage_and_post_terminal_sibling() {
    type StateMutator = fn(&mut MockServerState);
    let now_secs = NativeClock.now_ms() / 1_000;

    let cases: [(&str, StateMutator); 3] = [
        ("hash mismatch", |s| {
            let v1 = device_leaf(1, None, 'a');
            let tampered = canonical_text(device_leaf(1, None, 'f').draft()).unwrap();
            s.push_visible(v1);
            s.entries[0].tamper_json = Some(tampered);
        }),
        ("prevHash", |s| {
            s.push_visible(device_leaf(1, None, 'a'));
            s.push_visible(device_leaf(2, Some(&"f".repeat(64)), 'b'));
        }),
        ("terminal leaf", |s| {
            s.push_visible(pop_leaf("user-monitor", '4'));
            s.push_visible(pop_leaf("user-monitor", '5'));
        }),
    ];
    for (expected, populate) in cases {
        let state = Arc::new(Mutex::new(MockServerState::new(now_secs)));
        populate(&mut state.lock().unwrap());
        let (mut env, _tmp, manifest_arg) = setup_saved_env(state);
        assert_audit_refused(&mut env, &audit_args(&manifest_arg), expected, None);
    }
}
