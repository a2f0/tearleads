#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_core::transparency::{
    MAX_UNWITNESSED_QUEUE_LEN, SignedTransparencyCheckpoint, UnsignedTransparencyCheckpoint,
    UnwitnessedCheckpointEntry, UnwitnessedCheckpointQueue, rfc6962_empty_tree_hash,
    sign_transparency_checkpoint, sign_witness_cosignature_ed25519,
};

use super::super::transparency_pin_codec::{
    encode_unwitnessed_checkpoint_queue_json, parse_canonical_checkpoint_json,
    parse_unwitnessed_checkpoint_queue_json, validate_transparency_log_pin_fields,
};
use super::*;

const LOG_ID: &str = "transparency.tearleads.com/v1/prod";
const UPDATED_AT: &str = "2026-12-29T12:00:00.000Z";

pub(crate) fn test_signed_checkpoint(
    log_id: &str,
    tree_size: u64,
    root_byte: u8,
    map_byte: Option<u8>,
    issued_at: &str,
    witness_ts: Option<u64>,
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
    if let Some(ts) = witness_ts {
        let cosig =
            sign_witness_cosignature_ed25519("w1.tearleads.com/v1", &[0x44u8; 32], &note_body, ts)
                .unwrap();
        signed.witness_cosignatures.push(cosig);
    }
    signed
}

fn make_checkpoint(
    log_id: &str,
    tree_size: u64,
    root_byte: u8,
    map_byte: Option<u8>,
    issued_at: &str,
    witness_ts: Option<u64>,
) -> SignedTransparencyCheckpoint {
    test_signed_checkpoint(
        log_id, tree_size, root_byte, map_byte, issued_at, witness_ts,
    )
}

fn eval_advance(
    existing: Option<&TransparencyLogPin>,
    expected: &ExpectedTransparencyPin,
    seen: &SignedTransparencyCheckpoint,
    wit: Option<&SignedTransparencyCheckpoint>,
    now: u64,
) -> TransparencyPinAdvanceDecision {
    decide_transparency_pin_advance(existing, expected, seen, wit, now, UPDATED_AT)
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
    let decoded = parse_unwitnessed_checkpoint_queue_json(&encoded).unwrap();
    assert_eq!(decoded, queue);

    for bad in [
        " {}",
        "{}",
        r#"[{"treeSize":5,"firstSeenUnixSeconds":1000}]"#, // non-canonical key order
        r#"[{"extra":1,"firstSeenUnixSeconds":1000,"treeSize":5}]"#,
        r#"[{"firstSeenUnixSeconds":-1,"treeSize":5}]"#,
        r#"[{"firstSeenUnixSeconds":1000,"treeSize":5},{"firstSeenUnixSeconds":1001,"treeSize":5}]"#,
        r#"[{"firstSeenUnixSeconds":1000,"treeSize":9},{"firstSeenUnixSeconds":1001,"treeSize":5}]"#,
    ] {
        assert!(
            parse_unwitnessed_checkpoint_queue_json(bad).is_err(),
            "expected error for {bad}"
        );
    }

    let cp = make_checkpoint(LOG_ID, 4, 0xaa, None, UPDATED_AT, None);
    let cp_json = cp.to_canonical_json().unwrap();
    assert_eq!(parse_canonical_checkpoint_json(&cp_json).unwrap(), cp);
    assert!(parse_canonical_checkpoint_json(&format!(" {cp_json}")).is_err());
}

#[test]
fn pin_invariants_reject_witnessed_ahead_of_seen_and_out_of_range_queue() {
    let seen5 = make_checkpoint(LOG_ID, 5, 0xaa, None, UPDATED_AT, None);
    let wit6 = make_checkpoint(LOG_ID, 6, 0xbb, None, UPDATED_AT, Some(1_000));
    let wit5_fork = make_checkpoint(LOG_ID, 5, 0xcc, None, UPDATED_AT, Some(1_000));
    let wit5_map_fork = make_checkpoint(LOG_ID, 5, 0xaa, Some(0xdd), UPDATED_AT, Some(1_000));
    let wit2 = make_checkpoint(LOG_ID, 2, 0x11, None, UPDATED_AT, Some(1_000));

    let empty = UnwitnessedCheckpointQueue::new();
    assert!(
        validate_transparency_log_pin_fields(LOG_ID, &seen5, Some(&wit6), &empty, UPDATED_AT)
            .is_err()
    );
    assert!(
        validate_transparency_log_pin_fields(LOG_ID, &seen5, Some(&wit5_fork), &empty, UPDATED_AT)
            .is_err()
    );
    assert!(
        validate_transparency_log_pin_fields(
            LOG_ID,
            &seen5,
            Some(&wit5_map_fork),
            &empty,
            UPDATED_AT
        )
        .is_err()
    );

    let already_witnessed =
        UnwitnessedCheckpointQueue::from_entries(vec![UnwitnessedCheckpointEntry {
            tree_size: 2,
            first_seen_unix_seconds: 900,
        }])
        .unwrap();
    assert!(
        validate_transparency_log_pin_fields(
            LOG_ID,
            &seen5,
            Some(&wit2),
            &already_witnessed,
            UPDATED_AT
        )
        .is_err()
    );

    let past_seen = UnwitnessedCheckpointQueue::from_entries(vec![UnwitnessedCheckpointEntry {
        tree_size: 6,
        first_seen_unix_seconds: 900,
    }])
    .unwrap();
    assert!(
        validate_transparency_log_pin_fields(LOG_ID, &seen5, Some(&wit2), &past_seen, UPDATED_AT)
            .is_err()
    );
}

#[test]
fn dual_pin_decision_handles_quiet_log_refresh_and_preserves_first_seen() {
    let wit10_old = make_checkpoint(LOG_ID, 10, 0x10, None, UPDATED_AT, Some(1_000));
    let seen15 = make_checkpoint(LOG_ID, 15, 0x15, None, UPDATED_AT, None);
    let first = decide_transparency_pin_advance(
        None,
        &ExpectedTransparencyPin::default(),
        &seen15,
        Some(&wit10_old),
        1_050,
        UPDATED_AT,
    );
    let TransparencyPinAdvanceDecision::Commit(pin) = first else {
        panic!("expected initial Commit, got {first:?}");
    };
    assert_eq!(pin.unwitnessed_checkpoints.entries().len(), 1);
    assert_eq!(pin.unwitnessed_checkpoints.entries()[0].tree_size, 15);
    assert_eq!(
        pin.unwitnessed_checkpoints.entries()[0].first_seen_unix_seconds,
        1_050
    );

    // Quiet-log refresh at same seen=15, witnessed=10 updates cosignatures but
    // NEVER resets first_seen_unix_seconds on the unwitnessed entry.
    let wit10_fresh = make_checkpoint(LOG_ID, 10, 0x10, None, UPDATED_AT, Some(1_500));
    let refresh = decide_transparency_pin_advance(
        Some(&pin),
        &ExpectedTransparencyPin::from_pin(Some(&pin)),
        &seen15,
        Some(&wit10_fresh),
        1_500,
        "2026-12-29T12:08:00.000Z",
    );
    let TransparencyPinAdvanceDecision::Commit(refreshed) = refresh else {
        panic!("expected quiet-log refresh Commit, got {refresh:?}");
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

    // Older cosignature timestamp at equal size never downgrades fresher witnessed checkpoint.
    let stale_refresh = decide_transparency_pin_advance(
        Some(&refreshed),
        &ExpectedTransparencyPin::from_pin(Some(&refreshed)),
        &seen15,
        Some(&wit10_old),
        1_600,
        "2026-12-29T12:10:00.000Z",
    );
    let TransparencyPinAdvanceDecision::Commit(kept_fresh) = stale_refresh else {
        panic!("expected Commit keeping fresher cosignature");
    };
    assert_eq!(
        kept_fresh
            .latest_witnessed_checkpoint
            .as_ref()
            .unwrap()
            .witness_cosignatures[0]
            .timestamp_unix_seconds,
        1_500
    );
}

#[test]
fn dual_pin_decision_coalesces_past_64_and_prunes_on_witness_catchup() {
    let wit10 = make_checkpoint(LOG_ID, 10, 0x10, None, UPDATED_AT, Some(1_500));
    let seen15 = make_checkpoint(LOG_ID, 15, 0x15, None, UPDATED_AT, None);
    let TransparencyPinAdvanceDecision::Commit(mut pin) = decide_transparency_pin_advance(
        None,
        &ExpectedTransparencyPin::default(),
        &seen15,
        Some(&wit10),
        1_050,
        UPDATED_AT,
    ) else {
        panic!("expected initial Commit");
    };

    for step in 16_u64..90_u64 {
        let next_seen = make_checkpoint(LOG_ID, step, (step & 0xff) as u8, None, UPDATED_AT, None);
        let TransparencyPinAdvanceDecision::Commit(next) = decide_transparency_pin_advance(
            Some(&pin),
            &ExpectedTransparencyPin::from_pin(Some(&pin)),
            &next_seen,
            Some(&wit10),
            1_600 + step,
            UPDATED_AT,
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
        Some(2_050 - 1_050)
    );

    let wit89 = make_checkpoint(LOG_ID, 89, 89, None, UPDATED_AT, Some(2_100));
    let TransparencyPinAdvanceDecision::Commit(final_pin) = decide_transparency_pin_advance(
        Some(&pin),
        &ExpectedTransparencyPin::from_pin(Some(&pin)),
        &wit89,
        Some(&wit89),
        2_100,
        UPDATED_AT,
    ) else {
        panic!("expected Commit on catch-up");
    };
    assert_eq!(final_pin.unwitnessed_checkpoints.entries(), []);
}

#[test]
fn dual_pin_decision_refuses_equivocation_and_rollback() {
    let wit10 = make_checkpoint(LOG_ID, 10, 0x10, Some(0xa0), UPDATED_AT, Some(1_000));
    let seen12 = make_checkpoint(LOG_ID, 12, 0x12, Some(0xa2), UPDATED_AT, None);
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
        make_checkpoint(LOG_ID, 12, 0x99, Some(0xa2), UPDATED_AT, None),
        make_checkpoint(LOG_ID, 12, 0x12, Some(0xff), UPDATED_AT, None),
    ] {
        assert!(matches!(
            eval_advance(Some(&pin), &expected, &fork, Some(&wit10), 1_100),
            TransparencyPinAdvanceDecision::Equivocation { .. }
        ));
    }

    let wit9 = make_checkpoint(LOG_ID, 9, 0x09, None, UPDATED_AT, Some(900));
    let seen11 = make_checkpoint(LOG_ID, 11, 0x11, None, UPDATED_AT, None);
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
}

#[test]
fn dual_pin_decision_detects_concurrent_cas_without_masking_rollback_or_equivocation() {
    let wit10 = make_checkpoint(LOG_ID, 10, 0x10, Some(0xa0), UPDATED_AT, Some(1_000));
    let seen12 = make_checkpoint(LOG_ID, 12, 0x12, Some(0xa2), UPDATED_AT, None);
    let TransparencyPinAdvanceDecision::Commit(pin) = eval_advance(
        None,
        &ExpectedTransparencyPin::default(),
        &seen12,
        Some(&wit10),
        1_050,
    ) else {
        panic!("expected initial Commit");
    };
    let stale_expected = ExpectedTransparencyPin {
        seen: Some(TransparencyCheckpointFingerprint::of(&wit10)),
        witnessed: Some(TransparencyCheckpointFingerprint::of(&wit10)),
    };

    let seen11 = make_checkpoint(LOG_ID, 11, 0x11, None, UPDATED_AT, None);
    assert_eq!(
        eval_advance(Some(&pin), &stale_expected, &seen11, Some(&wit10), 1_100),
        TransparencyPinAdvanceDecision::ConcurrentPinAdvance
    );

    let wit9 = make_checkpoint(LOG_ID, 9, 0x09, None, UPDATED_AT, Some(900));
    assert_eq!(
        eval_advance(Some(&pin), &stale_expected, &wit9, Some(&wit9), 1_100),
        TransparencyPinAdvanceDecision::Rollback {
            kind: TransparencyPinKind::Seen,
            stored_tree_size: 10,
            candidate_tree_size: 9,
        }
    );

    let fork_map = make_checkpoint(LOG_ID, 12, 0x12, Some(0xff), UPDATED_AT, None);
    assert!(matches!(
        eval_advance(Some(&pin), &stale_expected, &fork_map, Some(&wit10), 1_100),
        TransparencyPinAdvanceDecision::Equivocation { .. }
    ));
}
