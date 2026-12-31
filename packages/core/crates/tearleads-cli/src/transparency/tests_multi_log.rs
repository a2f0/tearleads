//! Coverage for lagging witnesses (`witnessed->signed`), witnessed-pin
//! rollback, non-empty genesis anchors (`genesis->signed`), two-log org-shard
//! manifests with per-log advancing clock, unexplained org-shard opaque leaves,
//! and mid-scan visibility-change recovery.

use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::list_transparency_log_pins;
use tearleads_core::transparency::{AccessManifestHeadLeaf, TransparencyManifestObjectKind};
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};

use crate::trace::Tracer;
use crate::transparency::audit::audit_manifest_logs;
use crate::transparency::report::write_audit_report;

use super::*;

const SHARD_ORG_ID: &str = "org-shard-1";
const SHARD_LOG_ID: &str = "transparency.tearleads.com/v1/local/shards/org-shard-1";

fn org_manifest_leaf(org_id: &str, epoch: u64, prev: Option<&str>, fill: char) -> TransparencyLeaf {
    let repeat = |c: char| std::iter::repeat_n(c, 64).collect::<String>();
    TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind: TransparencyManifestObjectKind::Container,
        object_id: "ctr-shard-1".to_owned(),
        organization_id: org_id.to_owned(),
        epoch,
        prev_hash: prev.map(ToOwned::to_owned),
        manifest_hash: repeat(fill),
    })
}

fn incidents_for(env: &CliEnv<MemoryKeychain, MockMonitorFactory>) -> Vec<String> {
    let mut store = open_test_store(env);
    list_security_incidents(store.db_mut(), 50)
        .unwrap()
        .into_iter()
        .map(|inc| inc.code)
        .collect()
}

fn verify_corrupt_then_honest_consistency(
    state: &Arc<Mutex<MockServerState>>,
    env: &mut CliEnv<MemoryKeychain, MockMonitorFactory>,
    json_args: &[String],
    expected_label: &str,
) -> Value {
    state.lock().unwrap().faults.consistency_fault = ConsistencyFault::Corrupt;
    assert_audit_refused(env, json_args, expected_label, None);
    assert!(incidents_for(env).contains(&"hash_mismatch".to_owned()));

    state.lock().unwrap().faults.consistency_fault = ConsistencyFault::None;
    let mut io = MockIo::new();
    run_cli(json_args, env, &mut io).unwrap();
    serde_json::from_str(&io.stdout_str()).unwrap()
}

#[test]
fn lagging_witness_checks_consistency_and_witnessed_pin_rollback() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let state = state_with_device_chain(now_secs, 3);
    // Signed at size 3, witnessed lagging at size 2 -> exercises witnessed->signed proof.
    state.lock().unwrap().faults.witnessed_size_override = Some(2);
    let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
    let mut json_args = audit_args(&manifest_arg);
    json_args.push("--json".to_owned());

    let rep =
        verify_corrupt_then_honest_consistency(&state, &mut env, &json_args, "witnessed->signed");
    assert_eq!(rep["logs"][0]["signedTreeSize"].as_u64(), Some(3));
    assert_eq!(rep["logs"][0]["witnessedTreeSize"].as_u64(), Some(2));
    assert_eq!(rep["logs"][0]["consistencyVerified"].as_bool(), Some(true));
    assert_eq!(
        rep["logs"][0]["consistencyStatus"].as_str(),
        Some("verified")
    );
    assert_eq!(current_pin_size(&env), Some(3));

    // Witnessed checkpoint rollback (witnessed 2 -> 1 while signed stays 3) refuses + records rollback!
    state.lock().unwrap().faults.witnessed_size_override = Some(1);
    assert_audit_refused(
        &mut env,
        &json_args,
        "rollback detected on witnessed checkpoint",
        Some(3),
    );
    assert!(incidents_for(&env).contains(&"rollback".to_owned()));
}

#[test]
fn non_empty_genesis_anchor_enforces_genesis_to_signed_consistency() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let state = state_with_device_chain(now_secs, 3);
    {
        let mut s = state.lock().unwrap();
        s.push_visible(pop_leaf("user-monitor", '4'));
        // Genesis occupies [0, 1) with a single unique objectKey; post-genesis advances to size 4.
        s.genesis_tree_size = 1;
    }
    let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
    let mut json_args = audit_args(&manifest_arg);
    json_args.push("--json".to_owned());

    let rep =
        verify_corrupt_then_honest_consistency(&state, &mut env, &json_args, "genesis->signed");
    assert_eq!(rep["logs"][0]["signedTreeSize"].as_u64(), Some(4));
    assert_eq!(rep["logs"][0]["consistencyVerified"].as_bool(), Some(true));
    assert_eq!(rep["logs"][0]["merkleRootVerified"].as_bool(), Some(true));
}

struct SteppingClock {
    calls: AtomicUsize,
    t0_ms: u64,
    t1_ms: u64,
}

impl ClockPort for SteppingClock {
    fn now_ms(&self) -> u64 {
        // Log 1 reads t0_ms; log 2 (after slow log-1 replay) reads t1_ms (+10m).
        if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
            self.t0_ms
        } else {
            self.t1_ms
        }
    }
}

#[test]
fn two_log_shard_manifest_warns_on_opaque_shard_leaves_and_refreshes_clock_per_log() {
    let base_secs: u64 = 1_750_000_000;
    let shard_secs: u64 = base_secs + 600; // 10 minutes later (> 5m MAX_CLOCK_SKEW_SECONDS)

    let mut global = MockServerState::new(base_secs);
    global.push_visible(pop_leaf("user-monitor", '4'));

    let mut shard = MockServerState::new_for_log(SHARD_LOG_ID, 0x61, shard_secs);
    shard.push_visible(org_manifest_leaf(SHARD_ORG_ID, 1, None, 'a'));
    shard.push_opaque("unexplained-shard-opaque-leaf");
    let _ = global.org_shards.insert(SHARD_ORG_ID.to_owned(), shard);

    let manifest = global.manifest();
    manifest.validate().unwrap();
    let state = Arc::new(Mutex::new(global));

    let audit_clock = SteppingClock {
        calls: AtomicUsize::new(0),
        t0_ms: base_secs * 1_000,
        t1_ms: shard_secs * 1_000,
    };
    let mut http = MockMonitorPort {
        state: Arc::clone(&state),
    };
    let http_clock = NativeClock;
    let mut client = SyncHttpClient::new("http://localhost:3001", &mut http, &http_clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: "user-monitor".to_owned(),
            token: "tok-monitor".to_owned(),
            issued_at_ms: base_secs * 1_000,
            login_ws_ticket: None,
        })
        .unwrap();
    let mut store =
        NativeAccountStore::open_ephemeral(TargetName::Development, "fp-multi-log", 0).unwrap();
    let tracer = Tracer::disabled();

    let report = audit_manifest_logs(
        &mut client,
        &manifest,
        store.db_mut(),
        "http://localhost:3001",
        &audit_clock,
        &tracer,
    )
    .unwrap();

    assert_eq!(report.logs.len(), 2);
    assert_eq!(report.logs[0].log_id, LOG_ID);
    assert_eq!(report.logs[1].log_id, SHARD_LOG_ID);
    assert_eq!(
        report.logs[1].organization_id.as_deref(),
        Some(SHARD_ORG_ID)
    );
    assert_eq!(report.logs[1].opaque_entries_count, 1);

    // Both global and shard pins were persisted.
    let pins = list_transparency_log_pins(store.db_mut()).unwrap();
    assert_eq!(pins.len(), 2);

    // Human-readable & JSON reports flag incomplete shard visibility explicitly.
    let mut text_io = MockIo::new();
    write_audit_report(&report, false, &mut text_io).unwrap();
    assert!(
        text_io
            .stdout_str()
            .contains("WARNING: org shard 'transparency.tearleads.com/v1/local/shards/org-shard-1' returned 1 opaque"),
        "expected shard opaque warning:\n{}",
        text_io.stdout_str()
    );

    let mut json_io = MockIo::new();
    write_audit_report(&report, true, &mut json_io).unwrap();
    let parsed: Value = serde_json::from_str(&json_io.stdout_str()).unwrap();
    assert_eq!(
        parsed["logs"][0]["incompleteShardVisibility"].as_bool(),
        Some(false)
    );
    assert_eq!(
        parsed["logs"][1]["incompleteShardVisibility"].as_bool(),
        Some(true)
    );
}

#[test]
fn retries_once_from_index_zero_when_visibility_changes_mid_scan() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let state = state_with_device_chain(now_secs, 2);
    // Attempt 1 serves index 0 as opaque and index 1 as visible (simulating mid-scan
    // visibility unlock), causing lineage v2-without-v1; single retry from 0 succeeds.
    state.lock().unwrap().faults.hide_first_scan_index = Some(0);
    let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
    let mut io = MockIo::new();
    run_cli(&audit_args(&manifest_arg), &mut env, &mut io).unwrap();
    assert_eq!(current_pin_size(&env), Some(2));
    assert_eq!(
        state
            .lock()
            .unwrap()
            .entries_requests
            .load(Ordering::SeqCst),
        2
    );
}

#[test]
fn global_log_failure_does_not_skip_auditing_org_shards() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let mut global = MockServerState::new(now_secs);
    global.push_visible(pop_leaf("user-monitor", '4'));
    let mut shard = MockServerState::new_for_log(SHARD_LOG_ID, 0x71, now_secs);
    let m1 = org_manifest_leaf(SHARD_ORG_ID, 1, None, 'a');
    let m2 = org_manifest_leaf(SHARD_ORG_ID, 2, Some(m1.commitment_hash()), 'b');
    shard.push_visible(m1);
    shard.push_visible(m2);
    let _ = global.org_shards.insert(SHARD_ORG_ID.to_owned(), shard);
    let manifest = global.manifest();
    manifest.validate().unwrap();

    let state = Arc::new(Mutex::new(global));
    let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
    let args = audit_args(&manifest_arg);
    run_cli(&args, &mut env, &mut MockIo::new()).unwrap();

    // Now break global log (stale witness) AND roll back org shard (2 -> 1).
    {
        let mut s = state.lock().unwrap();
        s.faults.witness_age_override_secs = Some(MAX_CHECKPOINT_AGE_SECONDS + 60);
        s.org_shards
            .get_mut(SHARD_ORG_ID)
            .unwrap()
            .faults
            .override_checkpoint_size = Some(1);
    }
    let err = run_cli(&args, &mut env, &mut MockIo::new()).unwrap_err();
    let msg = err.to_string();
    assert!(
        msg.contains("freshness expired"),
        "expected global error: {msg}"
    );
    assert!(
        msg.contains("rollback"),
        "expected shard rollback error: {msg}"
    );
    assert!(
        incidents_for(&env).contains(&"rollback".to_owned()),
        "expected shard rollback incident even though global log failed"
    );
}
