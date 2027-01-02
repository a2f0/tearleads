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

mod c2sp;
mod checkpoint;
mod checkpoint_parse;
mod envelope;
mod envelope_consistency;
mod envelope_encode;
mod envelope_parse;
mod envelope_routing;
mod envelope_types;
mod frame;
mod freshness;
mod json_read;
mod leaf;
mod leaf_fields;
mod leaf_parse;
mod leaf_validate;
mod lineage;
mod lineage_transition;
mod manifest;
mod manifest_parse;
mod root_identity_pop;
#[cfg(any(test, feature = "test-support"))]
pub mod test_log;
mod tree;
mod verify;
mod witness;

#[cfg(test)]
mod bound_tests;
#[cfg(test)]
mod checkpoint_tests;
#[cfg(test)]
mod envelope_policy_tests;
#[cfg(test)]
mod envelope_refusal_tests;
#[cfg(test)]
mod envelope_tests;
#[cfg(test)]
mod field_tests;
#[cfg(test)]
mod kat_tests;
#[cfg(test)]
mod leaf_parse_tests;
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
#[cfg(test)]
mod witness_manifest_tests;

use thiserror::Error;

use crate::keying::{KeyingRefusal, KeyingVerificationCode};

pub use c2sp::{
    C2SP_COSIGNATURE_V1_SIG_TYPE, C2SP_ED25519_SIG_TYPE, C2SP_KEY_ID_BYTES, C2spCheckpointNote,
    ED25519_PUBLIC_KEY_BYTES, ED25519_SECRET_KEY_BYTES, ED25519_SIGNATURE_BYTES,
    c2sp_cosignature_v1_message, c2sp_key_id, ed25519_is_valid_public_key,
    ed25519_public_key_from_seed, ed25519_sign, ed25519_verify_strict,
    format_c2sp_cosignature_line, format_c2sp_note_signature_line, format_c2sp_vkey,
    parse_c2sp_cosignature_line, parse_c2sp_vkey, validate_c2sp_key_name, validate_c2sp_origin,
};
pub use checkpoint::{
    SignedTransparencyCheckpoint, TRANSPARENCY_CHECKPOINT_VERSION, UnsignedTransparencyCheckpoint,
    WitnessCosignature, WitnessCosignatureAlgorithm, check_checkpoint_pair_equivocation,
    sign_transparency_checkpoint, verify_checkpoint_c2sp_note_signature,
    verify_checkpoint_log_signature,
};
pub(crate) use checkpoint_parse::parse_signed_transparency_checkpoint_value;
pub use checkpoint_parse::{
    parse_canonical_signed_transparency_checkpoint, parse_signed_transparency_checkpoint,
};
pub(crate) use envelope::verify_transparency_proof_envelope_with_cap;
pub use envelope::{
    CheckpointSlot, ConflictingCheckpointRef, ExpectedLogPinAnchor, TransparencyPinAnchor,
    TransparencyProofError, TransparencyProofFailureKind, TransparencyVerificationPolicy,
    VerifiedLeafInclusion, VerifiedLogProofBundle, VerifiedTransparencyProofEnvelope,
    verify_bridge_consistency, verify_checkpoint_pair_consistency,
    verify_transparency_proof_envelope,
};
pub use envelope_encode::encode_transparency_proof_envelope_json;
pub(crate) use envelope_parse::parse_transparency_proof_envelope_value_with_cap;
pub use envelope_parse::{
    KnownLogCheckpoint, LogProofBundle, MAX_ENVELOPE_INCLUSIONS, MAX_ENVELOPE_LOGS,
    TransparencyInclusionProofEntry, TransparencyProofEnvelope, VerifiedEnvelopeLeafIndex,
    encode_known_checkpoints_json, parse_known_checkpoints_json, parse_transparency_proof_envelope,
};
pub use frame::{
    MerkleHashScheme, digest_from_hex, digest_from_hex_bytes, empty_tree_hash, node_hash,
    rfc6962_empty_tree_hash, rfc6962_leaf_hash, rfc6962_node_hash,
};
pub use freshness::{
    MAX_CHECKPOINT_AGE_SECONDS, MAX_CLOCK_SKEW_SECONDS, MAX_UNWITNESSED_QUEUE_LEN,
    MAX_WITNESS_LAG_SECONDS, TransparencyFreshnessStatus, UnwitnessedCheckpointEntry,
    UnwitnessedCheckpointQueue, evaluate_transparency_freshness,
};
pub use leaf::{
    AccessManifestHeadLeaf, AttachmentBindingEventLeaf, DocumentContentHeadLeaf,
    DocumentContentKeyBundleLeaf, MAX_TRANSPARENCY_SAFE_INT, PrincipalPolicyHeadLeaf,
    PurgeProofLeaf, RootIdentityPopLeaf, TRANSPARENCY_LEAF_VERSION,
    TransparencyAttachmentEventType, TransparencyLeaf, TransparencyLeafKind,
    TransparencyManifestObjectKind, UserDeviceStateHeadLeaf, compute_attachment_slot_id_hash,
    compute_committed_version_vector_hash,
};
pub use leaf_parse::{parse_transparency_leaf, parse_transparency_leaf_frame};
pub use lineage::{
    AttachmentSlotState, ObjectLineageTip, TransparencyLineageTracker,
    verify_container_delete_metadata_purge,
};
pub use manifest::{
    GenesisSnapshotAnchor, SourceCheckpointAnchor, TRANSPARENCY_TRUST_MANIFEST_VERSION,
    TransparencyDeploymentTier, TransparencyTrustManifest, TrustedTransparencyLog,
};
pub(crate) use manifest_parse::parse_transparency_trust_manifest_value;
pub use manifest_parse::{
    parse_transparency_trust_manifest, serialize_transparency_trust_manifest,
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
pub use witness::{
    MAX_WITNESS_COSIGNATURES, PinnedWitnessKey, VerifiedWitnessCosignature, VerifiedWitnessQuorum,
    sign_witness_cosignature_ed25519, sign_witness_cosignature_ml_dsa87,
    validate_quorum_intersection, verify_witness_quorum,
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

closed_names! {
    /// Why a proof or a request was refused. Each is the keying verification code
    /// of the same name, and [`RefusalCode::as_str`] is that code's text.
    RefusalCode {
        /// Two checkpoints of one size disagree on the root.
        Equivocation => "equivocation",
        /// A recomputed root, or an empty tree's root, is not the committed one.
        HashMismatch => "hash_mismatch",
        /// An index outside the tree, or a proof with nodes left over.
        InvalidShape => "invalid_shape",
        /// A proof that ran out of nodes.
        MissingDependency => "missing_dependency",
        /// A proof made for a different tree size or a different log.
        ObjectMismatch => "object_mismatch",
        /// A checkpoint smaller than the one it should extend.
        Rollback => "rollback",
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

impl From<Refusal> for KeyingRefusal {
    fn from(refusal: Refusal) -> Self {
        let code = match refusal.code {
            RefusalCode::Equivocation => KeyingVerificationCode::Equivocation,
            RefusalCode::HashMismatch => KeyingVerificationCode::HashMismatch,
            RefusalCode::InvalidShape => KeyingVerificationCode::InvalidShape,
            RefusalCode::MissingDependency => KeyingVerificationCode::MissingDependency,
            RefusalCode::ObjectMismatch => KeyingVerificationCode::ObjectMismatch,
            RefusalCode::Rollback => KeyingVerificationCode::Rollback,
        };
        Self::verification(code, refusal.message)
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
