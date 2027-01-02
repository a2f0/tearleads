//! Which refusal wins when a proof or request is wrong in more than one way,
//! and the behavior at sizes no test tree reaches.

use super::tests::{checkpoint, leaves, size};
use super::*;

const FOREIGN: Digest = [0xa5; DIGEST_LEN];

fn refused<T: std::fmt::Debug>(result: Result<T, Refusal>) -> (RefusalCode, &'static str) {
    let refusal = result.unwrap_err();
    (refusal.code, refusal.message)
}

struct Inclusion {
    tree: Vec<Digest>,
    leaf_index: u64,
    audit_path: Vec<Digest>,
}

impl Inclusion {
    fn honest(count: usize, leaf_index: u64) -> Self {
        let tree = leaves(count);
        let audit_path = create_inclusion_proof(&tree, leaf_index).unwrap();
        Self {
            tree,
            leaf_index,
            audit_path,
        }
    }

    fn head(&self) -> Checkpoint<'static> {
        checkpoint(size(self.tree.len()), merkle_root(&self.tree))
    }

    fn proof(&self) -> InclusionProof<'_> {
        InclusionProof {
            tree_size: size(self.tree.len()),
            leaf_index: self.leaf_index,
            audit_path: &self.audit_path,
        }
    }

    fn leaf_hash(&self) -> Digest {
        self.tree[usize::try_from(self.leaf_index).unwrap()]
    }
}

#[test]
fn refusal_codes_are_the_keying_verification_codes() {
    assert_eq!(RefusalCode::Equivocation.as_str(), "equivocation");
    assert_eq!(RefusalCode::HashMismatch.as_str(), "hash_mismatch");
    assert_eq!(RefusalCode::InvalidShape.as_str(), "invalid_shape");
    assert_eq!(
        RefusalCode::MissingDependency.as_str(),
        "missing_dependency"
    );
    assert_eq!(RefusalCode::ObjectMismatch.as_str(), "object_mismatch");
    assert_eq!(RefusalCode::Rollback.as_str(), "rollback");
    let refusal = Refusal::new(RefusalCode::Rollback, "older than the checkpoint");
    assert_eq!(refusal.to_string(), "older than the checkpoint");
}

#[test]
fn proof_generation_refuses_indexes_and_sizes_outside_the_tree() {
    let tree = leaves(5);
    assert_eq!(
        refused(create_inclusion_proof(&[], 0)),
        (
            RefusalCode::InvalidShape,
            "transparency inclusion proof requires at least one leaf"
        )
    );
    // With no leaves, that refusal wins over the index.
    assert_eq!(
        refused(create_inclusion_proof(&[], u64::MAX)).1,
        "transparency inclusion proof requires at least one leaf"
    );
    for leaf_index in [5, 6, u64::from(u32::MAX) + 1, u64::MAX] {
        assert_eq!(
            refused(create_inclusion_proof(&tree, leaf_index)),
            (
                RefusalCode::InvalidShape,
                "transparency inclusion proof leafIndex is out of bounds"
            )
        );
    }
    for previous in [6, u64::from(u32::MAX) + 1, u64::MAX] {
        assert_eq!(
            refused(create_consistency_proof(&tree, previous)),
            (
                RefusalCode::InvalidShape,
                "transparency consistency proof previousTreeSize is out of bounds"
            )
        );
    }
    assert_eq!(create_consistency_proof(&[], 0), Ok(Vec::new()));
    assert_eq!(create_consistency_proof(&tree, 0), Ok(Vec::new()));
    assert_eq!(create_consistency_proof(&tree, 5), Ok(Vec::new()));
}

#[test]
fn inclusion_refusals_are_checked_in_the_documented_order() {
    let honest = Inclusion::honest(7, 5);
    let head = honest.head();
    let leaf_hash = honest.leaf_hash();
    assert_eq!(verify_inclusion(&leaf_hash, &head, &honest.proof()), Ok(()));

    let short = &honest.audit_path[1..];
    let long = [honest.audit_path.as_slice(), &[FOREIGN]].concat();

    // A tree size mismatch wins over an index outside the tree, a short path,
    // and a wrong root.
    let other_head = checkpoint(8, FOREIGN);
    let wrong_everything = InclusionProof {
        tree_size: 7,
        leaf_index: 7,
        audit_path: short,
    };
    assert_eq!(
        refused(verify_inclusion(&leaf_hash, &other_head, &wrong_everything)),
        (
            RefusalCode::ObjectMismatch,
            "transparency inclusion proof tree size does not match tree head"
        )
    );

    // An index outside the tree wins over the path and the root.
    for leaf_index in [7, 8, u64::MAX] {
        let proof = InclusionProof {
            leaf_index,
            audit_path: short,
            ..honest.proof()
        };
        assert_eq!(
            refused(verify_inclusion(
                &leaf_hash,
                &checkpoint(7, FOREIGN),
                &proof
            )),
            (
                RefusalCode::InvalidShape,
                "transparency inclusion proof leafIndex is out of bounds"
            )
        );
    }

    // A short path wins over a wrong root, and so does a long one.
    let proof = InclusionProof {
        audit_path: short,
        ..honest.proof()
    };
    assert_eq!(
        refused(verify_inclusion(
            &leaf_hash,
            &checkpoint(7, FOREIGN),
            &proof
        )),
        (
            RefusalCode::MissingDependency,
            "transparency inclusion proof is missing an audit path node"
        )
    );
    let proof = InclusionProof {
        audit_path: &long,
        ..honest.proof()
    };
    assert_eq!(
        refused(verify_inclusion(
            &leaf_hash,
            &checkpoint(7, FOREIGN),
            &proof
        )),
        (
            RefusalCode::InvalidShape,
            "transparency inclusion proof has extra audit path nodes"
        )
    );

    // Only a path of the right length gets as far as the root.
    assert_eq!(
        refused(verify_inclusion(&FOREIGN, &head, &honest.proof())),
        (
            RefusalCode::HashMismatch,
            "transparency inclusion proof root does not match tree head"
        )
    );
    assert_eq!(
        refused(verify_inclusion(
            &leaf_hash,
            &checkpoint(7, FOREIGN),
            &honest.proof()
        ))
        .0,
        RefusalCode::HashMismatch
    );
}

#[test]
fn an_empty_tree_includes_nothing() {
    let proof = InclusionProof {
        tree_size: 0,
        leaf_index: 0,
        audit_path: &[],
    };
    assert_eq!(
        refused(verify_inclusion(
            &empty_tree_hash(),
            &checkpoint(0, empty_tree_hash()),
            &proof
        )),
        (
            RefusalCode::InvalidShape,
            "transparency inclusion proof leafIndex is out of bounds"
        )
    );
}

#[test]
fn inclusion_size_mismatch_refuses_zero_proof_size_as_object_mismatch() {
    let honest = Inclusion::honest(7, 5);
    let head = honest.head();
    let leaf_hash = honest.leaf_hash();
    let zero_size_proof = InclusionProof {
        tree_size: 0,
        leaf_index: 0,
        audit_path: &[],
    };
    // Rust and Lean (`inclusionCheckpoint_size_mismatch_refused`) compare
    // proof.tree_size against checkpoint.tree_size before checking leaf_index
    // bounds; contrast with TypeScript wire normalization (`transparencyProofs.ts`),
    // which rejects `proof.treeSize = 0` as `invalid_shape` via `readPositiveInteger`.
    assert_eq!(
        refused(verify_inclusion(&leaf_hash, &head, &zero_size_proof)),
        (
            RefusalCode::ObjectMismatch,
            "transparency inclusion proof tree size does not match tree head"
        )
    );
}

#[test]
fn consistency_shape_refusals_are_checked_in_the_documented_order() {
    let tree = leaves(7);
    let nodes = create_consistency_proof(&tree, 3).unwrap();
    let previous = checkpoint(3, merkle_root(&tree[..3]));
    let current = checkpoint(7, merkle_root(&tree));
    let proof = ConsistencyProof {
        previous_tree_size: 3,
        tree_size: 7,
        node_hashes: &nodes,
    };
    assert_eq!(verify_consistency(&previous, &current, &proof), Ok(()));

    // Another log wins over every size check, rollback included.
    let other_log = Checkpoint {
        log_id: "another-log",
        tree_size: 9,
        root_hash: FOREIGN,
    };
    assert_eq!(
        refused(verify_consistency(&other_log, &current, &proof)),
        (
            RefusalCode::ObjectMismatch,
            "transparency consistency proof log id does not match"
        )
    );

    // The proof's previous size is checked before its current size.
    let both_sizes_wrong = ConsistencyProof {
        previous_tree_size: 4,
        tree_size: 8,
        node_hashes: &nodes,
    };
    assert_eq!(
        refused(verify_consistency(&previous, &current, &both_sizes_wrong)).1,
        "transparency consistency proof previous tree size does not match"
    );
    let current_size_wrong = ConsistencyProof {
        tree_size: 8,
        ..proof
    };
    assert_eq!(
        refused(verify_consistency(&previous, &current, &current_size_wrong)),
        (
            RefusalCode::ObjectMismatch,
            "transparency consistency proof tree size does not match"
        )
    );

    // Rollback wins over an invalid empty root and over leftover nodes.
    let rollback = ConsistencyProof {
        previous_tree_size: 3,
        tree_size: 0,
        node_hashes: &nodes,
    };
    assert_eq!(
        refused(verify_consistency(
            &previous,
            &checkpoint(0, FOREIGN),
            &rollback
        )),
        (
            RefusalCode::Rollback,
            "transparency tree head is older than the local checkpoint"
        )
    );
}

#[test]
fn trivial_consistency_refusals_are_checked_in_the_documented_order() {
    let tree = leaves(5);
    let root = merkle_root(&tree);
    let empty = checkpoint(0, empty_tree_hash());
    let extra = [FOREIGN];
    let proof = |previous_tree_size, tree_size, node_hashes| ConsistencyProof {
        previous_tree_size,
        tree_size,
        node_hashes,
    };
    let invalid_empty_root = (
        RefusalCode::HashMismatch,
        "empty transparency tree checkpoint root is invalid",
    );

    // The empty tree is a prefix of every tree, itself included.
    assert_eq!(
        verify_consistency(&empty, &empty, &proof(0, 0, &[])),
        Ok(())
    );
    assert_eq!(
        verify_consistency(&empty, &checkpoint(5, root), &proof(0, 5, &[])),
        Ok(())
    );
    assert_eq!(
        verify_consistency(&empty, &checkpoint(5, FOREIGN), &proof(0, 5, &[])),
        Ok(())
    );

    // An empty checkpoint with any other root is refused, on either side, and
    // before the leftover nodes and the equal roots are looked at.
    assert_eq!(
        refused(verify_consistency(
            &checkpoint(0, FOREIGN),
            &checkpoint(5, root),
            &proof(0, 5, &extra)
        )),
        invalid_empty_root
    );
    assert_eq!(
        refused(verify_consistency(
            &empty,
            &checkpoint(0, FOREIGN),
            &proof(0, 0, &extra)
        )),
        invalid_empty_root
    );
    assert_eq!(
        refused(verify_consistency(
            &checkpoint(0, FOREIGN),
            &checkpoint(0, FOREIGN),
            &proof(0, 0, &[])
        )),
        invalid_empty_root
    );

    assert_eq!(
        refused(verify_consistency(
            &empty,
            &checkpoint(5, root),
            &proof(0, 5, &extra)
        )),
        (
            RefusalCode::InvalidShape,
            "transparency consistency proof for empty tree must be empty"
        )
    );

    // Same size: leftover nodes win over a changed root.
    assert_eq!(
        refused(verify_consistency(
            &checkpoint(5, FOREIGN),
            &checkpoint(5, root),
            &proof(5, 5, &extra)
        )),
        (
            RefusalCode::InvalidShape,
            "same-size transparency consistency proof must be empty"
        )
    );
    assert_eq!(
        refused(verify_consistency(
            &checkpoint(5, FOREIGN),
            &checkpoint(5, root),
            &proof(5, 5, &[])
        )),
        (
            RefusalCode::Equivocation,
            "same-size transparency tree head root changed"
        )
    );
    assert_eq!(
        verify_consistency(
            &checkpoint(5, root),
            &checkpoint(5, root),
            &proof(5, 5, &[])
        ),
        Ok(())
    );
}

#[test]
fn consistency_walk_refusals_are_checked_in_the_documented_order() {
    let tree = leaves(7);
    let nodes = create_consistency_proof(&tree, 3).unwrap();
    let previous = checkpoint(3, merkle_root(&tree[..3]));
    let current = checkpoint(7, merkle_root(&tree));
    let verify = |previous: &Checkpoint<'_>, current: &Checkpoint<'_>, node_hashes: &[Digest]| {
        verify_consistency(
            previous,
            current,
            &ConsistencyProof {
                previous_tree_size: 3,
                tree_size: 7,
                node_hashes,
            },
        )
    };
    let wrong_previous = checkpoint(3, FOREIGN);
    let wrong_current = checkpoint(7, FOREIGN);
    let missing = (
        RefusalCode::MissingDependency,
        "transparency consistency proof is missing a node",
    );

    // Too few and too many nodes both win over wrong roots.
    assert_eq!(
        refused(verify(&wrong_previous, &wrong_current, &[])),
        missing
    );
    assert_eq!(
        refused(verify(&wrong_previous, &wrong_current, &nodes[1..])),
        missing
    );
    let long = [nodes.as_slice(), &[FOREIGN]].concat();
    assert_eq!(
        refused(verify(&wrong_previous, &wrong_current, &long)),
        (
            RefusalCode::InvalidShape,
            "transparency consistency proof has extra nodes"
        )
    );

    // The previous root is compared before the current one.
    assert_eq!(
        refused(verify(&wrong_previous, &wrong_current, &nodes)),
        (
            RefusalCode::HashMismatch,
            "transparency consistency proof previous root mismatch"
        )
    );
    assert_eq!(
        refused(verify(&previous, &wrong_current, &nodes)),
        (
            RefusalCode::HashMismatch,
            "transparency consistency proof current root mismatch"
        )
    );

    // An earlier tree that is a complete subtree seeds the walk with its own
    // root, so an empty proof is short there too.
    let power_of_two = ConsistencyProof {
        previous_tree_size: 4,
        tree_size: 7,
        node_hashes: &[],
    };
    assert_eq!(
        refused(verify_consistency(
            &checkpoint(4, merkle_root(&tree[..4])),
            &current,
            &power_of_two
        )),
        missing
    );
}

#[test]
fn a_keying_refusal_keeps_the_name_and_the_message() {
    for &code in RefusalCode::ALL {
        let refusal = KeyingRefusal::from(Refusal::new(code, "what was wrong"));
        let same_name = KeyingVerificationCode::parse(code.as_str()).unwrap();
        let expected = KeyingRefusal::verification(same_name, "what was wrong");
        assert_eq!(refusal, expected);
    }
}
