//! Regression and threat-matrix tests for full replay, pre-existing sync pins,
//! post-audit incremental lineage enforcement, full `tearleads-core` lineage
//! parity, multi-page (>256) scanning, and human-readable audit warnings.

use tearleads_client::repos::incidents::{SecurityIncidentRecord, list_security_incidents};
use tearleads_client::repos::transparency_pins::{
    ExpectedTransparencyPin, TransparencyLogPinAdvance, VerifiedCandidateWitnessed,
    advance_transparency_log_pin_cas,
};
use tearleads_core::transparency::{PurgeProofLeaf, TransparencyManifestObjectKind};

use super::*;

type StateMutator = fn(&mut MockServerState);

fn current_incidents(
    env: &CliEnv<MemoryKeychain, MockMonitorFactory>,
) -> Vec<SecurityIncidentRecord> {
    let mut store = open_test_store(env);
    list_security_incidents(store.db_mut(), 50).unwrap()
}

fn assert_has_audit_incident(env: &CliEnv<MemoryKeychain, MockMonitorFactory>, code: &str) {
    let incidents = current_incidents(env);
    assert!(
        incidents
            .iter()
            .any(|inc| inc.code == code && inc.operation == "transparency.audit"),
        "expected '{code}' transparency.audit incident, got: {incidents:?}"
    );
}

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
    let mut store = open_test_store(env);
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
    let state = state_with_device_chain(now_secs, 2);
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
    assert_eq!(
        rep["logs"][0]["consistencyStatus"].as_str(),
        Some("not_applicable")
    );
}

#[test]
fn post_audit_incremental_appends_enforce_full_lineage_from_genesis() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let cases: [(&str, StateMutator); 3] = [
        ("prevHash", |s| {
            // Bogus prevHash appended after first audit pinned size=3.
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
        out.contains("consistency=not_applicable"),
        "unexpected report:\n{out}"
    );
    assert!(
        out.contains("org-2fa-locked"),
        "expected withheld org warning in text report:\n{out}"
    );
    assert_eq!(current_pin_size(&env), Some(271));
}

#[test]
fn rollback_equivocation_and_consistency_failures_persist_security_incidents() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let state = state_with_device_chain(now_secs, 2);
    let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
    let args = audit_args(&manifest_arg);
    run_cli(&args, &mut env, &mut MockIo::new()).unwrap();
    assert_eq!(current_incidents(&env).len(), 0);

    // 1. Signed rollback -> durable security_incidents row with code="rollback".
    state.lock().unwrap().faults = Faults {
        override_checkpoint_size: Some(1),
        ..Faults::default()
    };
    assert_audit_refused(&mut env, &args, "rollback", Some(2));
    assert_has_audit_incident(&env, "rollback");

    // 2. Equal-size equivocation -> durable security_incidents row with code="equivocation".
    state.lock().unwrap().faults = Faults {
        equivocate_root_salt: Some(0x33),
        ..Faults::default()
    };
    assert_audit_refused(&mut env, &args, "equivocation", Some(2));
    assert_has_audit_incident(&env, "equivocation");

    // 3. Forged consistency proof -> durable security_incidents row with code="hash_mismatch".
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
            consistency_fault: ConsistencyFault::Corrupt,
            ..Faults::default()
        };
    }
    assert_audit_refused(&mut env, &args, "consistency proof failed", Some(2));
    assert_has_audit_incident(&env, "hash_mismatch");
}

#[test]
fn adversarial_attacks_fail_closed_and_leave_durable_pins_unchanged() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let state = state_with_device_chain(now_secs, 2);
    state.lock().unwrap().push_opaque("tenant-2");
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
                slot_fault: CheckpointSlotFault::DropWitnessed,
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

    // Grow log 3 -> 4 and verify forged consistency and Merkle root mismatches are refused.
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
            consistency_fault: ConsistencyFault::Corrupt,
            ..Faults::default()
        };
    }
    assert_audit_refused(&mut env, &args, "consistency proof failed", Some(3));

    state.lock().unwrap().faults = Faults {
        corrupt_opaque_entry_hash: true,
        ..Faults::default()
    };
    assert_audit_refused(
        &mut env,
        &args,
        "reconstructed RFC 6962 Merkle root",
        Some(3),
    );
}

#[test]
fn refuses_tampered_visible_leaf_broken_lineage_and_post_terminal_sibling() {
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
        ("terminal or immutable", |s| {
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

#[test]
fn forensic_evasion_rollback_and_genesis_rollback_still_persist_incidents() {
    let now_secs = NativeClock.now_ms() / 1_000;

    // 1. Stale cosignatures (>24h) + rollback, missing/malformed witnessedCheckpoint + rollback,
    //    and null signedCheckpoint + rolled-back witnessedCheckpoint must ALL persist rollback.
    for faults in [
        Faults {
            override_checkpoint_size: Some(1),
            witness_age_override_secs: Some(MAX_CHECKPOINT_AGE_SECONDS + 3600),
            ..Faults::default()
        },
        Faults {
            override_checkpoint_size: Some(1),
            slot_fault: CheckpointSlotFault::DropWitnessed,
            ..Faults::default()
        },
        Faults {
            override_checkpoint_size: Some(1),
            slot_fault: CheckpointSlotFault::MalformedWitnessed,
            ..Faults::default()
        },
        Faults {
            override_checkpoint_size: Some(1),
            slot_fault: CheckpointSlotFault::NullSigned,
            ..Faults::default()
        },
        Faults {
            override_checkpoint_size: Some(1),
            slot_fault: CheckpointSlotFault::MismatchedTopLevelLogId,
            ..Faults::default()
        },
    ] {
        let state = state_with_device_chain(now_secs, 2);
        let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
        let args = audit_args(&manifest_arg);
        run_cli(&args, &mut env, &mut MockIo::new()).unwrap();
        state.lock().unwrap().faults = faults;
        assert_audit_refused(&mut env, &args, "rollback", Some(2));
        assert_has_audit_incident(&env, "rollback");
    }

    // 2. Signed checkpoint rolling back below pinned genesisTreeSize must persist rollback incident.
    {
        let state = state_with_device_chain(now_secs, 2);
        {
            let mut s = state.lock().unwrap();
            s.push_visible(pop_leaf("user-monitor", '4'));
            s.genesis_tree_size = 1;
        }
        let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
        state.lock().unwrap().faults.override_checkpoint_size = Some(0);
        assert_audit_refused(&mut env, &audit_args(&manifest_arg), "genesis", None);
        assert_has_audit_incident(&env, "rollback");
    }
}

#[test]
fn truncated_consistency_proof_fails_closed_without_writing_security_incident() {
    let now_secs = NativeClock.now_ms() / 1_000;
    let state = state_with_device_chain(now_secs, 2);
    let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
    let args = audit_args(&manifest_arg);
    run_cli(&args, &mut env, &mut MockIo::new()).unwrap();
    assert_eq!(current_incidents(&env).len(), 0);

    {
        let mut s = state.lock().unwrap();
        let prev = s.entries[1]
            .visible_leaf
            .as_ref()
            .unwrap()
            .commitment_hash()
            .to_owned();
        s.push_visible(device_leaf(3, Some(&prev), 'c'));
        s.faults.consistency_fault = ConsistencyFault::Truncate;
    }
    assert_audit_refused(&mut env, &args, "consistency proof failed", Some(2));
    assert_eq!(
        current_incidents(&env).len(),
        0,
        "truncated consistency proof must not write false security_incidents row"
    );
}

#[test]
fn cross_slot_witnessed_fork_against_seen_pin_persists_equivocation_incident() {
    let now_secs = NativeClock.now_ms() / 1_000;

    // Pin seen=3 and witnessed=2; then server advances signed=4 while serving a
    // log-signed witnessed=3 that forks from the seen=3 pin under three evasion modes:
    // (1) stale cosignatures, (2) truncated consistency proof, (3) mapRoot-only fork.
    for fork_faults in [
        Faults {
            witnessed_size_override: Some(3),
            witnessed_root_salt: Some(0x77),
            witness_age_override_secs: Some(MAX_CHECKPOINT_AGE_SECONDS + 3600),
            ..Faults::default()
        },
        Faults {
            witnessed_size_override: Some(3),
            witnessed_root_salt: Some(0x77),
            consistency_fault: ConsistencyFault::Truncate,
            ..Faults::default()
        },
        Faults {
            witnessed_size_override: Some(3),
            witnessed_map_root: Some("9".repeat(64)),
            ..Faults::default()
        },
    ] {
        let state = state_with_device_chain(now_secs, 3);
        state.lock().unwrap().faults.witnessed_size_override = Some(2);
        let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
        let args = audit_args(&manifest_arg);
        run_cli(&args, &mut env, &mut MockIo::new()).unwrap();
        assert_eq!(current_pin_size(&env), Some(3));

        {
            let mut s = state.lock().unwrap();
            let prev = s.entries[2]
                .visible_leaf
                .as_ref()
                .unwrap()
                .commitment_hash()
                .to_owned();
            s.push_visible(device_leaf(4, Some(&prev), 'd'));
            s.faults = fork_faults;
        }
        assert_audit_refused(&mut env, &args, "equivocation", Some(3));
        assert_has_audit_incident(&env, "equivocation");
    }
}

#[test]
fn honest_checkpoint_wrong_top_level_log_id_refuses_without_incident_and_bad_leaves_keep_distinct_evidence()
 {
    let now_secs = NativeClock.now_ms() / 1_000;

    // 1. Honest checkpoint with mismatched top-level logId refuses without advancing pin or
    //    writing a false security_incidents row (proving parse_checkpoint_response logId guard).
    {
        let state = state_with_device_chain(now_secs, 2);
        let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
        let args = audit_args(&manifest_arg);
        run_cli(&args, &mut env, &mut MockIo::new()).unwrap();
        assert_eq!(current_pin_size(&env), Some(2));

        state.lock().unwrap().faults.slot_fault = CheckpointSlotFault::MismatchedTopLevelLogId;
        assert_audit_refused(&mut env, &args, "does not match", Some(2));
        assert_eq!(
            current_incidents(&env).len(),
            0,
            "mismatched top-level logId on an honest checkpoint must not write a security incident"
        );
    }

    // 2. Two distinct bad leaves under the SAME signed checkpoint record distinct
    //    security_incidents rows carrying offendingLeafIndex, offendingLeafHash, and offendingObjectKey.
    {
        let state = state_with_device_chain(now_secs, 2);
        let (mut env, _tmp, manifest_arg) = setup_saved_env(Arc::clone(&state));
        let args = audit_args(&manifest_arg);
        let tampered_0 = canonical_text(device_leaf(1, None, 'f').draft()).unwrap();
        let tampered_1 =
            canonical_text(device_leaf(2, Some(&"a".repeat(64)), 'e').draft()).unwrap();
        let expected_hash_0 = encode_lower_hex(&state.lock().unwrap().entries[0].leaf_hash);
        let expected_hash_1 = encode_lower_hex(&state.lock().unwrap().entries[1].leaf_hash);

        state.lock().unwrap().entries[0].tamper_json = Some(tampered_0);
        assert_audit_refused(&mut env, &args, "hash mismatch", None);

        {
            let mut s = state.lock().unwrap();
            s.entries[0].tamper_json = None;
            s.entries[1].tamper_json = Some(tampered_1);
        }
        assert_audit_refused(&mut env, &args, "hash mismatch", None);

        let incidents = current_incidents(&env);
        assert_eq!(
            incidents.len(),
            2,
            "distinct offending leaves must not collapse into one incident ID: {incidents:?}"
        );
        let evidences: Vec<Value> = incidents
            .iter()
            .map(|inc| serde_json::from_str::<Value>(&inc.evidence_hashes_json).unwrap())
            .collect();
        let indices: Vec<Option<&str>> = evidences
            .iter()
            .map(|ev| ev["offendingLeafIndex"].as_str())
            .collect();
        assert!(indices.contains(&Some("0")), "{incidents:?}");
        assert!(indices.contains(&Some("1")), "{incidents:?}");
        let hashes: Vec<Option<&str>> = evidences
            .iter()
            .map(|ev| ev["offendingLeafHash"].as_str())
            .collect();
        assert!(
            hashes.contains(&Some(expected_hash_0.as_str())),
            "{incidents:?}"
        );
        assert!(
            hashes.contains(&Some(expected_hash_1.as_str())),
            "{incidents:?}"
        );
        assert!(evidences.iter().all(|ev| {
            ev["offendingObjectKey"]
                .as_str()
                .is_some_and(|k| !k.is_empty())
        }));
    }
}
