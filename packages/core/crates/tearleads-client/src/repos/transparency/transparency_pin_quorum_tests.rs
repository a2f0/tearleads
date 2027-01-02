#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_core::transparency::MAX_TRANSPARENCY_SAFE_INT;
use tearleads_core::transparency::test_log::{TestLog, cosign};

use super::tests::{LOG_ID, UPDATED_AT, W1_ID, checkpoint, eval_advance, pinned_log};
use super::{
    ExpectedTransparencyPin, TransparencyLogPin, TransparencyPinAdvanceDecision,
    TransparencyPinKind, VerifiedCandidateWitnessed, decide_transparency_pin_advance,
};

fn expect_commit(
    existing: Option<&TransparencyLogPin>,
    expected: &ExpectedTransparencyPin,
    seen: &tearleads_core::transparency::SignedTransparencyCheckpoint,
    wit: Option<&tearleads_core::transparency::SignedTransparencyCheckpoint>,
    now: u64,
) -> Box<TransparencyLogPin> {
    match eval_advance(existing, expected, seen, wit, now) {
        TransparencyPinAdvanceDecision::Commit(pin) => pin,
        other => panic!("expected Commit, got {other:?}"),
    }
}

#[test]
fn unpinned_far_future_cosignature_is_stripped_and_does_not_poison_quiet_log_refresh() {
    let mut seen15 = checkpoint(15, 0x15, None, None);
    let mut poisoned_wit10 = checkpoint(10, 0x10, None, Some(1_000));
    let junk = ("evil.unpinned.example/v1", 0x99, MAX_TRANSPARENCY_SAFE_INT);
    for signed in [&mut seen15, &mut poisoned_wit10] {
        cosign(signed, junk.0, junk.1, junk.2);
    }

    let pin = expect_commit(
        None,
        &ExpectedTransparencyPin::default(),
        &seen15,
        Some(&poisoned_wit10),
        1_050,
    );
    // Unverified wire cosignatures on `seen` are stripped before persistence.
    assert_eq!(pin.latest_seen_checkpoint.witness_cosignatures, []);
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
    let honest_wit10 = checkpoint(10, 0x10, None, Some(1_500));
    let refreshed = expect_commit(
        Some(&pin),
        &ExpectedTransparencyPin::from_pin(Some(&pin)),
        &seen15,
        Some(&honest_wit10),
        1_500,
    );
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
    let witnesses = [
        ("w1.tearleads.com/v1", 0x11),
        ("w2.tearleads.com/v1", 0x22),
        ("w3.tearleads.com/v1", 0x33),
        ("w4.tearleads.com/v1", 0x44),
    ];
    let mut log = TestLog::new(LOG_ID, 0x31, &witnesses);
    log.trusted.required_witnesses = 3;
    let make_q = |signers: &[(usize, u64)], now: u64| {
        let mut signed = log.filled(10, 0x10, None, None);
        for &(index, at) in signers {
            cosign(&mut signed, witnesses[index].0, witnesses[index].1, at);
        }
        let quorum = log.quorum(&signed, now);
        (signed, quorum)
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
fn intra_response_seen_vs_witnessed_forks_report_equivocation_not_invalid_input() {
    let seen10 = checkpoint(10, 0x10, Some(0xa0), None);
    let wit10_ok = checkpoint(10, 0x10, Some(0xa0), Some(1_000));
    let wit10_fork_log = checkpoint(10, 0x99, Some(0xa0), Some(1_000));
    let wit10_fork_map = checkpoint(10, 0x10, Some(0xff), Some(1_000));

    let existing_pin = expect_commit(
        None,
        &ExpectedTransparencyPin::default(),
        &seen10,
        Some(&wit10_ok),
        1_000,
    );
    let existing_expected = ExpectedTransparencyPin::from_pin(Some(&existing_pin));

    for (stored, expected) in [
        (None, ExpectedTransparencyPin::default()),
        (Some(existing_pin.as_ref()), existing_expected),
    ] {
        for forked_wit in [&wit10_fork_log, &wit10_fork_map] {
            assert!(
                matches!(
                    eval_advance(stored, &expected, &seen10, Some(forked_wit), 1_050),
                    TransparencyPinAdvanceDecision::Equivocation { .. }
                ),
                "expected Equivocation for intra-response seen/witnessed fork"
            );
        }
    }
}

#[test]
fn advance_refuses_tampered_verified_witness_quorum_structs() {
    let cp = checkpoint(10, 0x10, None, Some(1_000));
    let valid_q = pinned_log(LOG_ID).quorum(&cp, 1_050);

    let mut zero_req = valid_q.clone();
    zero_req.required_witnesses = 0;

    let mut short_list = valid_q.clone();
    short_list.required_witnesses = 2;

    let mut dup_witness = valid_q.clone();
    dup_witness
        .verified_witnesses
        .push(valid_q.verified_witnesses[0].clone());

    let mut missing_from_cp = valid_q.clone();
    missing_from_cp.verified_witnesses[0].witness_id = "other.witness.example/v1".to_owned();

    let mut wrong_note_size = valid_q.clone();
    wrong_note_size.note.tree_size = 99;

    let mut wrong_note_root = valid_q.clone();
    wrong_note_root.note.log_root[0] ^= 0xff;

    let mut bad_quorum_ts = valid_q.clone();
    bad_quorum_ts.quorum_timestamp_unix_seconds = 999;

    for bad_quorum in [
        zero_req,
        short_list,
        dup_witness,
        missing_from_cp,
        wrong_note_size,
        wrong_note_root,
        bad_quorum_ts,
    ] {
        assert!(matches!(
            decide_transparency_pin_advance(
                None,
                &ExpectedTransparencyPin::default(),
                &cp,
                Some(VerifiedCandidateWitnessed {
                    checkpoint: &cp,
                    quorum: &bad_quorum,
                }),
                1_050,
                UPDATED_AT,
            ),
            TransparencyPinAdvanceDecision::InvalidInput(_)
        ));
    }

    // Pairing a quorum verified for checkpoint A with a different checkpoint B
    // that happens to carry the same wire cosignature bytes must also fail.
    let mut cp_other = checkpoint(10, 0x22, None, None);
    cp_other.witness_cosignatures = cp.witness_cosignatures.clone();
    assert!(matches!(
        decide_transparency_pin_advance(
            None,
            &ExpectedTransparencyPin::default(),
            &cp_other,
            Some(VerifiedCandidateWitnessed {
                checkpoint: &cp_other,
                quorum: &valid_q,
            }),
            1_050,
            UPDATED_AT,
        ),
        TransparencyPinAdvanceDecision::InvalidInput(_)
    ));
}

#[test]
fn equal_size_seen_checkpoint_retains_newer_issued_at_and_replaces_older() {
    const T_OLDER: &str = "2026-12-29T11:00:00.000Z";
    const T_BASE: &str = "2026-12-29T12:00:00.000Z";
    const T_NEWER: &str = "2026-12-29T13:00:00.000Z";

    let issued = |at: &str, witnessed_at: Option<u64>| {
        let log = pinned_log(LOG_ID).at(at);
        log.filled(10, 0x10, None, witnessed_at)
    };
    let seen_base = issued(T_BASE, None);
    let wit10 = issued(T_BASE, Some(1_000));
    let pin = expect_commit(
        None,
        &ExpectedTransparencyPin::default(),
        &seen_base,
        Some(&wit10),
        1_050,
    );
    assert_eq!(pin.latest_seen_checkpoint.unsigned.issued_at, T_BASE);

    // Equal-size candidate with OLDER issuedAt keeps stored checkpoint.
    let seen_older = issued(T_OLDER, None);
    let kept = expect_commit(
        Some(&pin),
        &ExpectedTransparencyPin::from_pin(Some(&pin)),
        &seen_older,
        Some(&wit10),
        1_060,
    );
    assert_eq!(kept.latest_seen_checkpoint.unsigned.issued_at, T_BASE);

    // Equal-size candidate with NEWER issuedAt replaces stored checkpoint.
    let seen_newer = issued(T_NEWER, None);
    let replaced = expect_commit(
        Some(&kept),
        &ExpectedTransparencyPin::from_pin(Some(&kept)),
        &seen_newer,
        Some(&wit10),
        1_070,
    );
    assert_eq!(replaced.latest_seen_checkpoint.unsigned.issued_at, T_NEWER);
}

#[test]
fn witnessed_ahead_of_seen_still_reports_rollback_or_equivocation_before_invalid_input() {
    let wit10 = checkpoint(10, 0x10, Some(0xa0), Some(1_000));
    let seen12 = checkpoint(12, 0x12, Some(0xa2), None);
    let pin = expect_commit(
        None,
        &ExpectedTransparencyPin::default(),
        &seen12,
        Some(&wit10),
        1_050,
    );
    let expected = ExpectedTransparencyPin::from_pin(Some(&pin));

    // Rolled-back seen=9 paired with unregressed witnessed=10 MUST report Rollback.
    let seen9 = checkpoint(9, 0x09, Some(0xa9), None);
    assert_eq!(
        eval_advance(Some(&pin), &expected, &seen9, Some(&wit10), 1_100),
        TransparencyPinAdvanceDecision::Rollback {
            kind: TransparencyPinKind::Seen,
            stored_tree_size: 12,
            candidate_tree_size: 9,
        }
    );

    // Forked witnessed=12 paired with seen=11 MUST report Equivocation against pinned seen=12.
    let seen11 = checkpoint(11, 0x11, Some(0xa1), None);
    for forked_wit12 in [
        checkpoint(12, 0x99, Some(0xa2), Some(1_100)),
        checkpoint(12, 0x12, Some(0xff), Some(1_100)),
    ] {
        assert!(
            matches!(
                eval_advance(Some(&pin), &expected, &seen11, Some(&forked_wit12), 1_100),
                TransparencyPinAdvanceDecision::Equivocation { .. }
            ),
            "expected Equivocation when witnessed=12 forks pinned seen=12 even with seen=11"
        );
    }

    // Without equivocation or rollback, witnessed > seen still refuses as InvalidInput.
    let seen13 = checkpoint(13, 0x13, Some(0xa3), None);
    let wit14 = checkpoint(14, 0x14, Some(0xa4), Some(1_100));
    assert!(matches!(
        eval_advance(Some(&pin), &expected, &seen13, Some(&wit14), 1_100),
        TransparencyPinAdvanceDecision::InvalidInput(_)
    ));
}
