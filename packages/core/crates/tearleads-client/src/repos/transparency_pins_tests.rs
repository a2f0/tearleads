#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_core::transparency::{
    MAX_TRANSPARENCY_SAFE_INT, MAX_UNWITNESSED_QUEUE_LEN, PinnedWitnessKey,
    SignedTransparencyCheckpoint, UnsignedTransparencyCheckpoint, UnwitnessedCheckpointEntry,
    UnwitnessedCheckpointQueue, VerifiedWitnessQuorum, WitnessCosignatureAlgorithm,
    ed25519_public_key_from_seed, rfc6962_empty_tree_hash, sign_transparency_checkpoint,
    sign_witness_cosignature_ed25519, verify_witness_quorum,
};

use super::super::transparency_pin_codec::{
    encode_unwitnessed_checkpoint_queue_json, parse_canonical_checkpoint_json,
    parse_unwitnessed_checkpoint_queue_json, validate_transparency_log_pin_fields,
};
use super::*;

const LOG_ID: &str = "transparency.tearleads.com/v1/prod";
const UPDATED_AT: &str = "2026-12-29T12:00:00.000Z";
const W1_ID: &str = "w1.tearleads.com/v1";
const W1_SEED: [u8; 32] = [0x44u8; 32];

fn pinned_ed25519_witness(id: &str, seed: &[u8; 32]) -> PinnedWitnessKey {
    PinnedWitnessKey {
        witness_id: id.to_owned(),
        algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
        public_key: ed25519_public_key_from_seed(seed).to_vec(),
    }
}

pub(crate) fn test_signed_checkpoint(
    log_id: &str,
    tree_size: u64,
    root_byte: u8,
    map_byte: Option<u8>,
    issued_at: &str,
    witness_ts: Option<u64>,
) -> SignedTransparencyCheckpoint {
    let witnesses: Vec<(&str, [u8; 32], u64)> = witness_ts
        .into_iter()
        .map(|ts| (W1_ID, W1_SEED, ts))
        .collect();
    make_multi_witness_checkpoint(
        log_id, tree_size, root_byte, map_byte, issued_at, &witnesses,
    )
}

fn make_multi_witness_checkpoint(
    log_id: &str,
    tree_size: u64,
    root_byte: u8,
    map_byte: Option<u8>,
    issued_at: &str,
    witnesses: &[(&str, [u8; 32], u64)],
) -> SignedTransparencyCheckpoint {
    let (pk, sk) = ml_dsa87_keygen(&[0x31u8; 32]).unwrap();
    let log_root = if tree_size == 0 {
        encode_lower_hex(&rfc6962_empty_tree_hash())
    } else {
        encode_lower_hex(&[root_byte; 32])
    };
    let unsigned = UnsignedTransparencyCheckpoint {
        log_id: log_id.to_owned(),
        tree_size,
        log_root,
        map_root: map_byte.map(|b| encode_lower_hex(&[b; 32])),
        issued_at: issued_at.to_owned(),
        log_key_fingerprint: encode_lower_hex(&sha256_bytes(&pk)),
    };
    let note_body = unsigned.to_c2sp_note_body().unwrap();
    let mut signed = sign_transparency_checkpoint(unsigned, &sk, &[], true, None).unwrap();
    for (id, seed, ts) in witnesses {
        let cosig = sign_witness_cosignature_ed25519(*id, seed, &note_body, *ts).unwrap();
        signed.witness_cosignatures.push(cosig);
    }
    signed
}

fn verify_w1_quorum(cp: &SignedTransparencyCheckpoint, now: u64) -> VerifiedWitnessQuorum {
    let note = cp.unsigned.to_c2sp_note_body().unwrap();
    let pinned = [pinned_ed25519_witness(W1_ID, &W1_SEED)];
    verify_witness_quorum(&note, &cp.witness_cosignatures, &pinned, 1, now).unwrap()
}

fn eval_advance(
    existing: Option<&TransparencyLogPin>,
    expected: &ExpectedTransparencyPin,
    seen: &SignedTransparencyCheckpoint,
    wit: Option<&SignedTransparencyCheckpoint>,
    now: u64,
) -> TransparencyPinAdvanceDecision {
    let quorum = wit.map(|cp| verify_w1_quorum(cp, now));
    let candidate_witnessed = match (wit, quorum.as_ref()) {
        (Some(checkpoint), Some(quorum)) => Some(VerifiedCandidateWitnessed { checkpoint, quorum }),
        _ => None,
    };
    decide_transparency_pin_advance(
        existing,
        expected,
        seen,
        candidate_witnessed,
        now,
        UPDATED_AT,
    )
}

#[test]
fn unwitnessed_queue_codec_roundtrips_and_rejects_malformed_json() {
    let mut queue = UnwitnessedCheckpointQueue::new();
    queue.record(5, 2, 1_000);
    queue.record(8, 2, 1_100);
    let encoded = encode_unwitnessed_checkpoint_queue_json(&queue).unwrap();
    assert_eq!(
        encoded,
        r#"[{"firstSeenUnixSeconds":1000,"treeSize":5},{"firstSeenUnixSeconds":1100,"treeSize":8}]"#
    );
    assert_eq!(
        parse_unwitnessed_checkpoint_queue_json(&encoded).unwrap(),
        queue
    );

    for bad in [
        " {}",
        "{}",
        r#"[{"treeSize":5,"firstSeenUnixSeconds":1000}]"#,
        r#"[{"extra":1,"firstSeenUnixSeconds":1000,"treeSize":5}]"#,
        r#"[{"firstSeenUnixSeconds":-1,"treeSize":5}]"#,
        r#"[{"firstSeenUnixSeconds":1000,"treeSize":5},{"firstSeenUnixSeconds":1001,"treeSize":5}]"#,
        r#"[{"firstSeenUnixSeconds":1000,"treeSize":9},{"firstSeenUnixSeconds":1001,"treeSize":5}]"#,
    ] {
        assert!(
            parse_unwitnessed_checkpoint_queue_json(bad).is_err(),
            "{bad}"
        );
    }

    let cp = test_signed_checkpoint(LOG_ID, 4, 0xaa, None, UPDATED_AT, None);
    let cp_json = cp.to_canonical_json().unwrap();
    assert_eq!(parse_canonical_checkpoint_json(&cp_json).unwrap(), cp);
    assert!(parse_canonical_checkpoint_json(&format!(" {cp_json}")).is_err());
}

#[test]
fn pin_invariants_enforce_checkpoint_ordering_and_queue_completeness() {
    let seen5 = test_signed_checkpoint(LOG_ID, 5, 0xaa, None, UPDATED_AT, None);
    let wit6 = test_signed_checkpoint(LOG_ID, 6, 0xbb, None, UPDATED_AT, Some(1_000));
    let wit5_fork = test_signed_checkpoint(LOG_ID, 5, 0xcc, None, UPDATED_AT, Some(1_000));
    let wit5_map_fork =
        test_signed_checkpoint(LOG_ID, 5, 0xaa, Some(0xdd), UPDATED_AT, Some(1_000));
    let wit5_no_cosig = test_signed_checkpoint(LOG_ID, 5, 0xaa, None, UPDATED_AT, None);
    let wit2 = test_signed_checkpoint(LOG_ID, 2, 0x11, None, UPDATED_AT, Some(1_000));
    let empty = UnwitnessedCheckpointQueue::new();

    for bad_wit in [&wit6, &wit5_fork, &wit5_map_fork, &wit5_no_cosig] {
        assert!(
            validate_transparency_log_pin_fields(LOG_ID, &seen5, Some(bad_wit), &empty, UPDATED_AT)
                .is_err()
        );
    }

    // seen=5 > wit=2 MUST NOT accept an empty queue or a queue whose tail != 5.
    let stale_tail = UnwitnessedCheckpointQueue::from_entries(vec![UnwitnessedCheckpointEntry {
        tree_size: 4,
        first_seen_unix_seconds: 900,
    }])
    .unwrap();
    let already_wit = UnwitnessedCheckpointQueue::from_entries(vec![UnwitnessedCheckpointEntry {
        tree_size: 2,
        first_seen_unix_seconds: 900,
    }])
    .unwrap();
    let past_seen = UnwitnessedCheckpointQueue::from_entries(vec![UnwitnessedCheckpointEntry {
        tree_size: 6,
        first_seen_unix_seconds: 900,
    }])
    .unwrap();
    for bad_queue in [&empty, &stale_tail, &already_wit, &past_seen] {
        assert!(
            validate_transparency_log_pin_fields(
                LOG_ID,
                &seen5,
                Some(&wit2),
                bad_queue,
                UPDATED_AT
            )
            .is_err()
        );
    }

    // Valid queue ending at seen=5 passes.
    let valid_queue = UnwitnessedCheckpointQueue::from_entries(vec![UnwitnessedCheckpointEntry {
        tree_size: 5,
        first_seen_unix_seconds: 900,
    }])
    .unwrap();
    assert!(
        validate_transparency_log_pin_fields(LOG_ID, &seen5, Some(&wit2), &valid_queue, UPDATED_AT)
            .is_ok()
    );
}

#[test]
fn unpinned_far_future_cosignature_is_stripped_and_does_not_poison_quiet_log_refresh() {
    let seen15 = test_signed_checkpoint(LOG_ID, 15, 0x15, None, UPDATED_AT, None);
    let mut poisoned_wit10 =
        test_signed_checkpoint(LOG_ID, 10, 0x10, None, UPDATED_AT, Some(1_000));
    let note = poisoned_wit10.unsigned.to_c2sp_note_body().unwrap();
    let junk_cosig = sign_witness_cosignature_ed25519(
        "evil.unpinned.example/v1",
        &[0x99u8; 32],
        &note,
        MAX_TRANSPARENCY_SAFE_INT,
    )
    .unwrap();
    poisoned_wit10.witness_cosignatures.push(junk_cosig);

    let TransparencyPinAdvanceDecision::Commit(pin) = eval_advance(
        None,
        &ExpectedTransparencyPin::default(),
        &seen15,
        Some(&poisoned_wit10),
        1_050,
    ) else {
        panic!("expected initial Commit");
    };
    let stored_cosigs = &pin
        .latest_witnessed_checkpoint
        .as_ref()
        .unwrap()
        .witness_cosignatures;
    assert_eq!(stored_cosigs.len(), 1);
    assert_eq!(stored_cosigs[0].witness_id, W1_ID);
    assert_eq!(stored_cosigs[0].timestamp_unix_seconds, 1_000);
    assert_eq!(
        pin.unwitnessed_checkpoints.entries()[0].first_seen_unix_seconds,
        1_050
    );

    // Honest quiet-log refresh at 1500 replaces stored 1000 cleanly without resetting first_seen.
    let honest_wit10 = test_signed_checkpoint(LOG_ID, 10, 0x10, None, UPDATED_AT, Some(1_500));
    let TransparencyPinAdvanceDecision::Commit(refreshed) = eval_advance(
        Some(&pin),
        &ExpectedTransparencyPin::from_pin(Some(&pin)),
        &seen15,
        Some(&honest_wit10),
        1_500,
    ) else {
        panic!("expected quiet-log refresh Commit");
    };
    assert_eq!(
        refreshed
            .latest_witnessed_checkpoint
            .as_ref()
            .unwrap()
            .witness_cosignatures[0]
            .timestamp_unix_seconds,
        1_500
    );
    assert_eq!(
        refreshed.unwitnessed_checkpoints.entries()[0].first_seen_unix_seconds,
        1_050
    );
}

#[test]
fn mixed_age_3_of_4_quorum_compares_mth_freshest_not_single_max() {
    let w_defs = [
        ("w1.tearleads.com/v1", [0x11u8; 32]),
        ("w2.tearleads.com/v1", [0x22u8; 32]),
        ("w3.tearleads.com/v1", [0x33u8; 32]),
        ("w4.tearleads.com/v1", [0x44u8; 32]),
    ];
    let pinned: Vec<PinnedWitnessKey> = w_defs
        .iter()
        .map(|(id, seed)| pinned_ed25519_witness(id, seed))
        .collect();
    let make_q = |ts_list: &[(usize, u64)], now: u64| {
        let entries: Vec<(&str, [u8; 32], u64)> = ts_list
            .iter()
            .map(|&(idx, ts)| (w_defs[idx].0, w_defs[idx].1, ts))
            .collect();
        let cp = make_multi_witness_checkpoint(LOG_ID, 10, 0x10, None, UPDATED_AT, &entries);
        let note = cp.unsigned.to_c2sp_note_body().unwrap();
        let quorum =
            verify_witness_quorum(&note, &cp.witness_cosignatures, &pinned, 3, now).unwrap();
        (cp, quorum)
    };

    // Stored 3-of-4: [1200, 1100, 1050, 900] -> 3rd-freshest = 1050.
    let (cp_initial, q_initial) = make_q(&[(0, 1_200), (1, 1_100), (2, 1_050), (3, 900)], 1_300);
    assert_eq!(q_initial.quorum_timestamp_unix_seconds, 1_050);
    let TransparencyPinAdvanceDecision::Commit(pin) = decide_transparency_pin_advance(
        None,
        &ExpectedTransparencyPin::default(),
        &cp_initial,
        Some(VerifiedCandidateWitnessed {
            checkpoint: &cp_initial,
            quorum: &q_initial,
        }),
        1_300,
        UPDATED_AT,
    ) else {
        panic!("expected initial Commit");
    };

    // Higher single max (1300 > 1200) but WORSE 3rd-freshest (1000 < 1050) -> MUST keep stored.
    let (cp_worse_q, q_worse) = make_q(&[(0, 1_300), (1, 1_000), (2, 1_000)], 1_350);
    assert_eq!(q_worse.quorum_timestamp_unix_seconds, 1_000);
    let TransparencyPinAdvanceDecision::Commit(kept) = decide_transparency_pin_advance(
        Some(&pin),
        &ExpectedTransparencyPin::from_pin(Some(&pin)),
        &cp_worse_q,
        Some(VerifiedCandidateWitnessed {
            checkpoint: &cp_worse_q,
            quorum: &q_worse,
        }),
        1_350,
        UPDATED_AT,
    ) else {
        panic!("expected Commit keeping stronger quorum");
    };
    assert_eq!(
        kept.latest_witnessed_checkpoint,
        pin.latest_witnessed_checkpoint
    );

    // Lower single max (1150 < 1200) but BETTER 3rd-freshest (1130 > 1050) -> MUST replace stored.
    let (cp_better_q, q_better) = make_q(&[(0, 1_150), (1, 1_140), (2, 1_130)], 1_400);
    assert_eq!(q_better.quorum_timestamp_unix_seconds, 1_130);
    let TransparencyPinAdvanceDecision::Commit(upgraded) = decide_transparency_pin_advance(
        Some(&kept),
        &ExpectedTransparencyPin::from_pin(Some(&kept)),
        &cp_better_q,
        Some(VerifiedCandidateWitnessed {
            checkpoint: &cp_better_q,
            quorum: &q_better,
        }),
        1_400,
        UPDATED_AT,
    ) else {
        panic!("expected Commit upgrading to fresher quorum");
    };
    assert_eq!(
        upgraded
            .latest_witnessed_checkpoint
            .as_ref()
            .unwrap()
            .witness_cosignatures
            .len(),
        3
    );
    assert_eq!(
        upgraded
            .latest_witnessed_checkpoint
            .as_ref()
            .unwrap()
            .witness_cosignatures[0]
            .timestamp_unix_seconds,
        1_150
    );
}

#[test]
fn dual_pin_decision_coalesces_past_64_and_prunes_on_witness_catchup() {
    let wit10 = test_signed_checkpoint(LOG_ID, 10, 0x10, None, UPDATED_AT, Some(1_500));
    let seen15 = test_signed_checkpoint(LOG_ID, 15, 0x15, None, UPDATED_AT, None);
    let TransparencyPinAdvanceDecision::Commit(mut pin) = eval_advance(
        None,
        &ExpectedTransparencyPin::default(),
        &seen15,
        Some(&wit10),
        1_550,
    ) else {
        panic!("expected initial Commit");
    };

    for step in 16_u64..90_u64 {
        let next_seen =
            test_signed_checkpoint(LOG_ID, step, (step & 0xff) as u8, None, UPDATED_AT, None);
        let TransparencyPinAdvanceDecision::Commit(next) = eval_advance(
            Some(&pin),
            &ExpectedTransparencyPin::from_pin(Some(&pin)),
            &next_seen,
            Some(&wit10),
            1_600 + step,
        ) else {
            panic!("expected Commit at step {step}");
        };
        pin = next;
    }
    assert_eq!(
        pin.unwitnessed_checkpoints.entries().len(),
        MAX_UNWITNESSED_QUEUE_LEN
    );
    assert_eq!(
        pin.unwitnessed_checkpoints.oldest_age_seconds(2_050),
        Some(2_050 - 1_550)
    );

    let wit89 = test_signed_checkpoint(LOG_ID, 89, 89, None, UPDATED_AT, Some(2_100));
    let TransparencyPinAdvanceDecision::Commit(final_pin) = eval_advance(
        Some(&pin),
        &ExpectedTransparencyPin::from_pin(Some(&pin)),
        &wit89,
        Some(&wit89),
        2_100,
    ) else {
        panic!("expected Commit on catch-up");
    };
    assert_eq!(final_pin.unwitnessed_checkpoints.entries(), []);
}

#[test]
fn dual_pin_decision_refuses_equivocation_rollback_and_detects_concurrent_cas() {
    let wit10 = test_signed_checkpoint(LOG_ID, 10, 0x10, Some(0xa0), UPDATED_AT, Some(1_000));
    let seen12 = test_signed_checkpoint(LOG_ID, 12, 0x12, Some(0xa2), UPDATED_AT, None);
    let TransparencyPinAdvanceDecision::Commit(pin) = eval_advance(
        None,
        &ExpectedTransparencyPin::default(),
        &seen12,
        Some(&wit10),
        1_050,
    ) else {
        panic!("expected initial Commit");
    };
    let expected = ExpectedTransparencyPin::from_pin(Some(&pin));

    for fork in [
        test_signed_checkpoint(LOG_ID, 12, 0x99, Some(0xa2), UPDATED_AT, None),
        test_signed_checkpoint(LOG_ID, 12, 0x12, Some(0xff), UPDATED_AT, None),
    ] {
        assert!(matches!(
            eval_advance(Some(&pin), &expected, &fork, Some(&wit10), 1_100),
            TransparencyPinAdvanceDecision::Equivocation { .. }
        ));
    }

    let wit9 = test_signed_checkpoint(LOG_ID, 9, 0x09, None, UPDATED_AT, Some(900));
    let seen11 = test_signed_checkpoint(LOG_ID, 11, 0x11, None, UPDATED_AT, None);
    for (cand_seen, cand_wit, want_kind, want_stored, want_cand) in [
        (&seen12, Some(&wit9), TransparencyPinKind::Witnessed, 10, 9),
        (&seen11, Some(&wit10), TransparencyPinKind::Seen, 12, 11),
        (&seen12, None, TransparencyPinKind::Witnessed, 10, 0),
    ] {
        assert_eq!(
            eval_advance(Some(&pin), &expected, cand_seen, cand_wit, 1_100),
            TransparencyPinAdvanceDecision::Rollback {
                kind: want_kind,
                stored_tree_size: want_stored,
                candidate_tree_size: want_cand,
            }
        );
    }

    let stale_expected = ExpectedTransparencyPin {
        seen: Some(TransparencyCheckpointFingerprint::of(&wit10)),
        witnessed: Some(TransparencyCheckpointFingerprint::of(&wit10)),
    };
    assert_eq!(
        eval_advance(Some(&pin), &stale_expected, &seen11, Some(&wit10), 1_100),
        TransparencyPinAdvanceDecision::ConcurrentPinAdvance
    );
    assert_eq!(
        eval_advance(Some(&pin), &stale_expected, &wit9, Some(&wit9), 1_100),
        TransparencyPinAdvanceDecision::Rollback {
            kind: TransparencyPinKind::Seen,
            stored_tree_size: 10,
            candidate_tree_size: 9,
        }
    );
    let fork_map = test_signed_checkpoint(LOG_ID, 12, 0x12, Some(0xff), UPDATED_AT, None);
    assert!(matches!(
        eval_advance(Some(&pin), &stale_expected, &fork_map, Some(&wit10), 1_100),
        TransparencyPinAdvanceDecision::Equivocation { .. }
    ));
}
