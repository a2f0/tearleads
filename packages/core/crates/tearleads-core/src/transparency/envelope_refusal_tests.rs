#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use super::envelope::{
    ExpectedLogPinAnchor, TransparencyPinAnchor, TransparencyProofFailureKind,
    TransparencyVerificationPolicy, verify_transparency_proof_envelope_detailed,
};
use super::envelope_parse::TransparencyProofEnvelope;
use super::envelope_tests::{GLOBAL_LOG, TestLogFixture, refusal_code, root_pop_leaf};
use super::freshness::UnwitnessedCheckpointQueue;
use super::manifest::{
    GenesisSnapshotAnchor, TRANSPARENCY_TRUST_MANIFEST_VERSION, TransparencyDeploymentTier,
    TransparencyTrustManifest,
};
use crate::encode_lower_hex;
use crate::keying::KeyingVerificationCode;

const SHARD_LOG: &str = "transparency.tearleads.com/v1/staging/shards/org-alpha";
const UNKNOWN_LOG: &str = "transparency.tearleads.com/v1/staging/shards/unpinned";

fn flip_first_char(text: &str) -> String {
    let mut bytes = text.as_bytes().to_vec();
    bytes[0] = if bytes[0] == b'A' { b'B' } else { b'A' };
    String::from_utf8(bytes).unwrap()
}

fn pinned_map_at_size2(fx: &TestLogFixture) -> BTreeMap<String, ExpectedLogPinAnchor> {
    let checkpoint = fx.checkpoint_at(2, None, Some(1_000));
    let mut expected = BTreeMap::new();
    let _ = expected.insert(
        GLOBAL_LOG.to_owned(),
        ExpectedLogPinAnchor {
            seen: Some(TransparencyPinAnchor::from_checkpoint(&checkpoint)),
            witnessed: Some(TransparencyPinAnchor::from_checkpoint(&checkpoint)),
            unwitnessed_queue: UnwitnessedCheckpointQueue::new(),
        },
    );
    expected
}

#[test]
fn envelope_refuses_bad_sigs_bad_quorum_unknown_or_dup_logs_and_dup_inclusions() {
    let mut fx = TestLogFixture::new(
        GLOBAL_LOG,
        [0x31u8; 32],
        "w1.tearleads.com/v1",
        [0x41u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let mut unknown_fx = TestLogFixture::new(
        UNKNOWN_LOG,
        [0x32u8; 32],
        "w2.tearleads.com/v1",
        [0x42u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let l0 = root_pop_leaf("u0", 70);
    let l1 = root_pop_leaf("u1", 71);
    let l2 = root_pop_leaf("u2", 72);
    fx.append_leaf(&l0);
    fx.append_leaf(&l1);
    fx.append_leaf(&l2);
    unknown_fx.append_leaf(&l0);

    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Staging,
        global_log: fx.log.clone(),
        org_shards: BTreeMap::new(),
    };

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

    let empty_pins = BTreeMap::new();
    for (env, want_code, want_kind) in [
        (
            TransparencyProofEnvelope {
                logs: vec![bad_cur_sig],
            },
            KeyingVerificationCode::SignatureMismatch,
            TransparencyProofFailureKind::Other,
        ),
        (
            TransparencyProofEnvelope {
                logs: vec![bad_wit_sig],
            },
            KeyingVerificationCode::SignatureMismatch,
            TransparencyProofFailureKind::Other,
        ),
        (
            TransparencyProofEnvelope {
                logs: vec![no_quorum],
            },
            KeyingVerificationCode::MissingDependency,
            TransparencyProofFailureKind::Other,
        ),
        (
            TransparencyProofEnvelope {
                logs: vec![unknown_bundle],
            },
            KeyingVerificationCode::ObjectMismatch,
            TransparencyProofFailureKind::Other,
        ),
        (
            TransparencyProofEnvelope {
                logs: vec![good.clone(), good],
            },
            KeyingVerificationCode::DuplicateEntry,
            TransparencyProofFailureKind::Other,
        ),
        (
            TransparencyProofEnvelope {
                logs: vec![dup_inc],
            },
            KeyingVerificationCode::DuplicateEntry,
            TransparencyProofFailureKind::Other,
        ),
    ] {
        let err = verify_transparency_proof_envelope_detailed(
            &manifest,
            &empty_pins,
            &env,
            std::slice::from_ref(&l0),
            &[],
            TransparencyVerificationPolicy::default(),
            1_050,
        )
        .unwrap_err();
        assert_eq!(refusal_code(&err.refusal), want_code);
        assert_eq!(err.kind, want_kind);
    }
}

#[test]
fn witnessed_pin_rollback_reports_rollback_security_violation() {
    let mut fx = TestLogFixture::new(
        GLOBAL_LOG,
        [0x36u8; 32],
        "w1.tearleads.com/v1",
        [0x46u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let l0 = root_pop_leaf("u0", 73);
    let l1 = root_pop_leaf("u1", 74);
    let l2 = root_pop_leaf("u2", 75);
    fx.append_leaf(&l0);
    fx.append_leaf(&l1);
    fx.append_leaf(&l2);
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Staging,
        global_log: fx.log.clone(),
        org_shards: BTreeMap::new(),
    };
    let expected = pinned_map_at_size2(&fx);
    let wit_rollback = fx.build_bundle((3, 1), (2, 0), 1_050, &[2], 3);
    let err = verify_transparency_proof_envelope_detailed(
        &manifest,
        &expected,
        &TransparencyProofEnvelope {
            logs: vec![wit_rollback],
        },
        std::slice::from_ref(&l2),
        &[],
        TransparencyVerificationPolicy::default(),
        1_100,
    )
    .unwrap_err();
    assert_eq!(refusal_code(&err.refusal), KeyingVerificationCode::Rollback);
    assert_eq!(err.kind, TransparencyProofFailureKind::Rollback);
    assert!(err.is_security_violation());
}

#[test]
fn required_log_ids_enforces_presence_and_pinning_without_leaves() {
    let mut global_fx = TestLogFixture::new(
        GLOBAL_LOG,
        [0x33u8; 32],
        "w1.tearleads.com/v1",
        [0x43u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let mut shard_fx = TestLogFixture::new(
        SHARD_LOG,
        [0x34u8; 32],
        "w2.tearleads.com/v1",
        [0x44u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    global_fx.append_leaf(&root_pop_leaf("u0", 80));
    shard_fx.append_leaf(&root_pop_leaf("u1", 81));

    let mut org_shards = BTreeMap::new();
    let _ = org_shards.insert("org-alpha".to_owned(), shard_fx.log.clone());
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Staging,
        global_log: global_fx.log.clone(),
        org_shards,
    };

    let both_env = TransparencyProofEnvelope {
        logs: vec![
            global_fx.build_bundle((1, 1), (0, 0), 1_000, &[], 1),
            shard_fx.build_bundle((1, 1), (0, 0), 1_000, &[], 1),
        ],
    };
    let ok = verify_transparency_proof_envelope_detailed(
        &manifest,
        &BTreeMap::new(),
        &both_env,
        &[],
        &[GLOBAL_LOG, SHARD_LOG],
        TransparencyVerificationPolicy::default(),
        1_050,
    )
    .unwrap();
    assert_eq!(ok.bundles.len(), 2);

    // Omitting required SHARD_LOG refuses with MissingDependency.
    let only_global = TransparencyProofEnvelope {
        logs: vec![global_fx.build_bundle((1, 1), (0, 0), 1_000, &[], 1)],
    };
    let err = verify_transparency_proof_envelope_detailed(
        &manifest,
        &BTreeMap::new(),
        &only_global,
        &[],
        &[GLOBAL_LOG, SHARD_LOG],
        TransparencyVerificationPolicy::default(),
        1_050,
    )
    .unwrap_err();
    assert_eq!(
        refusal_code(&err.refusal),
        KeyingVerificationCode::MissingDependency
    );

    // Naming an unpinned logId in required_log_ids refuses with ObjectMismatch.
    let err = verify_transparency_proof_envelope_detailed(
        &manifest,
        &BTreeMap::new(),
        &both_env,
        &[],
        &[UNKNOWN_LOG],
        TransparencyVerificationPolicy::default(),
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
    let mut fx = TestLogFixture::new(
        GLOBAL_LOG,
        [0x35u8; 32],
        "w1.tearleads.com/v1",
        [0x45u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let l0 = root_pop_leaf("u0", 90);
    let l1 = root_pop_leaf("u1", 91);
    fx.append_leaf(&l0);
    fx.append_leaf(&l1);
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Staging,
        global_log: fx.log.clone(),
        org_shards: BTreeMap::new(),
    };
    let expected = pinned_map_at_size2(&fx);

    // Validly signed forked currentCheckpoint paired with UNWITNESSED witnessedCheckpoint
    // MUST still classify as Equivocation (not masked as MissingDependency quorum failure).
    let mut forked_no_quorum = fx.build_bundle((2, 2), (2, 2), 1_050, &[0], 2);
    forked_no_quorum.current_checkpoint =
        fx.checkpoint_at(2, Some(encode_lower_hex(&[0xee; 32])), None);
    forked_no_quorum
        .witnessed_checkpoint
        .witness_cosignatures
        .clear();
    let eq_err = verify_transparency_proof_envelope_detailed(
        &manifest,
        &expected,
        &TransparencyProofEnvelope {
            logs: vec![forked_no_quorum],
        },
        std::slice::from_ref(&l0),
        &[],
        TransparencyVerificationPolicy::default(),
        1_100,
    )
    .unwrap_err();
    assert_eq!(
        refusal_code(&eq_err.refusal),
        KeyingVerificationCode::Equivocation
    );
    assert_eq!(eq_err.kind, TransparencyProofFailureKind::Equivocation);

    // Validly signed rolled-back currentCheckpoint paired with UNWITNESSED witnessedCheckpoint
    // MUST still classify as Rollback.
    let mut rb_no_quorum = fx.build_bundle((1, 1), (0, 0), 1_050, &[0], 1);
    rb_no_quorum
        .witnessed_checkpoint
        .witness_cosignatures
        .clear();
    let rb_err = verify_transparency_proof_envelope_detailed(
        &manifest,
        &expected,
        &TransparencyProofEnvelope {
            logs: vec![rb_no_quorum],
        },
        std::slice::from_ref(&l0),
        &[],
        TransparencyVerificationPolicy::default(),
        1_100,
    )
    .unwrap_err();
    assert_eq!(
        refusal_code(&rb_err.refusal),
        KeyingVerificationCode::Rollback
    );
    assert_eq!(rb_err.kind, TransparencyProofFailureKind::Rollback);
}
