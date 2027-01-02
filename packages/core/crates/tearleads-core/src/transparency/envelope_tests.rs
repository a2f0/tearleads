#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use super::envelope::{
    ExpectedLogPinAnchor, TransparencyPinAnchor, TransparencyProofError,
    TransparencyVerificationPolicy, VerifiedTransparencyProofEnvelope, verify_log_proof_bundle,
    verify_transparency_proof_envelope, verify_transparency_proof_envelope_detailed,
};
use super::envelope_parse::{
    KnownLogCheckpoint, LogProofBundle, TransparencyProofEnvelope, encode_known_checkpoints_json,
    parse_known_checkpoints_json, parse_transparency_proof_envelope,
};
use super::freshness::{UnwitnessedCheckpointEntry, UnwitnessedCheckpointQueue};
use super::leaf::{PrincipalPolicyHeadLeaf, RootIdentityPopLeaf, TransparencyLeaf};
use super::manifest::{TransparencyDeploymentTier, TransparencyTrustManifest};
use super::test_log::TestLog;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::{KeyingRefusalKind, KeyingVerificationCode};

pub(super) const GLOBAL_LOG: &str = "transparency.tearleads.com/v1/staging";
pub(super) const SHARD_LOG: &str = "transparency.tearleads.com/v1/staging/shards/org-alpha";

pub(super) const STAGING: TransparencyDeploymentTier = TransparencyDeploymentTier::Staging;

/// The deployment-wide log, with one witness.
pub(super) fn global_log(key_seed: u8, witness_seed: u8) -> TestLog {
    TestLog::new(
        GLOBAL_LOG,
        key_seed,
        &[("w1.tearleads.com/v1", witness_seed)],
    )
}

/// The log of the organization `org-alpha`, with one witness.
pub(super) fn shard_log(key_seed: u8, witness_seed: u8) -> TestLog {
    TestLog::new(
        SHARD_LOG,
        key_seed,
        &[("w2.tearleads.com/v1", witness_seed)],
    )
}

pub(super) fn append_root_pops(log: &mut TestLog, specs: &[(&str, u8)]) -> Vec<TransparencyLeaf> {
    specs
        .iter()
        .map(|&(user_id, byte)| {
            let leaf = root_pop_leaf(user_id, byte);
            log.append(&leaf);
            leaf
        })
        .collect()
}

pub(super) fn pinned_anchor_at(
    log: &TestLog,
    size: usize,
    witnessed_at: u64,
) -> ExpectedLogPinAnchor {
    let checkpoint = log.checkpoint(size, None, Some(witnessed_at));
    ExpectedLogPinAnchor {
        seen: Some(TransparencyPinAnchor::from_checkpoint(&checkpoint)),
        witnessed: Some(TransparencyPinAnchor::from_checkpoint(&checkpoint)),
        unwitnessed_queue: UnwitnessedCheckpointQueue::new(),
    }
}

pub(super) fn unpinned_map(log_ids: &[&str]) -> BTreeMap<String, ExpectedLogPinAnchor> {
    log_ids
        .iter()
        .map(|&id| (id.to_owned(), ExpectedLogPinAnchor::default()))
        .collect()
}

pub(super) fn pinned_map(
    entries: &[(&str, ExpectedLogPinAnchor)],
) -> BTreeMap<String, ExpectedLogPinAnchor> {
    entries
        .iter()
        .map(|(id, anchor)| ((*id).to_owned(), anchor.clone()))
        .collect()
}

pub(super) fn flip_first_char(text: &str) -> String {
    let mut bytes = text.as_bytes().to_vec();
    bytes[0] = if bytes[0] == b'A' { b'B' } else { b'A' };
    String::from_utf8(bytes).unwrap()
}

pub(super) fn verify_envelope_default(
    manifest: &TransparencyTrustManifest,
    expected_pins: &BTreeMap<String, ExpectedLogPinAnchor>,
    logs: Vec<LogProofBundle>,
    required_leaves: &[TransparencyLeaf],
    required_log_ids: &[&str],
    now: u64,
) -> Result<VerifiedTransparencyProofEnvelope, TransparencyProofError> {
    verify_transparency_proof_envelope_detailed(
        manifest,
        expected_pins,
        &TransparencyProofEnvelope { logs },
        required_leaves,
        required_log_ids,
        TransparencyVerificationPolicy::default(),
        now,
    )
}

pub(super) fn root_pop_leaf(user_id: &str, byte: u8) -> TransparencyLeaf {
    let hex = encode_lower_hex(&sha256_bytes(&[byte]));
    TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: hex.clone(),
        root_recovery_key_fingerprint: hex.clone(),
        identity_bundle_fingerprint: hex.clone(),
        statement_hash: hex,
    })
}

fn org_policy_leaf(org_id: &str, version: u64, byte: u8) -> TransparencyLeaf {
    let hex = encode_lower_hex(&sha256_bytes(&[byte]));
    TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: org_id.to_owned(),
        principal_type: ManagedPrincipalKind::Organization,
        principal_id: org_id.to_owned(),
        policy_version: version,
        key_epoch: 1,
        state_hash: hex.clone(),
        key_fingerprint: hex,
        prev_hash: if version == 1 {
            None
        } else {
            Some(encode_lower_hex(&sha256_bytes(&[byte.wrapping_sub(1)])))
        },
    })
}

pub(super) fn refusal_code(err: &crate::keying::KeyingRefusal) -> KeyingVerificationCode {
    match err.kind {
        KeyingRefusalKind::Verification(code) => code,
        other => panic!("expected Verification refusal, got {other:?}"),
    }
}

#[test]
fn known_checkpoints_json_roundtrips_and_rejects_malformed_or_duplicate() {
    let known = vec![
        KnownLogCheckpoint {
            log_id: GLOBAL_LOG.to_owned(),
            seen_tree_size: 12,
            witnessed_tree_size: 10,
        },
        KnownLogCheckpoint {
            log_id: SHARD_LOG.to_owned(),
            seen_tree_size: 5,
            witnessed_tree_size: 5,
        },
    ];
    let encoded = encode_known_checkpoints_json(&known).unwrap();
    assert_eq!(parse_known_checkpoints_json(&encoded).unwrap(), known);

    assert_eq!(
        refusal_code(
            &encode_known_checkpoints_json(&[known[0].clone(), known[0].clone()]).unwrap_err()
        ),
        KeyingVerificationCode::DuplicateEntry
    );
    assert_eq!(
        refusal_code(
            &parse_known_checkpoints_json(
                r#"{"transparency.tearleads.com/v1/staging":{"seenTreeSize":4,"witnessedTreeSize":5}}"#,
            )
            .unwrap_err()
        ),
        KeyingVerificationCode::InvalidShape
    );
}

#[test]
fn envelope_json_parser_roundtrips_and_rejects_malformed_shapes() {
    let mut fx = global_log(0x11, 0x21);
    let _ = append_root_pops(&mut fx, &[("user-1", 1)]);
    let bundle = fx.bundle((1, 1), (0, 0), 1_700_000_000, &[0]);
    let cur_json = bundle.current_checkpoint.to_canonical_json().unwrap();
    let wit_json = bundle.witnessed_checkpoint.to_canonical_json().unwrap();
    let inc = &bundle.inclusions[0];
    let raw = format!(
        r#"{{"logs":[{{"clientConsistencyProof":[],"clientWitnessConsistencyProof":[],"currentCheckpoint":{cur_json},"inclusions":[{{"auditPath":[],"leafHash":"{}","leafIndex":{}}}],"logId":"{GLOBAL_LOG}","witnessConsistencyProof":[],"witnessedCheckpoint":{wit_json}}}]}}"#,
        inc.leaf_hash, inc.leaf_index
    );
    let parsed = parse_transparency_proof_envelope(&raw).unwrap();
    assert_eq!(parsed, TransparencyProofEnvelope { logs: vec![bundle] });

    for bad in [
        "{}",
        r#"{"logs":[],"extra":1}"#,
        r#"{"logs":[{"logId":"https://bad.origin"}]}"#,
    ] {
        assert!(parse_transparency_proof_envelope(bad).is_err(), "{bad}");
    }
}

#[test]
fn multi_log_envelope_verifies_global_and_org_shard_and_refuses_cross_log_replay() {
    let mut global_fx = global_log(0x11, 0x21);
    let mut shard_fx = shard_log(0x12, 0x22);
    let user_leaf = root_pop_leaf("user-alice", 1);
    let org_leaf = org_policy_leaf("org-alpha", 1, 2);
    let unsharded_org_leaf = org_policy_leaf("org-beta", 1, 3);
    global_fx.append(&user_leaf);
    global_fx.append(&unsharded_org_leaf);
    shard_fx.append(&org_leaf);

    let manifest = global_fx.manifest(STAGING, &[("org-alpha", &shard_fx)]);

    let envelope = TransparencyProofEnvelope {
        logs: vec![
            global_fx.bundle((2, 2), (0, 0), 1_700_000_000, &[0, 1]),
            shard_fx.bundle((1, 1), (0, 0), 1_700_000_000, &[0]),
        ],
    };
    let required = vec![user_leaf.clone(), org_leaf.clone(), unsharded_org_leaf];
    let unpinned_both = unpinned_map(&[GLOBAL_LOG, SHARD_LOG]);
    let verified = verify_transparency_proof_envelope(
        &manifest,
        &unpinned_both,
        &envelope,
        &required,
        &[],
        TransparencyVerificationPolicy::default(),
        1_700_000_060,
    )
    .unwrap();
    assert_eq!(verified.bundles.len(), 2);
    assert_eq!(verified.verified_leaves.len(), 3);
    assert_eq!(verified.verified_leaves[0].log_id, GLOBAL_LOG);
    assert_eq!(verified.verified_leaves[1].log_id, SHARD_LOG);
    assert_eq!(verified.verified_leaves[2].log_id, GLOBAL_LOG);

    // Cross-log replay: put org-alpha leaf into global log and omit shard bundle -> refused!
    global_fx.append(&org_leaf);
    let replay_envelope = TransparencyProofEnvelope {
        logs: vec![global_fx.bundle((3, 3), (0, 0), 1_700_000_000, &[0, 2])],
    };
    assert_eq!(
        refusal_code(
            &verify_transparency_proof_envelope(
                &manifest,
                &unpinned_both,
                &replay_envelope,
                &[user_leaf, org_leaf],
                &[],
                TransparencyVerificationPolicy::default(),
                1_700_000_060,
            )
            .unwrap_err()
        ),
        KeyingVerificationCode::MissingDependency
    );
}

#[test]
fn bundle_refuses_equivocation_rollback_ordering_bad_consistency_and_bad_inclusion() {
    let mut fx = global_log(0x13, 0x23);
    let leaves = append_root_pops(&mut fx, &[("u0", 10), ("u1", 11), ("u2", 12)]);
    let (leaf0, leaf2) = (&leaves[0], &leaves[2]);

    let pin_seen2 = fx.checkpoint(2, None, None);
    let pin_wit1 = fx.checkpoint(1, None, Some(1_000));
    let expected = ExpectedLogPinAnchor {
        seen: Some(TransparencyPinAnchor::from_checkpoint(&pin_seen2)),
        witnessed: Some(TransparencyPinAnchor::from_checkpoint(&pin_wit1)),
        unwitnessed_queue: UnwitnessedCheckpointQueue::from_entries(vec![
            UnwitnessedCheckpointEntry {
                tree_size: 2,
                first_seen_unix_seconds: 1_000,
            },
        ])
        .unwrap(),
    };

    // Valid advance from (seen=2, wit=1) -> (seen=3, wit=2).
    let good = fx.bundle((3, 2), (2, 1), 1_100, &[2]);
    let verified = verify_log_proof_bundle(
        &fx.trusted,
        &expected,
        &good,
        &[leaf2],
        TransparencyVerificationPolicy::default(),
        1_150,
    )
    .unwrap();
    assert!(!verified.verified_leaves[0].included_in_witnessed);

    let mut map_fork = fx.bundle((2, 1), (2, 1), 1_100, &[0]);
    map_fork.current_checkpoint = fx.checkpoint(2, Some(encode_lower_hex(&[0xaa; 32])), None);
    // Cross-pair mapRoot fork: pinned seen=2 (mapRoot=None) vs candidate witnessed=2 (mapRoot=Some)
    // while current=3 has valid RFC 6962 logRoot consistency from both seen=2 and witnessed=2.
    let mut cross_pair_map_fork = good.clone();
    cross_pair_map_fork.witnessed_checkpoint =
        fx.checkpoint(2, Some(encode_lower_hex(&[0xbb; 32])), Some(1_100));
    let mut rollback = good.clone();
    rollback.current_checkpoint = fx.checkpoint(1, None, None);
    let mut bad_consistency = good.clone();
    bad_consistency.client_consistency_proof[0] = encode_lower_hex(&[0xff; 32]);
    let mut bad_inclusion = good;
    bad_inclusion.inclusions[0].audit_path[0] = encode_lower_hex(&[0xee; 32]);

    for (bundle, leaf, want_code) in [
        (map_fork, leaf0, KeyingVerificationCode::Equivocation),
        (
            cross_pair_map_fork,
            leaf2,
            KeyingVerificationCode::Equivocation,
        ),
        (rollback, leaf0, KeyingVerificationCode::Rollback),
        (bad_consistency, leaf2, KeyingVerificationCode::HashMismatch),
        (bad_inclusion, leaf2, KeyingVerificationCode::HashMismatch),
    ] {
        let err = verify_log_proof_bundle(
            &fx.trusted,
            &expected,
            &bundle,
            &[leaf],
            TransparencyVerificationPolicy::default(),
            1_150,
        )
        .unwrap_err();
        assert_eq!(refusal_code(&err), want_code);
    }
}

#[test]
fn verify_canonical_leaves_indexes_prev_hashes_and_rejects_tamper() {
    let mut fx = TestLog::new(GLOBAL_LOG, 0x71, &[("wit-idx", 0x72)]);
    let sh1 = encode_lower_hex(&[0x11; 32]);
    let sh2 = encode_lower_hex(&[0x22; 32]);
    let l1 = TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: "org-idx".to_owned(),
        principal_type: ManagedPrincipalKind::Organization,
        principal_id: "org-idx".to_owned(),
        policy_version: 1,
        prev_hash: None,
        key_epoch: 1,
        state_hash: sh1.clone(),
        key_fingerprint: encode_lower_hex(&[0xaa; 32]),
    });
    let l2 = TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: "org-idx".to_owned(),
        principal_type: ManagedPrincipalKind::Organization,
        principal_id: "org-idx".to_owned(),
        policy_version: 2,
        prev_hash: Some(sh1.clone()),
        key_epoch: 1,
        state_hash: sh2.clone(),
        key_fingerprint: encode_lower_hex(&[0xaa; 32]),
    });
    let _ = fx.append(&l1);
    let _ = fx.append(&l2);
    let mut bundle = fx.bundle((2, 2), (0, 0), 1_000, &[0, 1]);
    bundle.inclusions[0].canonical_leaf_json =
        Some(crate::keying::canonical_text(l1.draft()).unwrap());
    bundle.inclusions[1].canonical_leaf_json =
        Some(crate::keying::canonical_text(l2.draft()).unwrap());

    let env = TransparencyProofEnvelope {
        logs: vec![bundle.clone()],
    };
    let index = env.verify_canonical_leaves().unwrap();
    assert_eq!(index.entries().len(), 2);
    assert_eq!(
        index.prev_hash_for(super::TransparencyLeafKind::PrincipalPolicyHead, &sh1),
        Some(None)
    );
    assert_eq!(
        index.prev_hash_for(super::TransparencyLeafKind::PrincipalPolicyHead, &sh2),
        Some(Some(sh1.as_str()))
    );

    // Tampering canonicalLeafJson MUST refuse with HashMismatch.
    bundle.inclusions[1].canonical_leaf_json = bundle.inclusions[0].canonical_leaf_json.clone();
    let tampered = TransparencyProofEnvelope { logs: vec![bundle] };
    assert_eq!(
        refusal_code(&tampered.verify_canonical_leaves().unwrap_err()),
        KeyingVerificationCode::HashMismatch
    );
}
