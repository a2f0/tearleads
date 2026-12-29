#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Evidence-integrity and deduplication regression tests for
//! [`crate::transparency::enforce_transparency_proof_and_commit`].

use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_core::transparency::{
    GenesisSnapshotAnchor, LogProofBundle, SourceCheckpointAnchor, TransparencyLeaf,
    TransparencyProofEnvelope, TransparencyTrustManifest, TransparencyVerificationPolicy,
};
use tearleads_sqlite::NativeSqliteConnection;

use crate::transparency::{
    CapturedTransparencyPins, TransparencyEnforcementError, TransparencyIncidentReport,
    TransparencyLogScope, capture_expected_transparency_pins,
    enforce_transparency_proof_and_commit,
};
use crate::transparency_enforce_tests::{
    EngineLogFixture, GLOBAL_LOG, enforce_single, make_ctx, make_manifest, open_db, user_leaf,
};

const NOW_SEC: u64 = 1_798_545_600;

fn setup_pinned_size_one(
    key_seed: u8,
    wit_seed: u8,
    prefix: &str,
) -> (
    NativeSqliteConnection,
    EngineLogFixture,
    TransparencyTrustManifest,
    CapturedTransparencyPins,
    TransparencyLeaf,
    usize,
) {
    let mut db = open_db();
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [key_seed; 32], "w-global", [wit_seed; 32]);
    let l0 = user_leaf(&format!("{prefix}-1"), key_seed);
    let l1 = user_leaf(&format!("{prefix}-2"), key_seed.wrapping_add(1));
    let i0 = fx.append(&l0);
    let i1 = fx.append(&l1);
    let manifest = make_manifest(&fx, None);
    let cap0 =
        capture_expected_transparency_pins(&mut db, &manifest, &[TransparencyLogScope::Global])
            .unwrap();
    assert!(
        enforce_single(
            &mut db,
            &manifest,
            &cap0,
            fx.bundle((1, 1), (0, 0), NOW_SEC - 30, &[i0], 1),
            &l0,
            TransparencyVerificationPolicy::default(),
            NOW_SEC,
        )
        .is_ok()
    );
    let cap1 =
        capture_expected_transparency_pins(&mut db, &manifest, &[TransparencyLogScope::Global])
            .unwrap();
    (db, fx, manifest, cap1, l1, i1)
}

fn signed_size_two_bundle(
    fx: &EngineLogFixture,
    leaf_idx: usize,
    wit_ts: u64,
    map_root: &str,
) -> LogProofBundle {
    let mut bundle = fx.bundle((2, 2), (1, 1), wit_ts, &[leaf_idx], 2);
    bundle.current_checkpoint = fx.checkpoint(2, Some(map_root.to_owned()), None);
    bundle.witnessed_checkpoint = fx.checkpoint(2, Some(map_root.to_owned()), Some(wit_ts));
    bundle
}

fn enforce_expect_equivocation(
    db: &mut NativeSqliteConnection,
    manifest: &TransparencyTrustManifest,
    captured: &CapturedTransparencyPins,
    bundles: Vec<LogProofBundle>,
    leaf: &TransparencyLeaf,
) -> Box<TransparencyIncidentReport> {
    let env = TransparencyProofEnvelope { logs: bundles };
    let ctx = make_ctx(
        manifest,
        captured,
        &env,
        std::slice::from_ref(leaf),
        TransparencyVerificationPolicy::default(),
        NOW_SEC,
    );
    match enforce_transparency_proof_and_commit(db, &ctx).unwrap_err() {
        TransparencyEnforcementError::SecurityViolation { incident, .. } => {
            assert_eq!(incident.code, KeyingVerificationCode::Equivocation);
            incident
        }
        other => panic!("expected SecurityViolation, got {other:?}"),
    }
}

#[test]
fn duplicate_bundle_unauthenticated_current_is_omitted_and_deduplicates_incidents() {
    let (mut db, fx, manifest, cap1, l1, i1) = setup_pinned_size_one(51, 52, "u-ev");
    let map_a = "1".repeat(64);
    let map_b = "2".repeat(64);
    let bundle_a = signed_size_two_bundle(&fx, i1, NOW_SEC - 20, &map_a);
    let signed_wit_b = fx.checkpoint(2, Some(map_b.clone()), Some(NOW_SEC - 10));

    for (attempt, (fake_issued_at, fake_sig)) in [
        ("2026-12-29T12:00:01.000Z", "not-a-valid-sig-1"),
        ("2026-12-29T12:00:02.000Z", "not-a-valid-sig-2"),
    ]
    .into_iter()
    .enumerate()
    {
        let mut bundle_b = signed_size_two_bundle(&fx, i1, NOW_SEC - 10, &"9".repeat(64));
        bundle_b.current_checkpoint.unsigned.issued_at = fake_issued_at.to_owned();
        bundle_b.current_checkpoint.signature = fake_sig.to_owned();
        bundle_b.witnessed_checkpoint = signed_wit_b.clone();

        let incident = enforce_expect_equivocation(
            &mut db,
            &manifest,
            &cap1,
            vec![bundle_a.clone(), bundle_b],
            &l1,
        );
        for forbidden in [
            "candidateSeenTreeSize",
            "candidateSeenLogRoot",
            "candidateSeenMapRoot",
            "candidateSeenIssuedAt",
            "candidateSeenSignatureSha256",
        ] {
            assert!(
                !incident.evidence_hashes.contains_key(forbidden),
                "attempt {attempt}: unauthenticated {forbidden} must be omitted"
            );
        }
        assert_evidence_pair(
            &incident,
            ("candidateWitnessedMapRoot", &map_b),
            ("conflictingMapRoot", &map_a),
            "candidateWitnessedSignatureSha256",
        );
    }

    let rows = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.code.as_str(), r.occurrence_count))
            .collect::<Vec<_>>(),
        vec![("equivocation", 2)]
    );
}

fn assert_evidence_pair(
    incident: &TransparencyIncidentReport,
    candidate_map: (&str, &str),
    conflicting_map: (&str, &str),
    candidate_sig_key: &str,
) {
    assert_eq!(
        incident
            .evidence_hashes
            .get(candidate_map.0)
            .map(String::as_str),
        Some(candidate_map.1)
    );
    assert_eq!(
        incident
            .evidence_hashes
            .get(conflicting_map.0)
            .map(String::as_str),
        Some(conflicting_map.1)
    );
    let cand_sig = incident.evidence_hashes.get(candidate_sig_key).unwrap();
    let conf_sig = incident
        .evidence_hashes
        .get("conflictingSignatureSha256")
        .unwrap();
    assert_ne!(cand_sig, conf_sig);
}

#[test]
fn duplicate_bundle_equivocation_records_both_conflicting_signed_roots() {
    let (mut db, fx, manifest, cap1, l1, i1) = setup_pinned_size_one(61, 62, "u-dup");
    let map_a = "a".repeat(64);
    let map_b = "b".repeat(64);
    let bundle_a = signed_size_two_bundle(&fx, i1, NOW_SEC - 20, &map_a);
    let bundle_b = signed_size_two_bundle(&fx, i1, NOW_SEC - 15, &map_b);

    let incident =
        enforce_expect_equivocation(&mut db, &manifest, &cap1, vec![bundle_a, bundle_b], &l1);
    assert_evidence_pair(
        &incident,
        ("candidateSeenMapRoot", &map_b),
        ("conflictingMapRoot", &map_a),
        "candidateSeenSignatureSha256",
    );
    assert_eq!(
        (
            incident
                .evidence_hashes
                .get("candidateSeenTreeSize")
                .map(String::as_str),
            incident
                .evidence_hashes
                .get("conflictingTreeSize")
                .map(String::as_str),
        ),
        (Some("2"), Some("2"))
    );
}

#[test]
fn non_greenfield_genesis_violations_preserve_signed_candidate_evidence() {
    let mut db = open_db();
    let mut fx_a = EngineLogFixture::new(GLOBAL_LOG, [71; 32], "w-global", [72; 32]);
    let mut fx_b = EngineLogFixture::new(GLOBAL_LOG, [71; 32], "w-global", [72; 32]);
    let l0 = user_leaf("u-gen-0", 70);
    let l1 = user_leaf("u-gen-1", 71);
    let l2 = user_leaf("u-gen-2", 72);
    let l_alt = user_leaf("u-gen-alt", 79);
    for leaf in [&l0, &l1, &l2] {
        fx_a.append(leaf);
    }
    fx_b.append(&l0);
    fx_b.append(&l_alt);

    let mut manifest = make_manifest(&fx_a, None);
    manifest.global_log.genesis_anchor = GenesisSnapshotAnchor {
        tree_size: 2,
        log_root: "f".repeat(64),
        source_checkpoint: Some(SourceCheckpointAnchor {
            log_id: "transparency.tearleads.com/v1/staging/prev".to_owned(),
            tree_size: 2,
            log_root: "e".repeat(64),
            break_glass_dr: false,
        }),
    };
    let cap =
        capture_expected_transparency_pins(&mut db, &manifest, &[TransparencyLogScope::Global])
            .unwrap();

    // Case 1: Two distinct validly signed currentCheckpoint genesis equivocations
    // (each paired with an unauthenticated witnessedCheckpoint) preserve
    // candidateSeen* evidence, omit candidateWitnessed*, and produce 2 distinct rows.
    for fork_fx in [&fx_a, &fx_b] {
        let mut bad_cur = fork_fx.bundle((2, 2), (0, 0), NOW_SEC - 20, &[1], 2);
        let expected_root = bad_cur.current_checkpoint.unsigned.log_root.clone();
        bad_cur.witnessed_checkpoint.signature = "invalid-witnessed-sig".to_owned();
        let incident = enforce_expect_equivocation(&mut db, &manifest, &cap, vec![bad_cur], &l1);
        assert_eq!(
            incident.evidence_hashes.get("candidateSeenLogRoot"),
            Some(&expected_root)
        );
        assert!(
            incident
                .evidence_hashes
                .contains_key("candidateSeenSignatureSha256")
        );
        assert!(
            !incident
                .evidence_hashes
                .contains_key("candidateWitnessedLogRoot")
                && !incident
                    .evidence_hashes
                    .contains_key("candidateWitnessedSignatureSha256")
        );
    }
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 2);

    // Case 2: Valid currentCheckpoint at size 3 paired with validly signed
    // witnessedCheckpoint rolled back below genesisTreeSize=2 records BOTH
    // candidateSeen* and candidateWitnessed* evidence.
    let bad_wit = fx_a.bundle((3, 1), (0, 0), NOW_SEC - 10, &[2], 3);
    let env = TransparencyProofEnvelope {
        logs: vec![bad_wit],
    };
    let ctx = make_ctx(
        &manifest,
        &cap,
        &env,
        std::slice::from_ref(&l2),
        TransparencyVerificationPolicy::default(),
        NOW_SEC,
    );
    match enforce_transparency_proof_and_commit(&mut db, &ctx).unwrap_err() {
        TransparencyEnforcementError::SecurityViolation { incident, .. } => {
            assert_eq!(incident.code, KeyingVerificationCode::Rollback);
            assert_eq!(
                incident
                    .evidence_hashes
                    .get("candidateSeenTreeSize")
                    .map(String::as_str),
                Some("3")
            );
            assert_eq!(
                incident
                    .evidence_hashes
                    .get("candidateWitnessedTreeSize")
                    .map(String::as_str),
                Some("1")
            );
            assert!(
                incident
                    .evidence_hashes
                    .contains_key("candidateSeenSignatureSha256")
            );
            assert!(
                incident
                    .evidence_hashes
                    .contains_key("candidateWitnessedSignatureSha256")
            );
        }
        other => panic!("expected Rollback SecurityViolation, got {other:?}"),
    }
}
