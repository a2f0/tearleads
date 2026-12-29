#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use super::envelope::{
    ExpectedLogPinAnchor, TransparencyVerificationPolicy, verify_bridge_consistency,
    verify_log_proof_bundle,
};
use super::envelope_tests::{GLOBAL_LOG, TestLogFixture, refusal_code, root_pop_leaf};
use super::frame::rfc6962_leaf_hash;
use super::freshness::{
    MAX_CHECKPOINT_AGE_SECONDS, MAX_WITNESS_LAG_SECONDS, TransparencyFreshnessStatus,
    UnwitnessedCheckpointEntry, UnwitnessedCheckpointQueue,
};
use super::manifest::{GenesisSnapshotAnchor, SourceCheckpointAnchor};
use super::tree::rfc6962_merkle_root;
use crate::encode_lower_hex;
use crate::keying::KeyingVerificationCode;

#[test]
fn strict_witnessed_policy_refuses_unwitnessed_suffix_and_accepts_witnessed_leaf() {
    let mut fx = TestLogFixture::new(
        GLOBAL_LOG,
        [0x14u8; 32],
        "w1.tearleads.com/v1",
        [0x24u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let leaf0 = root_pop_leaf("u0", 20);
    let leaf1 = root_pop_leaf("u1", 21);
    fx.append_leaf(&leaf0);
    fx.append_leaf(&leaf1);

    // Leaf 1 is in unwitnessed suffix (seen=2, wit=1): strict_witnessed refuses!
    let suffix_bundle = fx.build_bundle((2, 1), (0, 0), 1_000, &[1], 2);
    assert!(
        verify_log_proof_bundle(
            &fx.log,
            &ExpectedLogPinAnchor::default(),
            &suffix_bundle,
            &[&leaf1],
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
        &[&leaf0],
        TransparencyVerificationPolicy::strict_witnessed(),
        1_050,
    )
    .unwrap();
    assert!(verified.verified_leaves[0].included_in_witnessed);
    assert_eq!(verified.verified_leaves[0].tree_size, 1);
}

#[test]
fn dual_freshness_warns_past_15m_and_fails_closed_past_24h_on_either_timer() {
    let mut fx = TestLogFixture::new(
        GLOBAL_LOG,
        [0x15u8; 32],
        "w1.tearleads.com/v1",
        [0x25u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let leaf0 = root_pop_leaf("u0", 30);
    let leaf1 = root_pop_leaf("u1", 31);
    fx.append_leaf(&leaf0);
    fx.append_leaf(&leaf1);

    // Quorum timer degraded (> 15m, <= 24h) -> Degraded.
    let bundle = fx.build_bundle((2, 1), (0, 0), 1_000, &[0], 2);
    let degraded = verify_log_proof_bundle(
        &fx.log,
        &ExpectedLogPinAnchor::default(),
        &bundle,
        &[&leaf0],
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
                &[&leaf0],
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
                &[&leaf0],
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
    let h0 = rfc6962_leaf_hash(&leaf0.canonical_frame_bytes().unwrap());
    let h1 = rfc6962_leaf_hash(&leaf1.canonical_frame_bytes().unwrap());
    let genesis_root = encode_lower_hex(&rfc6962_merkle_root(&[h0, h1]));
    let genesis = GenesisSnapshotAnchor {
        tree_size: 2,
        log_root: genesis_root,
        source_checkpoint: Some(SourceCheckpointAnchor {
            log_id: "transparency.tearleads.com/v1/staging/r1".to_owned(),
            tree_size: 10,
            log_root: encode_lower_hex(&[0x55; 32]),
            break_glass_dr: false,
        }),
    };
    let mut fx = TestLogFixture::new(
        GLOBAL_LOG,
        [0x16u8; 32],
        "w1.tearleads.com/v1",
        [0x26u8; 32],
        genesis,
    );
    fx.append_leaf(&leaf0);
    fx.append_leaf(&leaf1);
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
