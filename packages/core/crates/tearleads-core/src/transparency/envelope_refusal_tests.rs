#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use super::envelope::{ExpectedLogPinAnchor, TransparencyProofError, TransparencyProofFailureKind};
use super::envelope_parse::{
    LogProofBundle, MAX_ENVELOPE_INCLUSIONS, MAX_ENVELOPE_LOGS, parse_transparency_proof_envelope,
};
use super::envelope_tests::{
    GLOBAL_LOG, SHARD_LOG, TestLogFixture, flip_first_char, pinned_map, refusal_code, unpinned_map,
    verify_envelope_default,
};
use super::leaf::TransparencyLeaf;
use super::manifest::TransparencyTrustManifest;
use crate::encode_lower_hex;
use crate::keying::{KeyingRefusal, KeyingVerificationCode};

const UNKNOWN_LOG: &str = "transparency.tearleads.com/v1/staging/shards/unpinned";

fn assert_envelope_err(
    manifest: &TransparencyTrustManifest,
    pins: &BTreeMap<String, ExpectedLogPinAnchor>,
    logs: Vec<LogProofBundle>,
    leaf: &TransparencyLeaf,
    now: u64,
    want: (KeyingVerificationCode, TransparencyProofFailureKind),
) {
    let err = verify_envelope_default(manifest, pins, logs, std::slice::from_ref(leaf), &[], now)
        .unwrap_err();
    assert_eq!(refusal_code(&err.refusal), want.0);
    assert_eq!(err.kind, want.1);
}

#[test]
fn envelope_refuses_bad_sigs_bad_quorum_unknown_or_dup_logs_and_dup_inclusions() {
    let mut fx = TestLogFixture::greenfield_global(0x31, 0x41);
    let mut unknown_fx = TestLogFixture::greenfield(UNKNOWN_LOG, 0x32, "w2.tearleads.com/v1", 0x42);
    let leaves = fx.append_root_pops(&[("u0", 70), ("u1", 71), ("u2", 72)]);
    unknown_fx.append_leaf(&leaves[0]);
    let manifest = fx.staging_manifest(&[]);

    let good = fx.build_bundle((2, 2), (0, 0), 1_000, &[0, 1], 2);

    let mut bad_cur_sig = good.clone();
    bad_cur_sig.current_checkpoint.signature =
        flip_first_char(&bad_cur_sig.current_checkpoint.signature);

    let mut bad_wit_sig = good.clone();
    bad_wit_sig.witnessed_checkpoint.signature =
        flip_first_char(&bad_wit_sig.witnessed_checkpoint.signature);

    let mut no_quorum = good.clone();
    no_quorum.witnessed_checkpoint.witness_cosignatures.clear();

    let mut dup_inc = good.clone();
    dup_inc.inclusions.push(good.inclusions[0].clone());

    let unknown_bundle = unknown_fx.build_bundle((1, 1), (0, 0), 1_000, &[0], 1);

    let unpinned = unpinned_map(&[GLOBAL_LOG]);
    for (logs, want_code, want_kind) in [
        (
            vec![bad_cur_sig],
            KeyingVerificationCode::SignatureMismatch,
            TransparencyProofFailureKind::Other,
        ),
        (
            vec![bad_wit_sig],
            KeyingVerificationCode::SignatureMismatch,
            TransparencyProofFailureKind::Other,
        ),
        (
            vec![no_quorum],
            KeyingVerificationCode::MissingDependency,
            TransparencyProofFailureKind::Other,
        ),
        (
            vec![unknown_bundle],
            KeyingVerificationCode::ObjectMismatch,
            TransparencyProofFailureKind::Other,
        ),
        (
            vec![good.clone(), good],
            KeyingVerificationCode::DuplicateEntry,
            TransparencyProofFailureKind::Other,
        ),
        (
            vec![dup_inc],
            KeyingVerificationCode::DuplicateEntry,
            TransparencyProofFailureKind::Other,
        ),
    ] {
        assert_envelope_err(
            &manifest,
            &unpinned,
            logs,
            &leaves[0],
            1_050,
            (want_code, want_kind),
        );
    }
}

#[test]
fn witnessed_pin_rollback_reports_rollback_security_violation() {
    let mut fx = TestLogFixture::greenfield_global(0x36, 0x46);
    let leaves = fx.append_root_pops(&[("u0", 73), ("u1", 74), ("u2", 75)]);
    let manifest = fx.staging_manifest(&[]);
    let expected = pinned_map(&[(GLOBAL_LOG, fx.pinned_anchor_at(2, 1_000))]);
    let wit_rollback = fx.build_bundle((3, 1), (2, 0), 1_050, &[2], 3);
    let err = verify_envelope_default(
        &manifest,
        &expected,
        vec![wit_rollback],
        std::slice::from_ref(&leaves[2]),
        &[],
        1_100,
    )
    .unwrap_err();
    assert_eq!(refusal_code(&err.refusal), KeyingVerificationCode::Rollback);
    assert_eq!(err.kind, TransparencyProofFailureKind::Rollback);
    assert!(err.is_security_violation());
}

#[test]
fn required_log_ids_enforces_presence_and_pinning_without_leaves() {
    let mut global_fx = TestLogFixture::greenfield_global(0x33, 0x43);
    let mut shard_fx = TestLogFixture::greenfield(SHARD_LOG, 0x34, "w2.tearleads.com/v1", 0x44);
    let _ = global_fx.append_root_pops(&[("u0", 80)]);
    let _ = shard_fx.append_root_pops(&[("u1", 81)]);

    let manifest = global_fx.staging_manifest(&[("org-alpha", &shard_fx.log)]);
    let global_bundle = global_fx.build_bundle((1, 1), (0, 0), 1_000, &[], 1);
    let shard_bundle = shard_fx.build_bundle((1, 1), (0, 0), 1_000, &[], 1);
    let both_logs = vec![global_bundle.clone(), shard_bundle];
    let unpinned_both = unpinned_map(&[GLOBAL_LOG, SHARD_LOG]);
    let ok = verify_envelope_default(
        &manifest,
        &unpinned_both,
        both_logs.clone(),
        &[],
        &[GLOBAL_LOG, SHARD_LOG],
        1_050,
    )
    .unwrap();
    assert_eq!(ok.bundles.len(), 2);

    // Omitting required SHARD_LOG refuses with MissingDependency.
    let err = verify_envelope_default(
        &manifest,
        &unpinned_both,
        vec![global_bundle],
        &[],
        &[GLOBAL_LOG, SHARD_LOG],
        1_050,
    )
    .unwrap_err();
    assert_eq!(
        refusal_code(&err.refusal),
        KeyingVerificationCode::MissingDependency
    );

    // Naming an unpinned logId in required_log_ids refuses with ObjectMismatch.
    let err = verify_envelope_default(
        &manifest,
        &unpinned_both,
        both_logs,
        &[],
        &[UNKNOWN_LOG],
        1_050,
    )
    .unwrap_err();
    assert_eq!(
        refusal_code(&err.refusal),
        KeyingVerificationCode::ObjectMismatch
    );
}

#[test]
fn authenticated_fork_or_rollback_reports_violation_even_without_witness_quorum() {
    let mut fx = TestLogFixture::greenfield_global(0x35, 0x45);
    let leaves = fx.append_root_pops(&[("u0", 90), ("u1", 91)]);
    let manifest = fx.staging_manifest(&[]);
    let expected = pinned_map(&[(GLOBAL_LOG, fx.pinned_anchor_at(2, 1_000))]);

    // Validly signed forked currentCheckpoint paired with UNWITNESSED witnessedCheckpoint
    // MUST still classify as Equivocation (not masked as MissingDependency quorum failure).
    let mut forked_no_quorum = fx.build_bundle((2, 2), (2, 2), 1_050, &[0], 2);
    forked_no_quorum.current_checkpoint =
        fx.checkpoint_at(2, Some(encode_lower_hex(&[0xee; 32])), None);
    forked_no_quorum
        .witnessed_checkpoint
        .witness_cosignatures
        .clear();

    // Validly signed rolled-back currentCheckpoint paired with UNWITNESSED witnessedCheckpoint
    // MUST still classify as Rollback.
    let mut rb_no_quorum = fx.build_bundle((1, 1), (0, 0), 1_050, &[0], 1);
    rb_no_quorum
        .witnessed_checkpoint
        .witness_cosignatures
        .clear();

    for (bundle, want_code, want_kind) in [
        (
            forked_no_quorum,
            KeyingVerificationCode::Equivocation,
            TransparencyProofFailureKind::Equivocation,
        ),
        (
            rb_no_quorum,
            KeyingVerificationCode::Rollback,
            TransparencyProofFailureKind::Rollback,
        ),
    ] {
        assert_envelope_err(
            &manifest,
            &expected,
            vec![bundle],
            &leaves[0],
            1_100,
            (want_code, want_kind),
        );
    }
}

#[test]
fn multi_log_envelope_surfaces_security_violation_over_harmless_failure_in_other_log() {
    let mut global_fx = TestLogFixture::greenfield_global(0x37, 0x47);
    let mut shard_fx = TestLogFixture::greenfield(SHARD_LOG, 0x38, "w2.tearleads.com/v1", 0x48);
    let leaves = global_fx.append_root_pops(&[("u0", 95), ("u1", 96)]);
    shard_fx.append_leaf(&leaves[0]);
    shard_fx.append_leaf(&leaves[1]);

    let manifest = global_fx.staging_manifest(&[("org-alpha", &shard_fx.log)]);
    let expected = pinned_map(&[
        (GLOBAL_LOG, global_fx.pinned_anchor_at(2, 1_000)),
        (SHARD_LOG, shard_fx.pinned_anchor_at(2, 1_000)),
    ]);

    // Case 1: GLOBAL_LOG misses inclusion proof (Other), while SHARD_LOG carries a fork
    // (Equivocation) -> MUST return Equivocation attributed to SHARD_LOG!
    let mut global_missing_inc = global_fx.build_bundle((2, 2), (2, 2), 1_050, &[], 2);
    global_missing_inc.inclusions.clear();
    let mut shard_fork = shard_fx.build_bundle((2, 2), (2, 2), 1_050, &[], 2);
    shard_fork.current_checkpoint =
        shard_fx.checkpoint_at(2, Some(encode_lower_hex(&[0xcc; 32])), None);
    let err1 = verify_envelope_default(
        &manifest,
        &expected,
        vec![global_missing_inc, shard_fork],
        std::slice::from_ref(&leaves[0]),
        &[],
        1_100,
    )
    .unwrap_err();
    assert_eq!(err1.log_id.as_deref(), Some(SHARD_LOG));
    assert_eq!(err1.kind, TransparencyProofFailureKind::Equivocation);

    // Case 2: required SHARD_LOG is omitted (Other), while GLOBAL_LOG rolls back (Rollback)
    // -> MUST return Rollback attributed to GLOBAL_LOG!
    let global_rb = global_fx.build_bundle((1, 1), (0, 0), 1_050, &[0], 1);
    let err2 = verify_envelope_default(
        &manifest,
        &expected,
        vec![global_rb],
        &[],
        &[GLOBAL_LOG, SHARD_LOG],
        1_100,
    )
    .unwrap_err();
    assert_eq!(err2.log_id.as_deref(), Some(GLOBAL_LOG));
    assert_eq!(err2.kind, TransparencyProofFailureKind::Rollback);

    // Case 3: duplicate logId bundles where EACH bundle is self-consistent and
    // validly signed at the SAME treeSize above the pin (size 2 vs pin 0) but
    // the two bundles disagree on mapRoot MUST surface Equivocation instead of
    // harmless DuplicateEntry!
    let mut dup_fork = global_fx.build_bundle((2, 2), (0, 0), 1_050, &[], 2);
    let forked_map = Some(encode_lower_hex(&[0xdd; 32]));
    dup_fork.current_checkpoint = global_fx.checkpoint_at(2, forked_map.clone(), None);
    dup_fork.witnessed_checkpoint = global_fx.checkpoint_at(2, forked_map, Some(1_050));
    let dup_ok = global_fx.build_bundle((2, 2), (0, 0), 1_050, &[], 2);
    let err3 = verify_envelope_default(
        &manifest,
        &unpinned_map(&[GLOBAL_LOG]),
        vec![dup_ok, dup_fork],
        &[],
        &[],
        1_100,
    )
    .unwrap_err();
    assert_eq!(err3.log_id.as_deref(), Some(GLOBAL_LOG));
    assert_eq!(err3.kind, TransparencyProofFailureKind::Equivocation);
}

#[test]
fn envelope_parser_enforces_log_inclusion_and_json_value_caps() {
    // 1. Over MAX_ENVELOPE_LOGS (65 entries) -> InvalidShape.
    let over_logs = format!(
        r#"{{"logs":[{}]}}"#,
        vec!["{}"; MAX_ENVELOPE_LOGS + 1].join(",")
    );
    assert_eq!(
        refusal_code(&parse_transparency_proof_envelope(&over_logs).unwrap_err()),
        KeyingVerificationCode::InvalidShape
    );

    // 2. Over MAX_ENVELOPE_INCLUSIONS (1025 entries) -> InvalidShape.
    let mut fx = TestLogFixture::greenfield_global(0x39, 0x49);
    let _ = fx.append_root_pops(&[("u0", 99)]);
    let cp_json = fx
        .checkpoint_at(1, None, Some(1_000))
        .to_canonical_json()
        .unwrap();
    let over_inclusions = format!(
        r#"{{"logs":[{{"clientConsistencyProof":[],"clientWitnessConsistencyProof":[],"currentCheckpoint":{cp_json},"inclusions":[{}],"logId":"{GLOBAL_LOG}","witnessConsistencyProof":[],"witnessedCheckpoint":{cp_json}}}]}}"#,
        vec!["{}"; MAX_ENVELOPE_INCLUSIONS + 1].join(",")
    );
    assert_eq!(
        refusal_code(&parse_transparency_proof_envelope(&over_inclusions).unwrap_err()),
        KeyingVerificationCode::InvalidShape
    );

    // 3. Over MAX_ENVELOPE_JSON_VALUES (65,536 values) -> refused before walking.
    let over_values = format!(r#"{{"logs":[{}]}}"#, vec!["0"; 65_537].join(","));
    assert!(parse_transparency_proof_envelope(&over_values).is_err());
}

#[test]
fn a_consistency_failure_is_of_signed_checkpoints_and_named_by_its_refusal() {
    use TransparencyProofFailureKind::{ConsistencyFailed, Equivocation, Other, Rollback};
    for (code, direct, consistency) in [
        (
            KeyingVerificationCode::Equivocation,
            Equivocation,
            Equivocation,
        ),
        (KeyingVerificationCode::Rollback, Rollback, Rollback),
        (
            KeyingVerificationCode::HashMismatch,
            Other,
            ConsistencyFailed,
        ),
        (KeyingVerificationCode::InvalidShape, Other, Other),
    ] {
        let refusal = || KeyingRefusal::verification(code, "refused");
        let signed = |error: &TransparencyProofError| {
            (error.current_authenticated, error.witnessed_authenticated)
        };
        let failure = TransparencyProofError::from_refusal(None, refusal());
        assert_eq!((failure.kind, signed(&failure)), (direct, (false, false)));
        let failure = TransparencyProofError::from_consistency_refusal("log".into(), refusal());
        assert_eq!(
            (failure.kind, signed(&failure)),
            (consistency, (true, true))
        );
        assert_eq!(failure.log_id.as_deref(), Some("log"));
        assert_eq!(failure.refusal, refusal());
    }
}
