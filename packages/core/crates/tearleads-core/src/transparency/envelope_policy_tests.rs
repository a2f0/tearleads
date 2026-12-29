#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use super::envelope::{
    ExpectedLogPinAnchor, TransparencyPinAnchor, TransparencyProofFailureKind,
    TransparencyVerificationPolicy, verify_bridge_consistency, verify_log_proof_bundle,
    verify_transparency_proof_envelope_detailed,
};
use super::envelope_parse::TransparencyProofEnvelope;
use super::envelope_tests::{
    GLOBAL_LOG, SHARD_LOG, TestLogFixture, refusal_code, root_pop_leaf, unpinned_map,
};
use super::frame::rfc6962_leaf_hash;
use super::freshness::{
    MAX_CHECKPOINT_AGE_SECONDS, MAX_WITNESS_LAG_SECONDS, TransparencyFreshnessStatus,
    UnwitnessedCheckpointEntry, UnwitnessedCheckpointQueue,
};
use super::manifest::{
    GenesisSnapshotAnchor, SourceCheckpointAnchor, TRANSPARENCY_TRUST_MANIFEST_VERSION,
    TransparencyDeploymentTier, TransparencyTrustManifest,
};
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

#[test]
fn genesis_anchor_allows_map_root_at_genesis_and_rejects_unauthenticated_rollback() {
    let leaf0 = root_pop_leaf("u0", 50);
    let leaf1 = root_pop_leaf("u1", 51);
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
        [0x17u8; 32],
        "w1.tearleads.com/v1",
        [0x27u8; 32],
        genesis,
    );
    fx.append_leaf(&leaf0);
    fx.append_leaf(&leaf1);
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Staging,
        global_log: fx.log.clone(),
        org_shards: BTreeMap::new(),
    };

    // Valid Option A+/B checkpoint at genesisTreeSize=2 with mapRoot: Some MUST pass.
    let map_root = Some(encode_lower_hex(&[0xab; 32]));
    let mut genesis_with_map = fx.build_bundle((2, 2), (2, 2), 1_000, &[0], 2);
    genesis_with_map.current_checkpoint = fx.checkpoint_at(2, map_root.clone(), None);
    genesis_with_map.witnessed_checkpoint = fx.checkpoint_at(2, map_root, Some(1_000));
    let unpinned = unpinned_map(&[GLOBAL_LOG]);
    verify_transparency_proof_envelope_detailed(
        &manifest,
        &unpinned,
        &TransparencyProofEnvelope {
            logs: vec![genesis_with_map],
        },
        std::slice::from_ref(&leaf0),
        &[],
        TransparencyVerificationPolicy::default(),
        1_050,
    )
    .unwrap();

    // Unauthenticated (bad ML-DSA-87 sig) checkpoint with treeSize=0 < genesisTreeSize=2
    // MUST fail as SignatureMismatch (Other, NOT a proven Rollback violation).
    let mut forged_below_genesis = fx.build_bundle((0, 0), (0, 0), 1_000, &[], 0);
    let mut sig_bytes = forged_below_genesis
        .current_checkpoint
        .signature
        .into_bytes();
    sig_bytes[0] = if sig_bytes[0] == b'A' { b'B' } else { b'A' };
    forged_below_genesis.current_checkpoint.signature = String::from_utf8(sig_bytes).unwrap();
    let err = verify_transparency_proof_envelope_detailed(
        &manifest,
        &unpinned,
        &TransparencyProofEnvelope {
            logs: vec![forged_below_genesis],
        },
        &[],
        &[],
        TransparencyVerificationPolicy::default(),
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
    let mut fx = TestLogFixture::new(
        GLOBAL_LOG,
        [0x18u8; 32],
        "w1.tearleads.com/v1",
        [0x28u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let l0 = root_pop_leaf("u0", 60);
    let l1 = root_pop_leaf("u1", 61);
    let l2 = root_pop_leaf("u2", 62);
    fx.append_leaf(&l0);
    fx.append_leaf(&l1);
    fx.append_leaf(&l2);
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Staging,
        global_log: fx.log.clone(),
        org_shards: BTreeMap::new(),
    };
    let pin2 = fx.checkpoint_at(2, None, Some(1_000));
    let mut pinned = BTreeMap::new();
    let _ = pinned.insert(
        GLOBAL_LOG.to_owned(),
        ExpectedLogPinAnchor {
            seen: Some(TransparencyPinAnchor::from_checkpoint(&pin2)),
            witnessed: Some(TransparencyPinAnchor::from_checkpoint(&pin2)),
            unwitnessed_queue: UnwitnessedCheckpointQueue::new(),
        },
    );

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
        let err = verify_transparency_proof_envelope_detailed(
            &manifest,
            pins,
            &TransparencyProofEnvelope { logs: vec![bundle] },
            std::slice::from_ref(&l2),
            &[],
            TransparencyVerificationPolicy::default(),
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
    let err = verify_transparency_proof_envelope_detailed(
        &manifest,
        &unpinned_map(&[GLOBAL_LOG]),
        &TransparencyProofEnvelope {
            logs: vec![non_empty_unpinned],
        },
        std::slice::from_ref(&l0),
        &[],
        TransparencyVerificationPolicy::default(),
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
    let mut global_fx = TestLogFixture::new(
        GLOBAL_LOG,
        [0x51u8; 32],
        "w1.tearleads.com/v1",
        [0x61u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let mut shard_fx = TestLogFixture::new(
        SHARD_LOG,
        [0x52u8; 32],
        "w2.tearleads.com/v1",
        [0x62u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let mut unknown_fx = TestLogFixture::new(
        "transparency.tearleads.com/v1/staging/unpinned",
        [0x53u8; 32],
        "w3.tearleads.com/v1",
        [0x63u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let l0 = root_pop_leaf("u0", 71);
    let l1 = root_pop_leaf("u1", 72);
    global_fx.append_leaf(&l0);
    global_fx.append_leaf(&l1);
    shard_fx.append_leaf(&l0);
    unknown_fx.append_leaf(&l0);

    let mut org_shards = BTreeMap::new();
    let _ = org_shards.insert("org-alpha".to_owned(), shard_fx.log.clone());
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Staging,
        global_log: global_fx.log.clone(),
        org_shards,
    };

    let pin2 = global_fx.checkpoint_at(2, None, Some(1_000));
    let mut expected_global_only = BTreeMap::new();
    let _ = expected_global_only.insert(
        GLOBAL_LOG.to_owned(),
        ExpectedLogPinAnchor {
            seen: Some(TransparencyPinAnchor::from_checkpoint(&pin2)),
            witnessed: Some(TransparencyPinAnchor::from_checkpoint(&pin2)),
            unwitnessed_queue: UnwitnessedCheckpointQueue::new(),
        },
    );

    // 1. Omitting expected_pins entry for a log MUST refuse MissingDependency (never silently unpinned).
    let good_global = global_fx.build_bundle((2, 2), (2, 2), 1_050, &[0], 2);
    let missing_anchor_err = verify_transparency_proof_envelope_detailed(
        &manifest,
        &BTreeMap::new(),
        &TransparencyProofEnvelope {
            logs: vec![good_global.clone()],
        },
        &[],
        &[],
        TransparencyVerificationPolicy::default(),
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
        let err = verify_transparency_proof_envelope_detailed(
            &manifest,
            &expected_global_only,
            &TransparencyProofEnvelope { logs },
            &[],
            &[],
            TransparencyVerificationPolicy::default(),
            1_100,
        )
        .unwrap_err();
        assert_eq!(err.log_id.as_deref(), Some(GLOBAL_LOG));
        assert_eq!(err.kind, TransparencyProofFailureKind::Rollback);
        assert!(!err.witnessed_authenticated);
    }
}
