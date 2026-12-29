//! Tree shape, roots, and proof generation.
//!
//! Counterparts of `Tree.lean` and `Generate.lean` in the Lean model.

use super::frame::MerkleHashScheme;
use super::{Digest, Refusal, RefusalCode};

/// The largest power of two strictly below `value`: where a tree of `value`
/// leaves splits into its left and right subtrees. A `value` of 2 or less
/// gives 1.
#[must_use]
pub fn largest_power_of_two_less_than(value: u64) -> u64 {
    let mut power: u64 = 1;
    while let Some(doubled) = power.checked_mul(2).filter(|&doubled| doubled < value) {
        power = doubled;
    }
    power
}

/// Splits a tree of two or more leaves into its left and right subtrees.
/// Both are non-empty; fewer than two leaves do not split.
fn split_subtrees(leaves: &[Digest]) -> Option<(&[Digest], &[Digest])> {
    let size = u64::try_from(leaves.len()).ok().filter(|&size| size >= 2)?;
    let point = usize::try_from(largest_power_of_two_less_than(size)).ok()?;
    leaves
        .split_at_checked(point)
        .filter(|(left, right)| !left.is_empty() && !right.is_empty())
}

/// The root over `leaves` under `scheme`: the scheme's empty-tree hash for
/// none, the leaf itself for one, and otherwise the scheme's interior node
/// over the roots of the two subtrees.
#[must_use]
pub fn merkle_root_with_scheme(leaves: &[Digest], scheme: MerkleHashScheme) -> Digest {
    match (leaves, split_subtrees(leaves)) {
        ([], _) => scheme.empty_tree_hash(),
        (_, Some((left, right))) => scheme.node_hash(
            &merkle_root_with_scheme(left, scheme),
            &merkle_root_with_scheme(right, scheme),
        ),
        ([only, ..], None) => *only,
    }
}

/// The root over `leaves` under canonical-JSON framing
/// (`principal_history_index_nodes`).
#[must_use]
pub fn merkle_root(leaves: &[Digest]) -> Digest {
    merkle_root_with_scheme(leaves, MerkleHashScheme::CanonicalJson)
}

/// The RFC 6962 / RFC 9162 binary Merkle tree root over `leaves`.
#[must_use]
pub fn rfc6962_merkle_root(leaves: &[Digest]) -> Digest {
    merkle_root_with_scheme(leaves, MerkleHashScheme::Rfc6962Binary)
}

/// The audit path for leaf `leaf_index` of the tree over `leaves` under
/// `scheme`, ordered from the leaf's sibling up.
///
/// # Errors
///
/// Refuses with [`RefusalCode::InvalidShape`] if there are no leaves or
/// `leaf_index` is not one of them.
pub fn create_inclusion_proof_with_scheme(
    leaves: &[Digest],
    leaf_index: u64,
    scheme: MerkleHashScheme,
) -> Result<Vec<Digest>, Refusal> {
    if leaves.is_empty() {
        return Err(Refusal::new(
            RefusalCode::InvalidShape,
            "transparency inclusion proof requires at least one leaf",
        ));
    }
    let mut index = usize::try_from(leaf_index)
        .ok()
        .filter(|&index| index < leaves.len())
        .ok_or(Refusal::new(
            RefusalCode::InvalidShape,
            "transparency inclusion proof leafIndex is out of bounds",
        ))?;

    // Walk down to the leaf, taking the root of the subtree left behind at
    // each split. The path lists them from the bottom, so reverse at the end.
    let mut subtree = leaves;
    let mut path = Vec::new();
    while let Some((left, right)) = split_subtrees(subtree) {
        if index < left.len() {
            path.push(merkle_root_with_scheme(right, scheme));
            subtree = left;
        } else {
            path.push(merkle_root_with_scheme(left, scheme));
            index -= left.len();
            subtree = right;
        }
    }
    path.reverse();
    Ok(path)
}

/// The audit path for leaf `leaf_index` under canonical-JSON framing.
///
/// # Errors
///
/// Refuses with [`RefusalCode::InvalidShape`] if there are no leaves or
/// `leaf_index` is not one of them.
pub fn create_inclusion_proof(leaves: &[Digest], leaf_index: u64) -> Result<Vec<Digest>, Refusal> {
    create_inclusion_proof_with_scheme(leaves, leaf_index, MerkleHashScheme::CanonicalJson)
}

/// The RFC 6962 / RFC 9162 binary audit path for leaf `leaf_index`.
///
/// # Errors
///
/// Refuses with [`RefusalCode::InvalidShape`] if there are no leaves or
/// `leaf_index` is not one of them.
pub fn rfc6962_create_inclusion_proof(
    leaves: &[Digest],
    leaf_index: u64,
) -> Result<Vec<Digest>, Refusal> {
    create_inclusion_proof_with_scheme(leaves, leaf_index, MerkleHashScheme::Rfc6962Binary)
}

/// The RFC 9162 consistency proof from the first `previous_tree_size` leaves
/// to all of `leaves` under `scheme`.
///
/// # Errors
///
/// Refuses with [`RefusalCode::InvalidShape`] if `previous_tree_size` is more
/// than the number of leaves.
pub fn create_consistency_proof_with_scheme(
    leaves: &[Digest],
    previous_tree_size: u64,
    scheme: MerkleHashScheme,
) -> Result<Vec<Digest>, Refusal> {
    let mut previous = usize::try_from(previous_tree_size)
        .ok()
        .filter(|&previous| previous <= leaves.len())
        .ok_or(Refusal::new(
            RefusalCode::InvalidShape,
            "transparency consistency proof previousTreeSize is out of bounds",
        ))?;
    if previous == 0 {
        return Ok(Vec::new());
    }

    // The RFC's SUBPROOF: walk down to the subtree the earlier tree ends in,
    // taking the root of the subtree left behind at each split. That last
    // subtree's own root is part of the proof unless the walk only ever went
    // left, where it is the earlier tree's root and the verifier has it.
    let mut subtree = leaves;
    let mut only_went_left = true;
    let mut nodes = Vec::new();
    while previous != subtree.len() {
        let Some((left, right)) = split_subtrees(subtree) else {
            break;
        };
        if previous <= left.len() {
            nodes.push(merkle_root_with_scheme(right, scheme));
            subtree = left;
        } else {
            nodes.push(merkle_root_with_scheme(left, scheme));
            previous -= left.len();
            subtree = right;
            only_went_left = false;
        }
    }
    if !only_went_left {
        nodes.push(merkle_root_with_scheme(subtree, scheme));
    }
    nodes.reverse();
    Ok(nodes)
}

/// The RFC 9162 consistency proof under canonical-JSON framing.
///
/// # Errors
///
/// Refuses with [`RefusalCode::InvalidShape`] if `previous_tree_size` is more
/// than the number of leaves.
pub fn create_consistency_proof(
    leaves: &[Digest],
    previous_tree_size: u64,
) -> Result<Vec<Digest>, Refusal> {
    create_consistency_proof_with_scheme(
        leaves,
        previous_tree_size,
        MerkleHashScheme::CanonicalJson,
    )
}

/// The RFC 6962 / RFC 9162 binary consistency proof from `previous_tree_size`
/// to `leaves.len()`.
///
/// # Errors
///
/// Refuses with [`RefusalCode::InvalidShape`] if `previous_tree_size` is more
/// than the number of leaves.
pub fn rfc6962_create_consistency_proof(
    leaves: &[Digest],
    previous_tree_size: u64,
) -> Result<Vec<Digest>, Refusal> {
    create_consistency_proof_with_scheme(
        leaves,
        previous_tree_size,
        MerkleHashScheme::Rfc6962Binary,
    )
}
