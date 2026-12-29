//! Proof lengths at sizes no test tree reaches: the bounds the service puts
//! on a proof it lets across, and the top of the `u64` range.

use super::tests::checkpoint;
use super::*;

const FOREIGN: Digest = [0xa5; DIGEST_LEN];

fn refused(result: Result<(), Refusal>) -> RefusalCode {
    result.unwrap_err().code
}

#[test]
fn the_longest_inclusion_path_is_64_nodes_at_any_u64_size() {
    let leaf_hash = FOREIGN;
    let head = checkpoint(u64::MAX, FOREIGN);
    let path = vec![FOREIGN; MAX_INCLUSION_PATH_LEN + 1];
    let verify = |leaf_index: u64, nodes: usize| {
        let proof = InclusionProof {
            tree_size: u64::MAX,
            leaf_index,
            audit_path: &path[..nodes],
        };
        refused(verify_inclusion(&leaf_hash, &head, &proof))
    };

    // Leaf 0 of the largest tree sits under 64 splits.
    assert_eq!(verify(0, 63), RefusalCode::MissingDependency);
    assert_eq!(verify(0, 64), RefusalCode::HashMismatch);
    assert_eq!(verify(0, 65), RefusalCode::InvalidShape);
    // Whatever the leaf, one node past the longest path is an extra node.
    for leaf_index in [0, 1, 1 << 32, (1 << 63) - 1, 1 << 63, u64::MAX - 1] {
        assert_eq!(verify(leaf_index, 65), RefusalCode::InvalidShape);
        assert_eq!(verify(leaf_index, 0), RefusalCode::MissingDependency);
    }
    assert_eq!(verify(u64::MAX, 64), RefusalCode::InvalidShape);
}

#[test]
fn the_longest_consistency_proof_is_65_nodes_at_any_u64_size() {
    let nodes = vec![FOREIGN; MAX_CONSISTENCY_PROOF_LEN + 1];
    let verify = |previous_tree_size: u64, tree_size: u64, count: usize| {
        let proof = ConsistencyProof {
            previous_tree_size,
            tree_size,
            node_hashes: &nodes[..count],
        };
        refused(verify_consistency(
            &checkpoint(previous_tree_size, FOREIGN),
            &checkpoint(tree_size, FOREIGN),
            &proof,
        ))
    };

    // 3 to the largest tree reads a node to start from and one per level.
    assert_eq!(verify(3, u64::MAX, 64), RefusalCode::MissingDependency);
    assert_eq!(verify(3, u64::MAX, 65), RefusalCode::HashMismatch);
    assert_eq!(verify(3, u64::MAX, 66), RefusalCode::InvalidShape);
    // Whatever the sizes, one node past the longest proof is an extra node.
    for (previous, current) in [
        (1, 2),
        (1, u64::MAX),
        (2, u64::MAX),
        (1 << 63, u64::MAX),
        ((1 << 63) + 1, u64::MAX),
        (u64::MAX - 1, u64::MAX),
    ] {
        assert_eq!(verify(previous, current, 66), RefusalCode::InvalidShape);
        assert_eq!(verify(previous, current, 0), RefusalCode::MissingDependency);
    }
}

#[test]
fn duplicate_witness_keeps_fresher_timestamp_and_matching_verifying_signature() {
    let note_body = C2spCheckpointNote {
        origin: "transparency.tearleads.com/v1/prod".to_owned(),
        tree_size: 4,
        log_root: [0x22u8; DIGEST_LEN],
        map_root: None,
    }
    .to_note_body()
    .unwrap();
    let seed = [0x33u8; 32];
    let pinned = PinnedWitnessKey {
        witness_id: "w1.tearleads.com/v1".to_owned(),
        algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
        public_key: ed25519_public_key_from_seed(&seed).to_vec(),
    };
    let older =
        sign_witness_cosignature_ed25519(&pinned.witness_id, &seed, &note_body, 1_700_000_000)
            .unwrap();
    let fresher =
        sign_witness_cosignature_ed25519(&pinned.witness_id, &seed, &note_body, 1_700_000_500)
            .unwrap();
    assert_ne!(older.signature, fresher.signature);

    let quorum = verify_witness_quorum(
        &note_body,
        &[older, fresher.clone()],
        std::slice::from_ref(&pinned),
        1,
        1_700_000_600,
    )
    .unwrap();
    assert_eq!(quorum.verified_witnesses.len(), 1);
    assert_eq!(quorum.quorum_timestamp_unix_seconds, 1_700_000_500);
    let kept = &quorum.verified_witnesses[0];
    assert_eq!(kept.timestamp_unix_seconds, 1_700_000_500);
    assert_eq!(kept.signature, fresher.signature);
    assert!(pinned.verify_cosignature(&note_body, &kept.to_witness_cosignature()));
}
