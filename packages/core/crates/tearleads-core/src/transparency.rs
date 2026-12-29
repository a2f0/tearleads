//! The keying transparency log's Merkle tree, canonical `v1` leaves, lineage
//! validation, and root-identity proof-of-possession statements.
//!
//! Two hash schemes share the same RFC 9162 tree shape and verifier:
//!
//! - [`MerkleHashScheme::CanonicalJson`]: Tearleads domain-separated JSON node
//!   hashes (`tearleads.keying.transparency-empty-tree` /
//!   `tearleads.keying.transparency-node`), retained for
//!   `principal_history_index_nodes`.
//! - [`MerkleHashScheme::Rfc6962Binary`]: RFC 6962 / RFC 9162 binary hashing
//!   (`SHA-256("")`, `SHA-256(0x00 || leaf)`, `SHA-256(0x01 || left || right)`)
//!   for the C2SP-compatible transparency log.
//!
//! The Lean 4 model in `formal/lean/Tearleads/Transparency` proves completeness
//! and soundness over any collision-free `(empty, leaf, node)` hash triple, and
//! `lean_vectors` replays all 3,735 model vectors through both schemes.
//!
//! Sizes and indexes are `u64`. Every function is total over them: none
//! panics, and none allocates in proportion to a size it was only told.

mod frame;
mod json_read;
mod leaf;
mod leaf_parse;
mod leaf_validate;
mod lineage;
mod lineage_transition;
mod root_identity_pop;
mod tree;
mod verify;

#[cfg(test)]
mod bound_tests;
#[cfg(test)]
mod kat_tests;
#[cfg(test)]
mod lean_vectors;
#[cfg(test)]
mod lineage_slot_tests;
#[cfg(test)]
mod lineage_tests;
#[cfg(test)]
mod refusal_tests;
#[cfg(test)]
mod root_identity_pop_tests;
#[cfg(test)]
mod tests;

use thiserror::Error;

pub use frame::{
    MerkleHashScheme, digest_from_hex, digest_from_hex_bytes, empty_tree_hash, node_hash,
    rfc6962_empty_tree_hash, rfc6962_leaf_hash, rfc6962_node_hash,
};
pub use leaf::{
    AccessManifestHeadLeaf, AttachmentBindingEventLeaf, DocumentContentHeadLeaf,
    DocumentContentKeyBundleLeaf, MAX_TRANSPARENCY_SAFE_INT, PrincipalPolicyHeadLeaf,
    PurgeProofLeaf, RootIdentityPopLeaf, TRANSPARENCY_LEAF_VERSION,
    TransparencyAttachmentEventType, TransparencyLeaf, TransparencyLeafKind,
    TransparencyManifestObjectKind, UserDeviceStateHeadLeaf, compute_attachment_slot_id_hash,
};
pub use leaf_parse::{parse_transparency_leaf, parse_transparency_leaf_frame};
pub use lineage::{
    AttachmentSlotState, ObjectLineageTip, TransparencyLineageTracker,
    verify_container_delete_metadata_purge,
};
pub use root_identity_pop::{
    ROOT_IDENTITY_POP_SUITE, ROOT_IDENTITY_POP_VERSION, SignedRootIdentityPop,
    UnsignedRootIdentityPop, VerifiedRootIdentityPop, sign_root_identity_pop,
    verify_root_identity_pop,
};
pub use tree::{
    create_consistency_proof, create_consistency_proof_with_scheme, create_inclusion_proof,
    create_inclusion_proof_with_scheme, largest_power_of_two_less_than, merkle_root,
    merkle_root_with_scheme, rfc6962_create_consistency_proof, rfc6962_create_inclusion_proof,
    rfc6962_merkle_root,
};
pub use verify::{
    rfc6962_verify_consistency, rfc6962_verify_inclusion, verify_consistency,
    verify_consistency_with_scheme, verify_inclusion, verify_inclusion_with_scheme,
};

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
