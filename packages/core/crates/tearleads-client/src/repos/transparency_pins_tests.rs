#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_core::transparency::{
    MAX_UNWITNESSED_QUEUE_LEN, PinnedWitnessKey, SignedTransparencyCheckpoint,
    UnsignedTransparencyCheckpoint, UnwitnessedCheckpointEntry, UnwitnessedCheckpointQueue,
    VerifiedWitnessQuorum, WitnessCosignatureAlgorithm, ed25519_public_key_from_seed,
    rfc6962_empty_tree_hash, sign_transparency_checkpoint, sign_witness_cosignature_ed25519,
    verify_witness_quorum,
};

use super::super::transparency_pin_codec::{
    encode_unwitnessed_checkpoint_queue_json, parse_canonical_checkpoint_json,
    parse_unwitnessed_checkpoint_queue_json, validate_transparency_log_pin_fields,
};
use super::*;

pub(super) const LOG_ID: &str = "transparency.tearleads.com/v1/prod";
pub(super) const UPDATED_AT: &str = "2026-12-29T12:00:00.000Z";
pub(super) const W1_ID: &str = "w1.tearleads.com/v1";
pub(super) const W1_SEED: [u8; 32] = [0x44u8; 32];

pub(super) fn pinned_ed25519_witness(id: &str, seed: &[u8; 32]) -> PinnedWitnessKey {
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

pub(super) fn make_multi_witness_checkpoint(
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

pub(super) fn verify_w1_quorum(
    cp: &SignedTransparencyCheckpoint,
    now: u64,
) -> VerifiedWitnessQuorum {
    let note = cp.unsigned.to_c2sp_note_body().unwrap();
    let pinned = [pinned_ed25519_witness(W1_ID, &W1_SEED)];
    verify_witness_quorum(&note, &cp.witness_cosignatures, &pinned, 1, now).unwrap()
}

pub(super) fn eval_advance(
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

#[test]
fn monotonic_merge_retains_refreshed_witness_cosignatures_at_equal_checkpoint() {
    let wit_old = test_signed_checkpoint(LOG_ID, 10, 0x10, Some(0xa0), UPDATED_AT, Some(1_000));
    let wit_fresh = test_signed_checkpoint(LOG_ID, 10, 0x10, Some(0xa0), UPDATED_AT, Some(2_500));
    let wit_fork = test_signed_checkpoint(LOG_ID, 10, 0x99, Some(0xa0), UPDATED_AT, Some(3_000));

    let merged = merge_equal_witnessed_checkpoint(&wit_old, &wit_fresh);
    assert_eq!(merged.witness_cosignatures.len(), 1);
    assert_eq!(merged.witness_cosignatures[0].timestamp_unix_seconds, 2_500);

    // Never merge cosignatures from a conflicting root at the same tree size.
    let kept = merge_equal_witnessed_checkpoint(&wit_old, &wit_fork);
    assert_eq!(kept, wit_old);
}

#[test]
fn merge_equal_witnessed_checkpoint_sorts_witnesses_canonically() {
    let w_a = "w-a.tearleads.com/v1";
    let w_m = "w-m.tearleads.com/v1";
    let w_z = "w-z.tearleads.com/v1";
    let existing = make_multi_witness_checkpoint(
        LOG_ID,
        10,
        0x10,
        Some(0xa0),
        UPDATED_AT,
        &[(w_z, [0x41; 32], 1_000), (w_a, [0x42; 32], 1_100)],
    );
    let incoming = make_multi_witness_checkpoint(
        LOG_ID,
        10,
        0x10,
        Some(0xa0),
        UPDATED_AT,
        &[(w_m, [0x43; 32], 1_500), (w_z, [0x41; 32], 2_000)],
    );

    let merged = merge_equal_witnessed_checkpoint(&existing, &incoming);
    let ids: Vec<&str> = merged
        .witness_cosignatures
        .iter()
        .map(|cosig| cosig.witness_id.as_str())
        .collect();
    assert_eq!(ids, vec![w_a, w_m, w_z]);
    assert_eq!(merged.witness_cosignatures[2].timestamp_unix_seconds, 2_000);
}
