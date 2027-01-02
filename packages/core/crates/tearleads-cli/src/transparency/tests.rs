#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::transparency_pins::list_transparency_log_pins;
use tearleads_core::encode_lower_hex;
use tearleads_core::keying::canonical_text;
use tearleads_core::transparency::test_log::TestLog;
use tearleads_core::transparency::{
    Digest, GenesisSnapshotAnchor, MAX_CHECKPOINT_AGE_SECONDS, RootIdentityPopLeaf,
    SignedTransparencyCheckpoint, SourceCheckpointAnchor, TransparencyDeploymentTier,
    TransparencyLeaf, TransparencyTrustManifest, UserDeviceStateHeadLeaf, rfc6962_leaf_hash,
    rfc6962_merkle_root, serialize_transparency_trust_manifest,
};
use tearleads_engine::keyring::format_unix_ms_iso8601;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeClock;
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;

use crate::args::{Command, TransparencyCommand, parse_cli_args};
use crate::error::CliError;
use crate::io_ctx::{CliEnv, HttpPortFactory};
use crate::runner::run_cli;
use crate::test_support::{
    MockIo, TempDirGuard, argv, env_with_keys, make_identity, run_on, run_stdout,
};

const LOG_ID: &str = "transparency.tearleads.com/v1/local";
const WITNESS_ID: &str = "witness.local.test/v1";

#[derive(Clone)]
struct MockLogEntry {
    leaf_hash: Digest,
    visible_leaf: Option<TransparencyLeaf>,
    tamper_json: Option<String>,
}

#[derive(Clone, Copy, Default)]
enum ConsistencyFault {
    #[default]
    None,
    Corrupt,
    Truncate,
}

#[derive(Clone, Copy, Default)]
enum CheckpointSlotFault {
    #[default]
    Normal,
    DropWitnessed,
    MalformedWitnessed,
    NullSigned,
    MismatchedTopLevelLogId,
}

#[derive(Clone, Default)]
struct Faults {
    override_fingerprint: Option<String>,
    slot_fault: CheckpointSlotFault,
    witness_age_override_secs: Option<u64>,
    consistency_fault: ConsistencyFault,
    corrupt_opaque_entry_hash: bool,
    override_checkpoint_size: Option<usize>,
    witnessed_size_override: Option<usize>,
    equivocate_root_salt: Option<u8>,
    witnessed_root_salt: Option<u8>,
    witnessed_map_root: Option<String>,
    withheld_orgs: Vec<String>,
    hide_first_scan_index: Option<u64>,
}

struct MockServerState {
    log: TestLog,
    entries: Vec<MockLogEntry>,
    faults: Faults,
    now_secs: u64,
    entries_requests: AtomicUsize,
    org_shards: BTreeMap<String, MockServerState>,
}

impl MockServerState {
    fn new(now_secs: u64) -> Self {
        Self::new_for_log(LOG_ID, 0x41, now_secs)
    }

    fn new_for_log(log_id: &str, key_seed_byte: u8, now_secs: u64) -> Self {
        let witness = (WITNESS_ID, key_seed_byte.wrapping_add(2));
        let log = TestLog::new(log_id, key_seed_byte, &[witness]);
        Self {
            log: log.with_c2sp_key(key_seed_byte.wrapping_add(1)),
            entries: Vec::new(),
            faults: Faults::default(),
            now_secs,
            entries_requests: AtomicUsize::new(0),
            org_shards: BTreeMap::new(),
        }
    }

    /// Makes the first `tree_size` entries those of an earlier log.
    fn start_from_earlier_log(&mut self, tree_size: usize) {
        let first = self.log.checkpoint(tree_size, None, None).unsigned;
        self.log.trusted.genesis_anchor = GenesisSnapshotAnchor {
            tree_size: first.tree_size,
            log_root: first.log_root.clone(),
            source_checkpoint: Some(SourceCheckpointAnchor {
                log_id: format!("{}/prev", first.log_id),
                tree_size: first.tree_size,
                log_root: first.log_root,
                break_glass_dr: false,
            }),
        };
    }

    fn manifest(&self) -> TransparencyTrustManifest {
        let shards: Vec<_> = self
            .org_shards
            .iter()
            .map(|(org_id, shard)| (org_id.as_str(), &shard.log))
            .collect();
        self.log
            .manifest(TransparencyDeploymentTier::Local, &shards)
    }

    fn push_entry(&mut self, leaf_hash: Digest, visible_leaf: Option<TransparencyLeaf>) {
        self.log.append_hash(leaf_hash);
        self.entries.push(MockLogEntry {
            leaf_hash,
            visible_leaf,
            tamper_json: None,
        });
    }

    fn push_visible(&mut self, leaf: TransparencyLeaf) {
        self.push_entry(leaf.leaf_hash().unwrap(), Some(leaf));
    }

    /// The hash by which a later leaf names the visible leaf at `index`.
    fn commitment_at(&self, index: usize) -> String {
        let leaf = self.entries[index].visible_leaf.as_ref().unwrap();
        leaf.commitment_hash().to_owned()
    }

    fn push_opaque(&mut self, label: &str) {
        self.push_entry(rfc6962_leaf_hash(label.as_bytes()), None);
    }

    fn checkpoint_at(
        &self,
        size: usize,
        salt: Option<u8>,
        map_root: Option<String>,
    ) -> SignedTransparencyCheckpoint {
        let mut hashes: Vec<Digest> = self.entries[..size].iter().map(|e| e.leaf_hash).collect();
        if let Some(s) = salt
            && let Some(last) = hashes.last_mut()
        {
            last[0] ^= s;
        }
        let root_hex = encode_lower_hex(&rfc6962_merkle_root(&hashes));
        let issued_at = format_unix_ms_iso8601(self.now_secs * 1_000);
        let cosig_ts = self
            .now_secs
            .saturating_sub(self.faults.witness_age_override_secs.unwrap_or(5));
        self.log
            .at(&issued_at)
            .sign(size as u64, root_hex, map_root, Some(cosig_ts))
    }

    fn signed_and_witnessed(&self) -> SignedTransparencyCheckpoint {
        let size = self
            .faults
            .override_checkpoint_size
            .unwrap_or(self.entries.len());
        self.checkpoint_at(size, self.faults.equivocate_root_salt, None)
    }

    fn target_log_for_path<'a>(&'a self, path: &str) -> &'a Self {
        let encoded_prefix = "/transparency/logs/";
        if let Some(rest) = path.strip_prefix(encoded_prefix)
            && let Some(seg) = rest.split('/').next()
        {
            for shard in self.org_shards.values() {
                if super::http::encode_log_id_segment(&shard.log.trusted.log_id) == seg {
                    return shard;
                }
            }
        }
        self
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
            p if p.ends_with("/checkpoint") => self.target_log_for_path(p).handle_checkpoint(),
            p if p.contains("/proofs/consistency?") => {
                self.target_log_for_path(p).handle_consistency(p)
            }
            p if p.contains("/entries?") => self.target_log_for_path(p).handle_entries(p),
            _ => (404, json!({ "error": format!("unhandled path: {path}") })),
        };
        HttpResponse {
            status,
            headers: Vec::new(),
            body: body.to_string().into_bytes(),
        }
    }

    fn handle_checkpoint(&self) -> (u16, Value) {
        let trusted = &self.log.trusted;
        let cp = self.signed_and_witnessed();
        let cp_val: Value = match self.faults.slot_fault {
            CheckpointSlotFault::NullSigned => Value::Null,
            _ => serde_json::from_str(&cp.to_canonical_json().unwrap()).unwrap(),
        };
        let (witnessed_val, witnessed_size) = match self.faults.slot_fault {
            CheckpointSlotFault::DropWitnessed => (Value::Null, 0),
            CheckpointSlotFault::MalformedWitnessed => (json!({}), 0),
            _ => {
                if let Some(w_size) = self.faults.witnessed_size_override {
                    let w_cp = self.checkpoint_at(
                        w_size,
                        self.faults.witnessed_root_salt,
                        self.faults.witnessed_map_root.clone(),
                    );
                    let w_val: Value =
                        serde_json::from_str(&w_cp.to_canonical_json().unwrap()).unwrap();
                    (w_val, w_cp.unsigned.tree_size)
                } else {
                    let w_val: Value =
                        serde_json::from_str(&cp.to_canonical_json().unwrap()).unwrap();
                    (w_val, cp.unsigned.tree_size)
                }
            }
        };
        let fp = self
            .faults
            .override_fingerprint
            .clone()
            .unwrap_or_else(|| trusted.log_key_fingerprint());
        let source_cp_val =
            trusted
                .genesis_anchor
                .source_checkpoint
                .as_ref()
                .map_or(Value::Null, |src| {
                    json!({
                        "sourceLogId": src.log_id,
                        "sourceTreeSize": src.tree_size,
                        "sourceLogRoot": src.log_root,
                        "breakGlassDr": src.break_glass_dr,
                    })
                });
        let top_level_log_id = match self.faults.slot_fault {
            CheckpointSlotFault::MismatchedTopLevelLogId => "transparency.tearleads.com/v1/other",
            _ => trusted.log_id.as_str(),
        };
        (
            200,
            json!({
                "logId": top_level_log_id,
                "status": "active",
                "logKeyFingerprint": fp,
                "c2spLogVkey": null,
                "genesisTreeSize": trusted.genesis_anchor.tree_size,
                "genesisLogRoot": trusted.genesis_anchor.log_root,
                "sourceCheckpoint": source_cp_val,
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
        let [first, second] =
            ["first", "second"].map(|key| usize::try_from(query_u64(query, key)).unwrap());
        let mut proof = self.log.consistency(first, second);
        match self.faults.consistency_fault {
            ConsistencyFault::None => {}
            ConsistencyFault::Truncate => proof.clear(),
            ConsistencyFault::Corrupt => {
                if let Some(node) = proof.first_mut() {
                    *node = hex64('f');
                }
            }
        }
        (
            200,
            json!({
                "logId": self.log.trusted.log_id,
                "firstTreeSize": first,
                "secondTreeSize": second,
                "nodeHashes": proof,
            }),
        )
    }

    fn handle_entries(&self, path: &str) -> (u16, Value) {
        let req_num = self.entries_requests.fetch_add(1, Ordering::SeqCst);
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
            let mut hash_bytes = entry.leaf_hash;
            if self.faults.corrupt_opaque_entry_hash && entry.visible_leaf.is_none() {
                hash_bytes[0] ^= 0xff;
            }
            let hash_hex = encode_lower_hex(&hash_bytes);
            let hide_this = req_num == 0 && self.faults.hide_first_scan_index == Some(idx);
            if !hide_this && let Some(leaf) = &entry.visible_leaf {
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
                "logId": self.log.trusted.log_id,
                "treeSize": total,
                "startIndex": start,
                "hasMore": has_more,
                "nextStartIndex": if has_more { json!(end) } else { Value::Null },
                "entries": items,
                "twoFactorWithheldOrganizationIds": self.faults.withheld_orgs,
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

type MonitorEnv = CliEnv<MemoryKeychain, MockMonitorFactory>;

fn hex64(fill: char) -> String {
    std::iter::repeat_n(fill, 64).collect()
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
    TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: hex64('1'),
        root_recovery_key_fingerprint: hex64('2'),
        identity_bundle_fingerprint: hex64('3'),
        statement_hash: hex64(stmt_fill),
    })
}

fn setup_saved_env(state: Arc<Mutex<MockServerState>>) -> (MonitorEnv, TempDirGuard, String) {
    let tmp = TempDirGuard::new("transparency-monitor").unwrap();
    let ident = make_identity(0x5a).unwrap();
    let keychain = MemoryKeychain::new();
    let key_store = RecoveryKeyStore::new(keychain);
    ident
        .save_in(
            &key_store,
            TargetName::Development,
            "user-monitor",
            "monitor",
        )
        .unwrap();
    let manifest_json =
        serialize_transparency_trust_manifest(&state.lock().unwrap().manifest()).unwrap();
    let manifest_path = tmp.path().join("manifest.json");
    fs::write(&manifest_path, manifest_json).unwrap();
    let env = env_with_keys(
        key_store,
        MockMonitorFactory { state },
        Some(tmp.path().to_path_buf()),
    );
    (env, tmp, manifest_path.to_string_lossy().into_owned())
}

fn open_test_store(env: &MonitorEnv) -> NativeAccountStore {
    let ident = make_identity(0x5a).unwrap();
    NativeAccountStore::open_persistent(
        env.data_dir.as_deref().unwrap(),
        TargetName::Development,
        &ident.fingerprint,
        &ident.secret_key,
        0,
    )
    .unwrap()
}

fn current_pin_size(env: &MonitorEnv) -> Option<u64> {
    let mut store = open_test_store(env);
    list_transparency_log_pins(store.db_mut())
        .unwrap()
        .first()
        .map(|p| p.latest_seen_checkpoint.unsigned.tree_size)
}

/// A server whose log holds what `populate` puts there.
fn state_with(
    now_secs: u64,
    populate: impl FnOnce(&mut MockServerState),
) -> Arc<Mutex<MockServerState>> {
    let mut s = MockServerState::new(now_secs);
    populate(&mut s);
    Arc::new(Mutex::new(s))
}

fn state_with_device_chain(now_secs: u64, count: u64) -> Arc<Mutex<MockServerState>> {
    let mut s = MockServerState::new(now_secs);
    let mut prev: Option<String> = None;
    for v in 1..=count {
        let fill = char::from_digit(u32::try_from((9 + v) % 16).unwrap(), 16).unwrap();
        let leaf = device_leaf(v, prev.as_deref(), fill);
        prev = Some(leaf.commitment_hash().to_owned());
        s.push_visible(leaf);
    }
    Arc::new(Mutex::new(s))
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

    let out = run_stdout(
        &mut env,
        &[
            "transparency",
            "verify-manifest",
            "--trust-manifest",
            &manifest_arg,
            "--json",
        ],
    )
    .unwrap();
    let json_val: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(json_val["status"].as_str(), Some("valid"));
    assert_eq!(json_val["tier"].as_str(), Some("local"));
    assert_eq!(json_val["globalLog"]["logId"].as_str(), Some(LOG_ID));

    let bad_path = tmp.path().join("bad.json");
    fs::write(&bad_path, r#"{"version":99}"#).unwrap();
    let bad_err = run_stdout(
        &mut env,
        &[
            "transparency",
            "verify-manifest",
            "--trust-manifest",
            &bad_path.to_string_lossy(),
        ],
    )
    .unwrap_err();
    assert!(
        bad_err
            .to_string()
            .contains("invalid transparency trust manifest")
    );

    let pins_io = run_on(
        &mut env,
        MockIo::new(),
        &["transparency", "pins", "--env", "development"],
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
    let state = state_with(now_secs, |s| {
        let v1 = device_leaf(1, None, 'a');
        let v2 = device_leaf(2, Some(v1.commitment_hash()), 'b');
        s.push_visible(v1);
        s.push_opaque("other-tenant-leaf-1");
        s.push_visible(v2);
    });
    let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));

    // Round 1: cold audit from genesis -> size 3 verifies full RFC 6962 root & lineage.
    let json_args = json_audit_args(&manifest_arg);
    let rep1 = audit_report(&mut env, &json_args);
    assert_eq!(rep1["status"].as_str(), Some("verified"));
    assert_eq!(rep1["apiOrigin"], TargetName::Development.api_origin());
    assert_eq!(rep1["logs"][0]["signedTreeSize"].as_u64(), Some(3));
    assert_eq!(rep1["logs"][0]["entriesAudited"].as_u64(), Some(3));
    assert_eq!(rep1["logs"][0]["visibleEntriesVerified"].as_u64(), Some(2));
    assert_eq!(rep1["logs"][0]["opaqueEntriesCount"].as_u64(), Some(1));
    assert_eq!(rep1["logs"][0]["merkleRootVerified"].as_bool(), Some(true));
    assert_eq!(current_pin_size(&env), Some(3));

    // Pins command now reports the persisted pin.
    let pins_out = run_stdout(
        &mut env,
        &["transparency", "pins", "--env", "development", "--json"],
    )
    .unwrap();
    let pins_json: Value = serde_json::from_str(&pins_out).unwrap();
    assert_eq!(pins_json["pins"][0]["seenTreeSize"].as_u64(), Some(3));

    // Round 2: grow log to size 5 -> audit checks consistency + full 0..5 root & lineage replay.
    {
        let mut s = state.lock().unwrap();
        let prev_hash = s.commitment_at(2);
        s.push_visible(device_leaf(3, Some(&prev_hash), 'c'));
        s.push_opaque("other-tenant-leaf-4");
    }
    let rep2 = audit_report(&mut env, &json_args);
    assert_eq!(rep2["logs"][0]["previousTreeSize"].as_u64(), Some(3));
    assert_eq!(rep2["logs"][0]["signedTreeSize"].as_u64(), Some(5));
    assert_eq!(rep2["logs"][0]["entriesAudited"].as_u64(), Some(5));
    assert_eq!(rep2["logs"][0]["consistencyVerified"].as_bool(), Some(true));
    assert_eq!(rep2["logs"][0]["merkleRootVerified"].as_bool(), Some(true));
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

fn json_audit_args(manifest_arg: &str) -> Vec<String> {
    let mut args = audit_args(manifest_arg);
    args.push("--json".to_owned());
    args
}

/// Runs the audit that `json_args` ask for, and returns its report.
fn audit_report(env: &mut MonitorEnv, json_args: &[String]) -> Value {
    let mut io = MockIo::new();
    run_cli(json_args, env, &mut io).unwrap();
    serde_json::from_str(&io.stdout_str()).unwrap()
}

/// A saved account that has passed one audit of the log, and the arguments for the next one.
fn audited_env(state: &Arc<Mutex<MockServerState>>) -> (MonitorEnv, TempDirGuard, Vec<String>) {
    let (mut env, tmp, manifest_arg) = setup_saved_env(Arc::clone(state));
    let args = audit_args(&manifest_arg);
    run_cli(&args, &mut env, &mut MockIo::new()).unwrap();
    (env, tmp, args)
}

fn assert_audit_refused(
    env: &mut MonitorEnv,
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

#[path = "tests_multi_log.rs"]
mod tests_multi_log;
#[path = "tests_security.rs"]
mod tests_security;
