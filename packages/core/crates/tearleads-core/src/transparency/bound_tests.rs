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
