//! The keying transparency log's Merkle tree: roots, inclusion proofs, and
//! consistency proofs.
//!
//! The tree is the RFC 9162 shape (each node splits at the largest power of
//! two below its size) over Tearleads domain-separated hashes, so the proofs
//! are structurally the RFC's but not byte-compatible with them.
//!
//! The Lean 4 model in `formal/lean/Tearleads/Transparency` states and proves
//! completeness and soundness for this tree. Each function here follows its
//! counterpart in that model check for check, and the `lean_vectors` tests
//! replay the model's vector file through this module.
//!
//! Sizes and indexes are `u64`. Every function is total over them: none
//! panics, and none allocates in proportion to a size it was only told.

mod frame;
mod tree;
mod verify;

#[cfg(test)]
mod bound_tests;
#[cfg(test)]
mod lean_vectors;
#[cfg(test)]
mod refusal_tests;
#[cfg(test)]
mod tests;

use thiserror::Error;

pub use frame::{digest_from_hex, digest_from_hex_bytes, empty_tree_hash, node_hash};
pub use tree::{
    create_consistency_proof, create_inclusion_proof, largest_power_of_two_less_than, merkle_root,
};
pub use verify::{verify_consistency, verify_inclusion};

/// Length in bytes of a [`Digest`].
pub const DIGEST_LEN: usize = 32;

/// A SHA-256 digest: a leaf hash, a node hash, or a tree root.
pub type Digest = [u8; DIGEST_LEN];

/// The longest inclusion audit path any tree has: one node for each level of
/// a tree of up to `u64::MAX` leaves.
pub const MAX_INCLUSION_PATH_LEN: usize = 64;

/// The longest consistency proof any pair of trees has: the node the walk
/// starts from, then one node for each level of the larger tree.
pub const MAX_CONSISTENCY_PROOF_LEN: usize = 65;

/// Why a proof or a request was refused. Each is the keying verification code
/// of the same name, and [`RefusalCode::as_str`] is that code's text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefusalCode {
    /// Two checkpoints of one size disagree on the root.
    Equivocation,
    /// A recomputed root, or an empty tree's root, is not the committed one.
    HashMismatch,
    /// An index outside the tree, or a proof with nodes left over.
    InvalidShape,
    /// A proof that ran out of nodes.
    MissingDependency,
    /// A proof made for a different tree size or a different log.
    ObjectMismatch,
    /// A checkpoint smaller than the one it should extend.
    Rollback,
}

impl RefusalCode {
    /// The keying verification code this refusal is reported as.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Equivocation => "equivocation",
            Self::HashMismatch => "hash_mismatch",
            Self::InvalidShape => "invalid_shape",
            Self::MissingDependency => "missing_dependency",
            Self::ObjectMismatch => "object_mismatch",
            Self::Rollback => "rollback",
        }
    }
}

/// A refused proof or request: the code callers branch on and the message
/// they report.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
#[error("{message}")]
pub struct Refusal {
    /// The reason, as a keying verification code.
    pub code: RefusalCode,
    /// What was wrong, for a person.
    pub message: &'static str,
}

impl Refusal {
    pub(crate) const fn new(code: RefusalCode, message: &'static str) -> Self {
        Self { code, message }
    }
}

/// A point in a log's history: the root over its first `tree_size` leaves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Checkpoint<'a> {
    /// The log this checkpoint belongs to.
    pub log_id: &'a str,
    /// How many leaves the root covers.
    pub tree_size: u64,
    /// The root over those leaves.
    pub root_hash: Digest,
}

/// The audit path from one leaf to the root of a tree, ordered from the
/// leaf's sibling up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InclusionProof<'a> {
    /// The size of the tree the path was made for.
    pub tree_size: u64,
    /// The position of the leaf in that tree.
    pub leaf_index: u64,
    /// The sibling hashes on the way up.
    pub audit_path: &'a [Digest],
}

/// The RFC 9162 proof that the first `previous_tree_size` leaves of a tree
/// are an earlier tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConsistencyProof<'a> {
    /// The size of the earlier tree.
    pub previous_tree_size: u64,
    /// The size of the later tree.
    pub tree_size: u64,
    /// The proof nodes, in the order the RFC's walk reads them.
    pub node_hashes: &'a [Digest],
}
