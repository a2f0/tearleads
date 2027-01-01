#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use super::envelope::{
    ExpectedLogPinAnchor, TransparencyProofFailureKind, TransparencyVerificationPolicy,
    verify_bridge_consistency, verify_log_proof_bundle,
};
use super::envelope_tests::{
    GLOBAL_LOG, SHARD_LOG, TestLogFixture, flip_first_char, pinned_map, refusal_code,
    root_pop_leaf, unpinned_map, verify_envelope_default,
};
use super::frame::rfc6962_leaf_hash;
use super::freshness::{
    MAX_CHECKPOINT_AGE_SECONDS, MAX_WITNESS_LAG_SECONDS, TransparencyFreshnessStatus,
    UnwitnessedCheckpointEntry, UnwitnessedCheckpointQueue,
};
use super::leaf::TransparencyLeaf;
use super::manifest::{GenesisSnapshotAnchor, SourceCheckpointAnchor};
use super::tree::rfc6962_merkle_root;
use crate::encode_lower_hex;
use crate::keying::KeyingVerificationCode;

fn genesis_fixture_for_two_leaves(
    key_seed: u8,
    witness_seed: u8,
    leaf0: &TransparencyLeaf,
    leaf1: &TransparencyLeaf,
) -> TestLogFixture {
    let h0 = rfc6962_leaf_hash(&leaf0.canonical_frame_bytes().unwrap());
    let h1 = rfc6962_leaf_hash(&leaf1.canonical_frame_bytes().unwrap());
    let genesis = GenesisSnapshotAnchor {
        tree_size: 2,
        log_root: encode_lower_hex(&rfc6962_merkle_root(&[h0, h1])),
        source_checkpoint: Some(SourceCheckpointAnchor {
            log_id: "transparency.tearleads.com/v1/staging/r1".to_owned(),
            tree_size: 10,
            log_root: encode_lower_hex(&[0x55; 32]),
            break_glass_dr: false,
        }),
    };
    let mut fx = TestLogFixture::new(
        GLOBAL_LOG,
        [key_seed; 32],
        "w1.tearleads.com/v1",
        [witness_seed; 32],
        genesis,
    );
    fx.append_leaf(leaf0);
    fx.append_leaf(leaf1);
    fx
}

#[test]
fn strict_witnessed_policy_refuses_unwitnessed_suffix_and_accepts_witnessed_leaf() {
    let mut fx = TestLogFixture::greenfield_global(0x14, 0x24);
    let leaves = fx.append_root_pops(&[("u0", 20), ("u1", 21)]);

    // Leaf 1 is in unwitnessed suffix (seen=2, wit=1): strict_witnessed refuses!
    let suffix_bundle = fx.build_bundle((2, 1), (0, 0), 1_000, &[1], 2);
    assert!(
        verify_log_proof_bundle(
            &fx.log,
            &ExpectedLogPinAnchor::default(),
            &suffix_bundle,
            &[&leaves[1]],
            TransparencyVerificationPolicy::strict_witnessed(),
            1_050,
        )
        .is_err()
    );

    // Leaf 0 proven directly against witnessedCheckpoint (size 1): strict_witnessed accepts!
    let wit_bundle = fx.build_bundle((2, 1), (0, 0), 1_000, &[0], 1);
    let verified = verify_log_proof_bundle(
        &fx.log,
        &ExpectedLogPinAnchor::default(),
        &wit_bundle,
        &[&leaves[0]],
        TransparencyVerificationPolicy::strict_witnessed(),
        1_050,
    )
    .unwrap();
    assert!(verified.verified_leaves[0].included_in_witnessed);
    assert_eq!(verified.verified_leaves[0].tree_size, 1);
}

#[test]
fn dual_freshness_warns_past_15m_and_fails_closed_past_24h_on_either_timer() {
    let mut fx = TestLogFixture::greenfield_global(0x15, 0x25);
    let leaves = fx.append_root_pops(&[("u0", 30), ("u1", 31)]);

    // Quorum timer degraded (> 15m, <= 24h) -> Degraded.
    let bundle = fx.build_bundle((2, 1), (0, 0), 1_000, &[0], 2);
    let degraded = verify_log_proof_bundle(
        &fx.log,
        &ExpectedLogPinAnchor::default(),
        &bundle,
        &[&leaves[0]],
        TransparencyVerificationPolicy::default(),
        1_000 + MAX_WITNESS_LAG_SECONDS + 1,
    )
    .unwrap();
    assert!(matches!(
        degraded.freshness,
        TransparencyFreshnessStatus::Degraded { .. }
    ));

    // Quorum timer expired (> 24h) -> MissingDependency fail-closed!
    assert_eq!(
        refusal_code(
            &verify_log_proof_bundle(
                &fx.log,
                &ExpectedLogPinAnchor::default(),
                &bundle,
                &[&leaves[0]],
                TransparencyVerificationPolicy::default(),
                1_000 + MAX_CHECKPOINT_AGE_SECONDS + 1,
            )
            .unwrap_err()
        ),
        KeyingVerificationCode::MissingDependency
    );

    // Quiet-log fresh witness cosignature CANNOT mask an unwitnessed queue > 24h old!
    let now = 200_000;
    let quiet_bundle = fx.build_bundle((2, 1), (0, 0), now - 30, &[0], 2);
    let stale_queue_expected = ExpectedLogPinAnchor {
        seen: None,
        witnessed: None,
        unwitnessed_queue: UnwitnessedCheckpointQueue::from_entries(vec![
            UnwitnessedCheckpointEntry {
                tree_size: 2,
                first_seen_unix_seconds: now - MAX_CHECKPOINT_AGE_SECONDS - 1,
            },
        ])
        .unwrap(),
    };
    assert_eq!(
        refusal_code(
            &verify_log_proof_bundle(
                &fx.log,
                &stale_queue_expected,
                &quiet_bundle,
                &[&leaves[0]],
                TransparencyVerificationPolicy::default(),
                now,
            )
            .unwrap_err()
        ),
        KeyingVerificationCode::MissingDependency
    );
}

#[test]
fn genesis_snapshot_anchor_requires_consistency_from_genesis_and_bridge_consistency_works() {
    let leaf0 = root_pop_leaf("u0", 40);
    let leaf1 = root_pop_leaf("u1", 41);
    let leaf2 = root_pop_leaf("u2", 42);
    let mut fx = genesis_fixture_for_two_leaves(0x16, 0x26, &leaf0, &leaf1);
    fx.append_leaf(&leaf2);

    // Unpinned client MUST receive consistency proof from genesisTreeSize=2 -> 3.
    let missing_genesis_proof = fx.build_bundle((3, 3), (0, 0), 1_000, &[2], 3);
    assert_eq!(
        refusal_code(
            &verify_log_proof_bundle(
                &fx.log,
                &ExpectedLogPinAnchor::default(),
                &missing_genesis_proof,
                &[&leaf2],
                TransparencyVerificationPolicy::default(),
                1_050,
            )
            .unwrap_err()
        ),
        KeyingVerificationCode::MissingDependency
    );

    let valid_from_genesis = fx.build_bundle((3, 3), (2, 2), 1_000, &[2], 3);
    assert!(
        verify_log_proof_bundle(
            &fx.log,
            &ExpectedLogPinAnchor::default(),
            &valid_from_genesis,
            &[&leaf2],
            TransparencyVerificationPolicy::default(),
            1_050,
        )
        .is_ok()
    );

    // Bridge consistency verifies in either argument order (min -> max).
    let cp2 = fx.checkpoint_at(2, None, None).unsigned.validate().unwrap();
    let cp3 = fx.checkpoint_at(3, None, None).unsigned.validate().unwrap();
    let proof_2_3 = fx.consistency_hex(2, 3);
    assert!(verify_bridge_consistency(&fx.log, &cp2, &cp3, &proof_2_3).is_ok());
    assert!(verify_bridge_consistency(&fx.log, &cp3, &cp2, &proof_2_3).is_ok());
}

#[test]
fn genesis_anchor_allows_map_root_at_genesis_and_rejects_unauthenticated_rollback() {
    let leaf0 = root_pop_leaf("u0", 50);
    let leaf1 = root_pop_leaf("u1", 51);
    let fx = genesis_fixture_for_two_leaves(0x17, 0x27, &leaf0, &leaf1);
    let manifest = fx.staging_manifest(&[]);

    // Valid Option A+/B checkpoint at genesisTreeSize=2 with mapRoot: Some MUST pass.
    let map_root = Some(encode_lower_hex(&[0xab; 32]));
    let mut genesis_with_map = fx.build_bundle((2, 2), (2, 2), 1_000, &[0], 2);
    genesis_with_map.current_checkpoint = fx.checkpoint_at(2, map_root.clone(), None);
    genesis_with_map.witnessed_checkpoint = fx.checkpoint_at(2, map_root, Some(1_000));
    let unpinned = unpinned_map(&[GLOBAL_LOG]);
    verify_envelope_default(
        &manifest,
        &unpinned,
        vec![genesis_with_map],
        std::slice::from_ref(&leaf0),
        &[],
        1_050,
    )
    .unwrap();

    // Unauthenticated (bad ML-DSA-87 sig) checkpoint with treeSize=0 < genesisTreeSize=2
    // MUST fail as SignatureMismatch (Other, NOT a proven Rollback violation).
    let mut forged_below_genesis = fx.build_bundle((0, 0), (0, 0), 1_000, &[], 0);
    forged_below_genesis.current_checkpoint.signature =
        flip_first_char(&forged_below_genesis.current_checkpoint.signature);
    let err = verify_envelope_default(
        &manifest,
        &unpinned,
        vec![forged_below_genesis],
        &[],
        &[],
        1_050,
    )
    .unwrap_err();
    assert_eq!(
        refusal_code(&err.refusal),
        KeyingVerificationCode::SignatureMismatch
    );
    assert_eq!(err.kind, TransparencyProofFailureKind::Other);
    assert!(!err.is_security_violation());
}

#[test]
fn consistency_failure_classification_distinguishes_root_mismatch_from_malformed_shapes() {
    let mut fx = TestLogFixture::greenfield_global(0x18, 0x28);
    let leaves = fx.append_root_pops(&[("u0", 60), ("u1", 61), ("u2", 62)]);
    let manifest = fx.staging_manifest(&[]);
    let pinned = pinned_map(&[(GLOBAL_LOG, fx.pinned_anchor_at(2, 1_000))]);

    let base = fx.build_bundle((3, 3), (2, 2), 1_050, &[2], 3);
    let mut wrong_root = base.clone();
    wrong_root.client_consistency_proof[0] = encode_lower_hex(&[0xff; 32]);
    let mut truncated = base.clone();
    truncated.client_consistency_proof.clear();
    let mut extra_node = base.clone();
    extra_node
        .client_consistency_proof
        .push(encode_lower_hex(&[0x11; 32]));
    let mut bad_hex = base;
    bad_hex.client_consistency_proof[0] = "not-a-hex-digest".to_owned();

    for (bundle, pins, want_code, want_kind) in [
        (
            wrong_root,
            &pinned,
            KeyingVerificationCode::HashMismatch,
            TransparencyProofFailureKind::ConsistencyFailed,
        ),
        (
            truncated,
            &pinned,
            KeyingVerificationCode::MissingDependency,
            TransparencyProofFailureKind::Other,
        ),
        (
            extra_node,
            &pinned,
            KeyingVerificationCode::InvalidShape,
            TransparencyProofFailureKind::Other,
        ),
        (
            bad_hex,
            &pinned,
            KeyingVerificationCode::HashMismatch,
            TransparencyProofFailureKind::Other,
        ),
    ] {
        let err = verify_envelope_default(
            &manifest,
            pins,
            vec![bundle],
            std::slice::from_ref(&leaves[2]),
            &[],
            1_100,
        )
        .unwrap_err();
        assert_eq!(refusal_code(&err.refusal), want_code);
        assert_eq!(err.kind, want_kind);
    }

    // Unpinned client receiving non-empty consistency proof -> InvalidShape + Other (not violation).
    let mut non_empty_unpinned = fx.build_bundle((2, 2), (0, 0), 1_050, &[0], 2);
    non_empty_unpinned
        .client_consistency_proof
        .push(encode_lower_hex(&[0x22; 32]));
    let err = verify_envelope_default(
        &manifest,
        &unpinned_map(&[GLOBAL_LOG]),
        vec![non_empty_unpinned],
        std::slice::from_ref(&leaves[0]),
        &[],
        1_100,
    )
    .unwrap_err();
    assert_eq!(
        refusal_code(&err.refusal),
        KeyingVerificationCode::InvalidShape
    );
    assert_eq!(err.kind, TransparencyProofFailureKind::Other);
}

#[test]
fn junk_duplicate_and_missing_anchor_bundles_never_hide_security_violation() {
    let mut global_fx = TestLogFixture::greenfield_global(0x51, 0x61);
    let mut shard_fx = TestLogFixture::greenfield(SHARD_LOG, 0x52, "w2.tearleads.com/v1", 0x62);
    let mut unknown_fx = TestLogFixture::greenfield(
        "transparency.tearleads.com/v1/staging/unpinned",
        0x53,
        "w3.tearleads.com/v1",
        0x63,
    );
    let leaves = global_fx.append_root_pops(&[("u0", 71), ("u1", 72)]);
    shard_fx.append_leaf(&leaves[0]);
    unknown_fx.append_leaf(&leaves[0]);

    let manifest = global_fx.staging_manifest(&[("org-alpha", &shard_fx.log)]);
    let expected_global_only = pinned_map(&[(GLOBAL_LOG, global_fx.pinned_anchor_at(2, 1_000))]);

    // 1. Omitting expected_pins entry for a log MUST refuse MissingDependency (never silently unpinned).
    let good_global = global_fx.build_bundle((2, 2), (2, 2), 1_050, &[0], 2);
    let missing_anchor_err = verify_envelope_default(
        &manifest,
        &BTreeMap::new(),
        vec![good_global.clone()],
        &[],
        &[],
        1_100,
    )
    .unwrap_err();
    assert_eq!(missing_anchor_err.log_id.as_deref(), Some(GLOBAL_LOG));
    assert_eq!(
        refusal_code(&missing_anchor_err.refusal),
        KeyingVerificationCode::MissingDependency
    );

    // Build a validly signed currentCheckpoint rollback with an unauthenticated witnessedCheckpoint.
    let mut global_rb = global_fx.build_bundle((1, 1), (0, 0), 1_050, &[0], 1);
    global_rb.witnessed_checkpoint.signature = "not-valid-sig".to_owned();
    let unknown_junk = unknown_fx.build_bundle((1, 1), (0, 0), 1_050, &[0], 1);
    let uncaptured_shard = shard_fx.build_bundle((1, 1), (0, 0), 1_050, &[0], 1);

    // 2. Unknown log, uncaptured log, and duplicate log MUST NOT hide GLOBAL_LOG's rollback,
    // and witnessed_authenticated MUST be false because rollback fired on currentCheckpoint.
    for logs in [
        vec![unknown_junk, global_rb.clone()],
        vec![uncaptured_shard, global_rb.clone()],
        vec![good_global, global_rb],
    ] {
        let err = verify_envelope_default(&manifest, &expected_global_only, logs, &[], &[], 1_100)
            .unwrap_err();
        assert_eq!(err.log_id.as_deref(), Some(GLOBAL_LOG));
        assert_eq!(err.kind, TransparencyProofFailureKind::Rollback);
        assert!(!err.witnessed_authenticated);
    }
}
