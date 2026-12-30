//! Regression and threat-matrix tests for full replay, pre-existing sync pins,
//! post-audit incremental lineage enforcement, full `tearleads-core` lineage
//! parity, multi-page (>256) scanning, and human-readable audit warnings.

use tearleads_client::repos::transparency_pins::{
    ExpectedTransparencyPin, TransparencyLogPinAdvance, VerifiedCandidateWitnessed,
    advance_transparency_log_pin_cas,
};
use tearleads_core::transparency::{PurgeProofLeaf, TransparencyManifestObjectKind};

use super::*;

type StateMutator = fn(&mut MockServerState);

fn device_leaf_keyed(
    version: u64,
    prev: Option<&str>,
    state_fill: char,
    key_epoch: u64,
    key_fill: char,
) -> TransparencyLeaf {
    let repeat = |c: char| std::iter::repeat_n(c, 64).collect::<String>();
    TransparencyLeaf::UserDeviceStateHead(UserDeviceStateHeadLeaf {
        user_id: "user-monitor".to_owned(),
        device_state_version: version,
        prev_hash: prev.map(ToOwned::to_owned),
        state_hash: repeat(state_fill),
        key_epoch,
        user_encryption_key_fingerprint: repeat(key_fill),
    })
}

fn seed_sync_pin(env: &CliEnv<MemoryKeychain, MockMonitorFactory>, state: &MockServerState) {
    let ident = make_identity(0x5a).unwrap();
    let mut store = NativeAccountStore::open_persistent(
        env.data_dir.as_deref().unwrap(),
        TargetName::Development,
        &ident.fingerprint,
        &ident.secret_key,
        0,
    )
    .unwrap();
    let cp = state.signed_and_witnessed();
    let (_, quorum) = state
        .manifest()
        .global_log
        .verify_witnessed_checkpoint(&cp, state.now_secs)
        .unwrap();
    let _ = advance_transparency_log_pin_cas(
        store.db_mut(),
        &TransparencyLogPinAdvance {
            expected: &ExpectedTransparencyPin::from_pin(None),
            candidate_seen: &cp,
            candidate_witnessed: Some(VerifiedCandidateWitnessed {
                checkpoint: &cp,
                quorum: &quorum,
            }),
            now_unix_seconds: state.now_secs,
            updated_at: "2026-12-30T00:00:00.000Z",
        },
    )
    .unwrap();
}

#[test]
fn pre_pinned_sync_log_still_audits_all_entries_and_catches_pre_pin_tampering() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let state = Arc::new(Mutex::new(MockServerState::new(now_secs)));
    {
        let mut s = state.lock().unwrap();
        let v1 = device_leaf(1, None, 'a');
        let v2 = device_leaf(2, Some(v1.commitment_hash()), 'b');
        s.push_visible(v1);
        s.push_visible(v2);
    }
    let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
    // Simulate normal sync advancing the pin to tree_size=2 without scanning /entries.
    seed_sync_pin(&env, &state.lock().unwrap());
    assert_eq!(current_pin_size(&env), Some(2));

    // Tamper leaf 0 (behind the existing sync pin): audit must still scan 0..2 and refuse!
    {
        let mut s = state.lock().unwrap();
        let tampered = canonical_text(device_leaf(1, None, 'f').draft()).unwrap();
        s.entries[0].tamper_json = Some(tampered);
    }
    assert_audit_refused(
        &mut env,
        &audit_args(&manifest_arg),
        "hash mismatch",
        Some(2),
    );

    // Restore honest leaf 0: audit scans all 2 entries and verifies full Merkle root.
    state.lock().unwrap().entries[0].tamper_json = None;
    let mut json_args = audit_args(&manifest_arg);
    json_args.push("--json".to_owned());
    let mut io = MockIo::new();
    run_cli(&json_args, &mut env, &mut io).unwrap();
    let rep: Value = serde_json::from_str(&io.stdout_str()).unwrap();
    assert_eq!(rep["logs"][0]["entriesAudited"].as_u64(), Some(2));
    assert_eq!(rep["logs"][0]["merkleRootVerified"].as_bool(), Some(true));
}

#[test]
fn post_audit_incremental_appends_enforce_full_lineage_from_genesis() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let cases: [(&str, StateMutator); 3] = [
        ("prevHash", |s| {
            // Bogus prevHash appended after first audit pinned size=2.
            s.push_visible(device_leaf(3, Some(&"f".repeat(64)), 'c'));
        }),
        ("must advance", |s| {
            // Rolled-back version (v2 repeating after v2) citing the prior tip after first audit pinned size=3.
            let prev = s.entries[2]
                .visible_leaf
                .as_ref()
                .unwrap()
                .commitment_hash()
                .to_owned();
            s.push_visible(device_leaf_keyed(2, Some(&prev), 'd', 2, '2'));
        }),
        ("terminal", |s| {
            // Second root_identity_pop appended after first audit already saw one at index 0.
            s.push_visible(pop_leaf("user-monitor", '9'));
        }),
    ];

    for (expected, mutate) in cases {
        let state = Arc::new(Mutex::new(MockServerState::new(now_secs)));
        {
            let mut s = state.lock().unwrap();
            s.push_visible(pop_leaf("user-monitor", '4'));
            let v1 = device_leaf_keyed(1, None, 'a', 1, '1');
            let v2 = device_leaf_keyed(2, Some(v1.commitment_hash()), 'b', 2, '2');
            s.push_visible(v1);
            s.push_visible(v2);
        }
        let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
        let args = audit_args(&manifest_arg);
        run_cli(&args, &mut env, &mut MockIo::new()).unwrap();
        assert_eq!(current_pin_size(&env), Some(3));

        mutate(&mut state.lock().unwrap());
        assert_audit_refused(&mut env, &args, expected, Some(3));
    }
}

#[test]
fn core_lineage_rules_reject_key_swap_skipped_version_non_v1_start_and_orphan_purge() {
    let now_secs = NativeClock.now_ms() / 1_000;

    let cases: [(&str, StateMutator); 4] = [
        ("key fingerprint changed without advancing keyEpoch", |s| {
            let v1 = device_leaf_keyed(1, None, 'a', 1, '1');
            let v2 = device_leaf_keyed(2, Some(v1.commitment_hash()), 'b', 1, '2');
            s.push_visible(v1);
            s.push_visible(v2);
        }),
        ("must increment by 1", |s| {
            let v1 = device_leaf_keyed(1, None, 'a', 1, '1');
            let v3 = device_leaf_keyed(3, Some(v1.commitment_hash()), 'b', 2, '2');
            s.push_visible(v1);
            s.push_visible(v3);
        }),
        ("must start at 1", |s| {
            let prior = "0".repeat(64);
            s.push_visible(device_leaf_keyed(2, Some(&prior), 'a', 1, '1'));
        }),
        ("requires a prior logged access_manifest_head", |s| {
            let repeat = |c: char| std::iter::repeat_n(c, 64).collect::<String>();
            s.push_visible(TransparencyLeaf::PurgeProof(PurgeProofLeaf {
                object_kind: TransparencyManifestObjectKind::Document,
                object_id: "doc-orphan".to_owned(),
                organization_id: "org-personal".to_owned(),
                prev_hash: repeat('1'),
                event_hash: repeat('2'),
                source_container_id: None,
            }));
        }),
    ];

    for (expected, populate) in cases {
        let state = Arc::new(Mutex::new(MockServerState::new(now_secs)));
        populate(&mut state.lock().unwrap());
        let (mut env, _tmp, manifest_arg) = setup_saved_env(state);
        assert_audit_refused(&mut env, &audit_args(&manifest_arg), expected, None);
    }
}

#[test]
fn multi_page_audit_exceeds_256_entries_and_surfaces_withheld_orgs_in_text_report() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let state = Arc::new(Mutex::new(MockServerState::new(now_secs)));
    {
        let mut s = state.lock().unwrap();
        s.faults.withheld_orgs = vec!["org-2fa-locked".to_owned()];
        s.push_visible(pop_leaf("user-monitor", '4'));
        for i in 0..270 {
            s.push_opaque(&format!("opaque-entry-{i}"));
        }
    }
    let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
    let mut io = MockIo::new();
    run_cli(&audit_args(&manifest_arg), &mut env, &mut io).unwrap();
    let out = io.stdout_str();
    assert!(out.contains("entries=0..271"), "unexpected report:\n{out}");
    assert!(
        out.contains("root_verified=true"),
        "unexpected report:\n{out}"
    );
    assert!(
        out.contains("consistency_verified=false"),
        "unexpected report:\n{out}"
    );
    assert!(
        out.contains("org-2fa-locked"),
        "expected withheld org warning in text report:\n{out}"
    );
    assert_eq!(current_pin_size(&env), Some(271));
}
