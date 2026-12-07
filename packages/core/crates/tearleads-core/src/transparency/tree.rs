//! Tree shape, roots, and proof generation.
//!
//! Counterparts of `Tree.lean` and `Generate.lean` in the Lean model.

use super::frame::{empty_tree_hash, node_hash};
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

/// The root over `leaves`: the empty-tree hash for none, the leaf itself for
/// one, and otherwise the node over the roots of the two subtrees.
#[must_use]
pub fn merkle_root(leaves: &[Digest]) -> Digest {
    match (leaves, split_subtrees(leaves)) {
        ([], _) => empty_tree_hash(),
        (_, Some((left, right))) => node_hash(&merkle_root(left), &merkle_root(right)),
        ([only, ..], None) => *only,
    }
}

/// The audit path for leaf `leaf_index` of the tree over `leaves`, ordered
/// from the leaf's sibling up.
///
/// # Errors
///
/// Refuses with [`RefusalCode::InvalidShape`] if there are no leaves or
/// `leaf_index` is not one of them.
pub fn create_inclusion_proof(leaves: &[Digest], leaf_index: u64) -> Result<Vec<Digest>, Refusal> {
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
            path.push(merkle_root(right));
            subtree = left;
        } else {
            path.push(merkle_root(left));
            index -= left.len();
            subtree = right;
        }
    }
    path.reverse();
    Ok(path)
}

/// The RFC 9162 consistency proof from the first `previous_tree_size` leaves
/// to all of `leaves`. An empty earlier tree, and an earlier tree that is the
/// whole tree, need no nodes.
///
/// # Errors
///
/// Refuses with [`RefusalCode::InvalidShape`] if `previous_tree_size` is more
/// than the number of leaves.
pub fn create_consistency_proof(
    leaves: &[Digest],
    previous_tree_size: u64,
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
            nodes.push(merkle_root(right));
            subtree = left;
        } else {
            nodes.push(merkle_root(left));
            previous -= left.len();
            subtree = right;
            only_went_left = false;
        }
    }
    if !only_went_left {
        nodes.push(merkle_root(subtree));
    }
    nodes.reverse();
    Ok(nodes)
}
