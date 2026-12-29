#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use super::envelope::{
    ExpectedLogPinAnchor, TransparencyPinAnchor, TransparencyProofFailureKind,
    TransparencyVerificationPolicy, verify_transparency_proof_envelope_detailed,
};
use super::envelope_parse::{
    MAX_ENVELOPE_INCLUSIONS, MAX_ENVELOPE_LOGS, TransparencyProofEnvelope,
    parse_transparency_proof_envelope,
};
use super::envelope_tests::{
    GLOBAL_LOG, TestLogFixture, refusal_code, root_pop_leaf, unpinned_map,
};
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

    let unpinned = unpinned_map(&[GLOBAL_LOG]);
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
            &unpinned,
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
    let unpinned_both = unpinned_map(&[GLOBAL_LOG, SHARD_LOG]);
    let ok = verify_transparency_proof_envelope_detailed(
        &manifest,
        &unpinned_both,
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
        &unpinned_both,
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
        &unpinned_both,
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

#[test]
fn multi_log_envelope_surfaces_security_violation_over_harmless_failure_in_other_log() {
    let mut global_fx = TestLogFixture::new(
        GLOBAL_LOG,
        [0x37u8; 32],
        "w1.tearleads.com/v1",
        [0x47u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let mut shard_fx = TestLogFixture::new(
        SHARD_LOG,
        [0x38u8; 32],
        "w2.tearleads.com/v1",
        [0x48u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    let u0 = root_pop_leaf("u0", 95);
    let u1 = root_pop_leaf("u1", 96);
    global_fx.append_leaf(&u0);
    global_fx.append_leaf(&u1);
    shard_fx.append_leaf(&u0);
    shard_fx.append_leaf(&u1);

    let mut org_shards = BTreeMap::new();
    let _ = org_shards.insert("org-alpha".to_owned(), shard_fx.log.clone());
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Staging,
        global_log: global_fx.log.clone(),
        org_shards,
    };

    let mut expected = pinned_map_at_size2(&global_fx);
    let shard_cp = shard_fx.checkpoint_at(2, None, Some(1_000));
    let _ = expected.insert(
        SHARD_LOG.to_owned(),
        ExpectedLogPinAnchor {
            seen: Some(TransparencyPinAnchor::from_checkpoint(&shard_cp)),
            witnessed: Some(TransparencyPinAnchor::from_checkpoint(&shard_cp)),
            unwitnessed_queue: UnwitnessedCheckpointQueue::new(),
        },
    );

    // Case 1: GLOBAL_LOG misses inclusion proof (Other), while SHARD_LOG carries a fork
    // (Equivocation) -> MUST return Equivocation attributed to SHARD_LOG!
    let mut global_missing_inc = global_fx.build_bundle((2, 2), (2, 2), 1_050, &[], 2);
    global_missing_inc.inclusions.clear();
    let mut shard_fork = shard_fx.build_bundle((2, 2), (2, 2), 1_050, &[], 2);
    shard_fork.current_checkpoint =
        shard_fx.checkpoint_at(2, Some(encode_lower_hex(&[0xcc; 32])), None);
    let err1 = verify_transparency_proof_envelope_detailed(
        &manifest,
        &expected,
        &TransparencyProofEnvelope {
            logs: vec![global_missing_inc, shard_fork],
        },
        std::slice::from_ref(&u0),
        &[],
        TransparencyVerificationPolicy::default(),
        1_100,
    )
    .unwrap_err();
    assert_eq!(err1.log_id.as_deref(), Some(SHARD_LOG));
    assert_eq!(err1.kind, TransparencyProofFailureKind::Equivocation);

    // Case 2: required SHARD_LOG is omitted (Other), while GLOBAL_LOG rolls back (Rollback)
    // -> MUST return Rollback attributed to GLOBAL_LOG!
    let global_rb = global_fx.build_bundle((1, 1), (0, 0), 1_050, &[0], 1);
    let err2 = verify_transparency_proof_envelope_detailed(
        &manifest,
        &expected,
        &TransparencyProofEnvelope {
            logs: vec![global_rb],
        },
        &[],
        &[GLOBAL_LOG, SHARD_LOG],
        TransparencyVerificationPolicy::default(),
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
    let err3 = verify_transparency_proof_envelope_detailed(
        &manifest,
        &unpinned_map(&[GLOBAL_LOG]),
        &TransparencyProofEnvelope {
            logs: vec![dup_ok, dup_fork],
        },
        &[],
        &[],
        TransparencyVerificationPolicy::default(),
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
    let mut fx = TestLogFixture::new(
        GLOBAL_LOG,
        [0x39u8; 32],
        "w1.tearleads.com/v1",
        [0x49u8; 32],
        GenesisSnapshotAnchor::greenfield(),
    );
    fx.append_leaf(&root_pop_leaf("u0", 99));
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
