#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use super::Digest;
use super::c2sp::ed25519_public_key_from_seed;
use super::checkpoint::{
    SignedTransparencyCheckpoint, UnsignedTransparencyCheckpoint, WitnessCosignatureAlgorithm,
    sign_transparency_checkpoint,
};
use super::envelope::{
    ExpectedLogPinAnchor, TransparencyPinAnchor, TransparencyProofError,
    TransparencyVerificationPolicy, VerifiedTransparencyProofEnvelope, verify_log_proof_bundle,
    verify_transparency_proof_envelope, verify_transparency_proof_envelope_detailed,
};
use super::envelope_parse::{
    KnownLogCheckpoint, LogProofBundle, TransparencyInclusionProofEntry, TransparencyProofEnvelope,
    encode_known_checkpoints_json, parse_known_checkpoints_json, parse_transparency_proof_envelope,
};
use super::frame::rfc6962_leaf_hash;
use super::freshness::{UnwitnessedCheckpointEntry, UnwitnessedCheckpointQueue};
use super::leaf::{PrincipalPolicyHeadLeaf, RootIdentityPopLeaf, TransparencyLeaf};
use super::manifest::{
    GenesisSnapshotAnchor, TRANSPARENCY_TRUST_MANIFEST_VERSION, TransparencyDeploymentTier,
    TransparencyTrustManifest, TrustedTransparencyLog,
};
use super::tree::{
    rfc6962_create_consistency_proof, rfc6962_create_inclusion_proof, rfc6962_merkle_root,
};
use super::witness::{PinnedWitnessKey, sign_witness_cosignature_ed25519};
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::{KeyingRefusalKind, KeyingVerificationCode};
use crate::pqc::ml_dsa87_keygen;

pub(super) const GLOBAL_LOG: &str = "transparency.tearleads.com/v1/staging";
pub(super) const SHARD_LOG: &str = "transparency.tearleads.com/v1/staging/shards/org-alpha";
const ISSUED_AT: &str = "2026-12-29T12:00:00.000Z";

pub(super) struct TestLogFixture {
    pub(super) log: TrustedTransparencyLog,
    sk: Vec<u8>,
    witness_id: &'static str,
    witness_seed: [u8; 32],
    leaf_hashes: Vec<Digest>,
}

impl TestLogFixture {
    pub(super) fn new(
        log_id: &str,
        key_seed: [u8; 32],
        witness_id: &'static str,
        witness_seed: [u8; 32],
        genesis_anchor: GenesisSnapshotAnchor,
    ) -> Self {
        let (pk, sk) = ml_dsa87_keygen(&key_seed).unwrap();
        let witness = PinnedWitnessKey {
            witness_id: witness_id.to_owned(),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: ed25519_public_key_from_seed(&witness_seed).to_vec(),
        };
        Self {
            log: TrustedTransparencyLog {
                log_id: log_id.to_owned(),
                log_ml_dsa87_public_key: pk,
                c2sp_ed25519_public_key: None,
                genesis_anchor,
                witnesses: vec![witness],
                required_witnesses: 1,
                max_colluding_faults: 0,
            },
            sk,
            witness_id,
            witness_seed,
            leaf_hashes: Vec::new(),
        }
    }

    pub(super) fn greenfield(
        log_id: &str,
        key_seed: u8,
        witness_id: &'static str,
        witness_seed: u8,
    ) -> Self {
        Self::new(
            log_id,
            [key_seed; 32],
            witness_id,
            [witness_seed; 32],
            GenesisSnapshotAnchor::greenfield(),
        )
    }

    pub(super) fn greenfield_global(key_seed: u8, witness_seed: u8) -> Self {
        Self::greenfield(GLOBAL_LOG, key_seed, "w1.tearleads.com/v1", witness_seed)
    }

    pub(super) fn append_leaf(&mut self, leaf: &TransparencyLeaf) -> (u64, String) {
        let frame = leaf.canonical_frame_bytes().unwrap();
        let digest = rfc6962_leaf_hash(&frame);
        let idx = u64::try_from(self.leaf_hashes.len()).unwrap();
        self.leaf_hashes.push(digest);
        (idx, encode_lower_hex(&digest))
    }

    pub(super) fn append_root_pops(&mut self, specs: &[(&str, u8)]) -> Vec<TransparencyLeaf> {
        specs
            .iter()
            .map(|&(user_id, byte)| {
                let leaf = root_pop_leaf(user_id, byte);
                self.append_leaf(&leaf);
                leaf
            })
            .collect()
    }

    pub(super) fn staging_manifest(
        &self,
        shards: &[(&str, &TrustedTransparencyLog)],
    ) -> TransparencyTrustManifest {
        TransparencyTrustManifest {
            version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
            tier: TransparencyDeploymentTier::Staging,
            global_log: self.log.clone(),
            org_shards: shards
                .iter()
                .map(|&(org_id, log)| (org_id.to_owned(), (*log).clone()))
                .collect(),
        }
    }

    pub(super) fn pinned_anchor_at(&self, tree_size: usize, wit_ts: u64) -> ExpectedLogPinAnchor {
        let checkpoint = self.checkpoint_at(tree_size, None, Some(wit_ts));
        ExpectedLogPinAnchor {
            seen: Some(TransparencyPinAnchor::from_checkpoint(&checkpoint)),
            witnessed: Some(TransparencyPinAnchor::from_checkpoint(&checkpoint)),
            unwitnessed_queue: UnwitnessedCheckpointQueue::new(),
        }
    }

    pub(super) fn checkpoint_at(
        &self,
        tree_size: usize,
        map_root: Option<String>,
        witness_ts: Option<u64>,
    ) -> SignedTransparencyCheckpoint {
        let root = rfc6962_merkle_root(&self.leaf_hashes[..tree_size]);
        let unsigned = UnsignedTransparencyCheckpoint {
            log_id: self.log.log_id.clone(),
            tree_size: u64::try_from(tree_size).unwrap(),
            log_root: encode_lower_hex(&root),
            map_root,
            issued_at: ISSUED_AT.to_owned(),
            log_key_fingerprint: self.log.log_key_fingerprint(),
        };
        let note_body = unsigned.to_c2sp_note_body().unwrap();
        let mut signed = sign_transparency_checkpoint(unsigned, &self.sk, &[], true, None).unwrap();
        if let Some(ts) = witness_ts {
            let cosig = sign_witness_cosignature_ed25519(
                self.witness_id,
                &self.witness_seed,
                &note_body,
                ts,
            )
            .unwrap();
            signed.witness_cosignatures.push(cosig);
        }
        signed
    }

    pub(super) fn consistency_hex(&self, prev: usize, curr: usize) -> Vec<String> {
        if prev == 0 || prev == curr {
            return Vec::new();
        }
        rfc6962_create_consistency_proof(&self.leaf_hashes[..curr], u64::try_from(prev).unwrap())
            .unwrap()
            .iter()
            .map(|d| encode_lower_hex(d))
            .collect()
    }

    fn inclusion_entry(
        &self,
        leaf_index: usize,
        tree_size: usize,
    ) -> TransparencyInclusionProofEntry {
        let path = rfc6962_create_inclusion_proof(
            &self.leaf_hashes[..tree_size],
            u64::try_from(leaf_index).unwrap(),
        )
        .unwrap();
        TransparencyInclusionProofEntry {
            leaf_hash: encode_lower_hex(&self.leaf_hashes[leaf_index]),
            leaf_index: u64::try_from(leaf_index).unwrap(),
            audit_path: path.iter().map(|d| encode_lower_hex(d)).collect(),
            canonical_leaf_json: None,
        }
    }

    pub(super) fn build_bundle(
        &self,
        sizes: (usize, usize),
        prev: (usize, usize),
        wit_ts: u64,
        leaf_indices: &[usize],
        inclusion_tree_size: usize,
    ) -> LogProofBundle {
        let (seen_size, wit_size) = sizes;
        let (prev_seen, prev_wit) = prev;
        let current_checkpoint = self.checkpoint_at(seen_size, None, None);
        let witnessed_checkpoint = self.checkpoint_at(wit_size, None, Some(wit_ts));
        let inclusions = leaf_indices
            .iter()
            .map(|&idx| self.inclusion_entry(idx, inclusion_tree_size))
            .collect();
        LogProofBundle {
            log_id: self.log.log_id.clone(),
            current_checkpoint,
            witnessed_checkpoint,
            witness_consistency_proof: self.consistency_hex(wit_size, seen_size),
            client_consistency_proof: self.consistency_hex(prev_seen, seen_size),
            client_witness_consistency_proof: self.consistency_hex(prev_wit, wit_size),
            inclusions,
        }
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
    let mut fx = TestLogFixture::greenfield_global(0x11, 0x21);
    let _ = fx.append_root_pops(&[("user-1", 1)]);
    let bundle = fx.build_bundle((1, 1), (0, 0), 1_700_000_000, &[0], 1);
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
    let mut global_fx = TestLogFixture::greenfield_global(0x11, 0x21);
    let mut shard_fx = TestLogFixture::greenfield(SHARD_LOG, 0x12, "w2.tearleads.com/v1", 0x22);
    let user_leaf = root_pop_leaf("user-alice", 1);
    let org_leaf = org_policy_leaf("org-alpha", 1, 2);
    let unsharded_org_leaf = org_policy_leaf("org-beta", 1, 3);
    global_fx.append_leaf(&user_leaf);
    global_fx.append_leaf(&unsharded_org_leaf);
    shard_fx.append_leaf(&org_leaf);

    let manifest = global_fx.staging_manifest(&[("org-alpha", &shard_fx.log)]);

    let envelope = TransparencyProofEnvelope {
        logs: vec![
            global_fx.build_bundle((2, 2), (0, 0), 1_700_000_000, &[0, 1], 2),
            shard_fx.build_bundle((1, 1), (0, 0), 1_700_000_000, &[0], 1),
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
    global_fx.append_leaf(&org_leaf);
    let replay_envelope = TransparencyProofEnvelope {
        logs: vec![global_fx.build_bundle((3, 3), (0, 0), 1_700_000_000, &[0, 2], 3)],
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
    let mut fx = TestLogFixture::greenfield_global(0x13, 0x23);
    let leaves = fx.append_root_pops(&[("u0", 10), ("u1", 11), ("u2", 12)]);
    let (leaf0, leaf2) = (&leaves[0], &leaves[2]);

    let pin_seen2 = fx.checkpoint_at(2, None, None);
    let pin_wit1 = fx.checkpoint_at(1, None, Some(1_000));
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
    let good = fx.build_bundle((3, 2), (2, 1), 1_100, &[2], 3);
    let verified = verify_log_proof_bundle(
        &fx.log,
        &expected,
        &good,
        &[leaf2],
        TransparencyVerificationPolicy::default(),
        1_150,
    )
    .unwrap();
    assert!(!verified.verified_leaves[0].included_in_witnessed);

    let mut map_fork = fx.build_bundle((2, 1), (2, 1), 1_100, &[0], 2);
    map_fork.current_checkpoint = fx.checkpoint_at(2, Some(encode_lower_hex(&[0xaa; 32])), None);
    // Cross-pair mapRoot fork: pinned seen=2 (mapRoot=None) vs candidate witnessed=2 (mapRoot=Some)
    // while current=3 has valid RFC 6962 logRoot consistency from both seen=2 and witnessed=2.
    let mut cross_pair_map_fork = good.clone();
    cross_pair_map_fork.witnessed_checkpoint =
        fx.checkpoint_at(2, Some(encode_lower_hex(&[0xbb; 32])), Some(1_100));
    let mut rollback = good.clone();
    rollback.current_checkpoint = fx.checkpoint_at(1, None, None);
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
            &fx.log,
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
    let mut fx = TestLogFixture::greenfield(GLOBAL_LOG, 0x71, "wit-idx", 0x72);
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
    let _ = fx.append_leaf(&l1);
    let _ = fx.append_leaf(&l2);
    let mut bundle = fx.build_bundle((2, 2), (0, 0), 1_000, &[0, 1], 2);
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
