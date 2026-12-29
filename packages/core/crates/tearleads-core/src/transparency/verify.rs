//! Inclusion and consistency verification against tree checkpoints.
//!
//! Counterpart of `Verify.lean` in the Lean model, check for check and with
//! the same refusal codes. When a proof is wrong in more than one way, the
//! order of the checks here decides which refusal it gets.

use super::frame::MerkleHashScheme;
use super::tree::largest_power_of_two_less_than;
use super::{Checkpoint, ConsistencyProof, Digest, InclusionProof, Refusal, RefusalCode};

const fn refuse<T>(code: RefusalCode, message: &'static str) -> Result<T, Refusal> {
    Err(Refusal::new(code, message))
}

/// Recomputes the root of a `tree_size` tree from the leaf at `leaf_index`,
/// taking one sibling off the end of `path` at each split on the way down.
/// The caller has checked `leaf_index < tree_size`.
fn inclusion_root(
    leaf_hash: &Digest,
    leaf_index: u64,
    tree_size: u64,
    path: &mut &[Digest],
    scheme: MerkleHashScheme,
) -> Result<Digest, Refusal> {
    if tree_size <= 1 {
        return Ok(*leaf_hash);
    }
    let Some((sibling, rest)) = path.split_last() else {
        return refuse(
            RefusalCode::MissingDependency,
            "transparency inclusion proof is missing an audit path node",
        );
    };
    *path = rest;

    let split = largest_power_of_two_less_than(tree_size);
    if leaf_index < split {
        let left = inclusion_root(leaf_hash, leaf_index, split, path, scheme)?;
        Ok(scheme.node_hash(&left, sibling))
    } else {
        let right = inclusion_root(
            leaf_hash,
            leaf_index.saturating_sub(split),
            tree_size.saturating_sub(split),
            path,
            scheme,
        )?;
        Ok(scheme.node_hash(sibling, &right))
    }
}

/// Checks that `leaf_hash` is leaf `proof.leaf_index` of the tree
/// `checkpoint` commits to under `scheme`.
///
/// # Errors
///
/// Refuses, in this order, with [`RefusalCode::ObjectMismatch`] if the proof
/// was made for another tree size, [`RefusalCode::InvalidShape`] if the leaf
/// index is outside the tree, [`RefusalCode::MissingDependency`] if the path
/// is too short, [`RefusalCode::InvalidShape`] if it is too long, and
/// [`RefusalCode::HashMismatch`] if it does not lead to the checkpoint's root.
pub fn verify_inclusion_with_scheme(
    leaf_hash: &Digest,
    checkpoint: &Checkpoint<'_>,
    proof: &InclusionProof<'_>,
    scheme: MerkleHashScheme,
) -> Result<(), Refusal> {
    if proof.tree_size != checkpoint.tree_size {
        return refuse(
            RefusalCode::ObjectMismatch,
            "transparency inclusion proof tree size does not match tree head",
        );
    }
    if proof.leaf_index >= proof.tree_size {
        return refuse(
            RefusalCode::InvalidShape,
            "transparency inclusion proof leafIndex is out of bounds",
        );
    }

    let mut path = proof.audit_path;
    let root = inclusion_root(
        leaf_hash,
        proof.leaf_index,
        proof.tree_size,
        &mut path,
        scheme,
    )?;
    if !path.is_empty() {
        return refuse(
            RefusalCode::InvalidShape,
            "transparency inclusion proof has extra audit path nodes",
        );
    }
    if root != checkpoint.root_hash {
        return refuse(
            RefusalCode::HashMismatch,
            "transparency inclusion proof root does not match tree head",
        );
    }
    Ok(())
}

/// Checks inclusion under canonical-JSON tree framing
/// (`principal_history_index_nodes`).
///
/// # Errors
///
/// See [`verify_inclusion_with_scheme`].
pub fn verify_inclusion(
    leaf_hash: &Digest,
    checkpoint: &Checkpoint<'_>,
    proof: &InclusionProof<'_>,
) -> Result<(), Refusal> {
    verify_inclusion_with_scheme(
        leaf_hash,
        checkpoint,
        proof,
        MerkleHashScheme::CanonicalJson,
    )
}

/// Checks inclusion under RFC 6962 / RFC 9162 binary tree framing.
///
/// # Errors
///
/// See [`verify_inclusion_with_scheme`].
pub fn rfc6962_verify_inclusion(
    leaf_hash: &Digest,
    checkpoint: &Checkpoint<'_>,
    proof: &InclusionProof<'_>,
) -> Result<(), Refusal> {
    verify_inclusion_with_scheme(
        leaf_hash,
        checkpoint,
        proof,
        MerkleHashScheme::Rfc6962Binary,
    )
}

fn check_consistency_shape(
    previous: &Checkpoint<'_>,
    current: &Checkpoint<'_>,
    proof: &ConsistencyProof<'_>,
) -> Result<(), Refusal> {
    if previous.log_id != current.log_id {
        return refuse(
            RefusalCode::ObjectMismatch,
            "transparency consistency proof log id does not match",
        );
    }
    if proof.previous_tree_size != previous.tree_size {
        return refuse(
            RefusalCode::ObjectMismatch,
            "transparency consistency proof previous tree size does not match",
        );
    }
    if proof.tree_size != current.tree_size {
        return refuse(
            RefusalCode::ObjectMismatch,
            "transparency consistency proof tree size does not match",
        );
    }
    if previous.tree_size > current.tree_size {
        return refuse(
            RefusalCode::Rollback,
            "transparency tree head is older than the local checkpoint",
        );
    }
    Ok(())
}

/// Settles the cases that need no walk: an empty earlier tree, and two
/// checkpoints of one size. Returns whether it settled the proof.
///
/// An empty tree has exactly one valid root, so both checkpoints are held to
/// it before the size cases, which also keeps 0 to 0 from accepting any root.
fn check_trivial_consistency(
    previous: &Checkpoint<'_>,
    current: &Checkpoint<'_>,
    proof: &ConsistencyProof<'_>,
    scheme: MerkleHashScheme,
) -> Result<bool, Refusal> {
    // Only compute the empty-tree digest when an input checkpoint is empty so
    // non-empty checks (and bounded Kani guard proofs) never execute SHA-256.
    if previous.tree_size == 0 || current.tree_size == 0 {
        let empty_hash = scheme.empty_tree_hash();
        for point in [previous, current] {
            if point.tree_size == 0 && point.root_hash != empty_hash {
                return refuse(
                    RefusalCode::HashMismatch,
                    "empty transparency tree checkpoint root is invalid",
                );
            }
        }
    }

    if previous.tree_size == 0 {
        if !proof.node_hashes.is_empty() {
            return refuse(
                RefusalCode::InvalidShape,
                "transparency consistency proof for empty tree must be empty",
            );
        }
        return Ok(true);
    }

    if previous.tree_size == current.tree_size {
        if !proof.node_hashes.is_empty() {
            return refuse(
                RefusalCode::InvalidShape,
                "same-size transparency consistency proof must be empty",
            );
        }
        if previous.root_hash != current.root_hash {
            return refuse(
                RefusalCode::Equivocation,
                "same-size transparency tree head root changed",
            );
        }
        return Ok(true);
    }

    Ok(false)
}

/// The RFC 9162 section 2.1.4.2 walk for an earlier tree that is neither
/// empty nor the whole tree. `first` and `second` are the RFC's `fn` and
/// `sn`. Both roots are folded from one node stream, the earlier root only at
/// the levels where the earlier tree's rightmost path is complete.
///
/// The branch for `first == second` is the one a two-phase fold misses: without
/// it a block of valid proofs starting at 5 to 6 runs out of nodes (#2186).
fn consistency_roots(
    previous: &Checkpoint<'_>,
    current: &Checkpoint<'_>,
    proof: &ConsistencyProof<'_>,
    scheme: MerkleHashScheme,
) -> Result<(Digest, Digest), Refusal> {
    let mut first = previous.tree_size.saturating_sub(1);
    let mut second = current.tree_size.saturating_sub(1);
    while first % 2 == 1 {
        first /= 2;
        second /= 2;
    }

    // An earlier tree whose size is a power of two is a complete subtree of
    // the later one, so its own root is the first node of the walk.
    let (seed, nodes) = if first == 0 {
        (&previous.root_hash, proof.node_hashes)
    } else if let Some(split) = proof.node_hashes.split_first() {
        split
    } else {
        return refuse(
            RefusalCode::MissingDependency,
            "transparency consistency proof is missing a node",
        );
    };

    let mut previous_root = *seed;
    let mut current_root = *seed;
    for node in nodes {
        if second == 0 {
            return refuse(
                RefusalCode::InvalidShape,
                "transparency consistency proof has extra nodes",
            );
        }

        if first % 2 == 1 || first == second {
            previous_root = scheme.node_hash(node, &previous_root);
            current_root = scheme.node_hash(node, &current_root);
            while first.is_multiple_of(2) && first != 0 {
                first /= 2;
                second /= 2;
            }
        } else {
            current_root = scheme.node_hash(&current_root, node);
        }

        first /= 2;
        second /= 2;
    }

    if second != 0 {
        return refuse(
            RefusalCode::MissingDependency,
            "transparency consistency proof is missing a node",
        );
    }
    Ok((previous_root, current_root))
}

/// Checks that the tree at `previous` is a prefix of the tree at `current`
/// under `scheme`.
///
/// # Errors
///
/// Refuses, in this order, with [`RefusalCode::ObjectMismatch`] if the
/// checkpoints are of different logs or the proof was made for other sizes,
/// [`RefusalCode::Rollback`] if the earlier tree is the larger,
/// [`RefusalCode::HashMismatch`] if an empty checkpoint's root is not the
/// empty-tree hash, [`RefusalCode::InvalidShape`] if a proof that must be
/// empty is not, [`RefusalCode::Equivocation`] if two checkpoints of one size
/// differ, [`RefusalCode::MissingDependency`] or [`RefusalCode::InvalidShape`]
/// if the walk has too few or too many nodes, and
/// [`RefusalCode::HashMismatch`] if it does not reach both roots.
pub fn verify_consistency_with_scheme(
    previous: &Checkpoint<'_>,
    current: &Checkpoint<'_>,
    proof: &ConsistencyProof<'_>,
    scheme: MerkleHashScheme,
) -> Result<(), Refusal> {
    check_consistency_shape(previous, current, proof)?;
    if check_trivial_consistency(previous, current, proof, scheme)? {
        return Ok(());
    }

    let (previous_root, current_root) = consistency_roots(previous, current, proof, scheme)?;
    if previous_root != previous.root_hash {
        return refuse(
            RefusalCode::HashMismatch,
            "transparency consistency proof previous root mismatch",
        );
    }
    if current_root != current.root_hash {
        return refuse(
            RefusalCode::HashMismatch,
            "transparency consistency proof current root mismatch",
        );
    }
    Ok(())
}

/// Checks consistency under canonical-JSON tree framing
/// (`principal_history_index_nodes`).
///
/// # Errors
///
/// See [`verify_consistency_with_scheme`].
pub fn verify_consistency(
    previous: &Checkpoint<'_>,
    current: &Checkpoint<'_>,
    proof: &ConsistencyProof<'_>,
) -> Result<(), Refusal> {
    verify_consistency_with_scheme(previous, current, proof, MerkleHashScheme::CanonicalJson)
}

/// Checks consistency under RFC 6962 / RFC 9162 binary tree framing.
///
/// # Errors
///
/// See [`verify_consistency_with_scheme`].
pub fn rfc6962_verify_consistency(
    previous: &Checkpoint<'_>,
    current: &Checkpoint<'_>,
    proof: &ConsistencyProof<'_>,
) -> Result<(), Refusal> {
    verify_consistency_with_scheme(previous, current, proof, MerkleHashScheme::Rfc6962Binary)
}
