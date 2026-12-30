//! Deterministic per-`objectKey` lineage validation for `v1` transparency logs.
//!
//! Enforces genesis-snapshot import rules (`leaf_index < genesis_tree_size`),
//! post-genesis `prevHash` chaining, monotonic counters, `(keyEpoch,
//! keyFingerprint)` continuity, attachment-slot bind/detach/blob transitions
//! with per-slot `bindingId` uniqueness, terminal `purge_proof` enforcement,
//! and `container.delete` paired-metadata-document verification.

use std::collections::BTreeSet;

use crate::canonical::{StringMap, StringSet};

use super::leaf::{
    PurgeProofLeaf, TransparencyLeaf, TransparencyLeafKind, TransparencyManifestObjectKind,
};
use super::lineage_transition::{advance_tip, validate_post_genesis};
use crate::keying::{KeyingResult, KeyingVerificationCode, refuse};

/// State of an attachment slot after its latest logged event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachmentSlotState {
    /// Slot currently holds `(binding_id, blob_id)`.
    Bound {
        /// Active binding identifier.
        binding_id: String,
        /// Blob bound to this slot.
        blob_id: String,
    },
    /// Slot is empty after detaching `detached_binding_id`.
    Detached(String),
}

/// Closed per-`objectKey` lineage state carrying only the data valid for that
/// mode so invalid combinations are unrepresentable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ObjectLineageTip {
    /// Counter-only lineage (`access_manifest_head`,
    /// `document_content_key_bundle`, `document_content_head`).
    Counter {
        /// Kind of the latest committed leaf.
        kind: TransparencyLeafKind,
        /// Hash that a successor's `prevHash` must equal.
        commitment_hash: String,
        /// Latest monotonic counter (`epoch`, `contentKeyEpoch`, or `sequence`).
        counter: u64,
    },
    /// Keyed counter lineage (`user_device_state_head`,
    /// `principal_policy_head`), tracking monotonic `keyEpoch` and bound key
    /// fingerprint alongside version progression.
    KeyedCounter {
        /// Kind of the latest committed leaf.
        kind: TransparencyLeafKind,
        /// Hash that a successor's `prevHash` must equal.
        commitment_hash: String,
        /// Latest monotonic version (`deviceStateVersion` or `policyVersion`).
        counter: u64,
        /// Current key epoch (`>= 1`).
        key_epoch: u64,
        /// Public key fingerprint bound to `key_epoch`.
        key_fingerprint: String,
        /// Key fingerprints visible in this log for this `objectKey` so none
        /// may be reused across epochs (fingerprints retired before a genesis
        /// snapshot are not known to this tracker).
        seen_key_fingerprints: BTreeSet<String>,
    },
    /// Attachment-slot lineage (`attachment_binding_event`).
    Slot {
        /// Hash of the latest bind/detach event that a successor must cite.
        commitment_hash: String,
        /// Current slot occupancy state.
        state: AttachmentSlotState,
        /// All `bindingId`s visible in this log for this slot (including a
        /// `previousBindingId` cited by a genesis-imported replacement bind)
        /// so none may be reused; IDs older than a genesis snapshot are not
        /// known to this tracker.
        seen_binding_ids: BTreeSet<String>,
    },
    /// Terminal or immutable lineage (`root_identity_pop` or `purge_proof`).
    Terminal {
        /// Kind of the terminal leaf.
        kind: TransparencyLeafKind,
        /// Hash committed by the terminal leaf.
        commitment_hash: String,
    },
}

impl ObjectLineageTip {
    /// Kind of the latest leaf committed for this key.
    #[must_use]
    pub const fn kind(&self) -> TransparencyLeafKind {
        match self {
            Self::Counter { kind, .. }
            | Self::KeyedCounter { kind, .. }
            | Self::Terminal { kind, .. } => *kind,
            Self::Slot { .. } => TransparencyLeafKind::AttachmentBindingEvent,
        }
    }

    /// Hash committed by the latest leaf for this key.
    #[must_use]
    pub fn commitment_hash(&self) -> &str {
        match self {
            Self::Counter {
                commitment_hash, ..
            }
            | Self::KeyedCounter {
                commitment_hash, ..
            }
            | Self::Slot {
                commitment_hash, ..
            }
            | Self::Terminal {
                commitment_hash, ..
            } => commitment_hash,
        }
    }
}

fn doc_scope_key(organization_id: &str, document_id: &str) -> String {
    format!("{}:{organization_id}:{document_id}", organization_id.len())
}

/// Sans-I/O lineage validator over a sequence of leaves in one transparency log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransparencyLineageTracker {
    genesis_tree_size: u64,
    next_leaf_index: u64,
    tips: StringMap<ObjectLineageTip>,
    purged_documents: StringSet,
    genesis_live_documents: StringSet,
}

impl TransparencyLineageTracker {
    /// Starts tracking a log whose genesis snapshot occupies
    /// `[0, genesis_tree_size)` (`0` for a greenfield log).
    #[must_use]
    pub fn new(genesis_tree_size: u64) -> Self {
        Self {
            genesis_tree_size,
            next_leaf_index: 0,
            tips: StringMap::new(),
            purged_documents: StringSet::new(),
            genesis_live_documents: StringSet::new(),
        }
    }

    /// Number of leaves validated and accepted so far.
    #[must_use]
    pub const fn tree_size(&self) -> u64 {
        self.next_leaf_index
    }

    /// Returns the latest accepted tip for `object_key`, if any.
    #[must_use]
    pub fn tip(&self, object_key: &str) -> Option<&ObjectLineageTip> {
        self.tips.get(object_key)
    }

    /// Whether document `(organization_id, document_id)` has been terminated by
    /// a `purge_proof` leaf.
    #[must_use]
    pub fn is_document_purged(&self, organization_id: &str, document_id: &str) -> bool {
        self.purged_documents
            .contains(&doc_scope_key(organization_id, document_id))
    }

    fn next_dense_index(&self, leaf_index: u64) -> KeyingResult<u64> {
        if leaf_index != self.next_leaf_index {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "transparency leaf index must advance densely from tree size",
            );
        }
        leaf_index.checked_add(1).ok_or_else(|| {
            crate::keying::KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "transparency tree size overflowed u64",
            )
        })
    }

    /// Advances past an opaque (non-visible) leaf at `leaf_index` on a shared
    /// multi-tenant transparency log without modifying any visible `objectKey`
    /// tip.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` when `leaf_index` does not advance densely
    /// from `tree_size()`, or if `tree_size` overflows `u64`.
    pub fn skip_opaque_leaf(&mut self, leaf_index: u64) -> KeyingResult<()> {
        self.next_leaf_index = self.next_dense_index(leaf_index)?;
        Ok(())
    }

    /// Validates and records `leaf` at `leaf_index`.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape`, `duplicate_entry`, `stale_predecessor`,
    /// `rollback`, `key_epoch_reuse`, `equivocation`, `missing_dependency`, or
    /// `unauthorized` when `leaf` violates the ADR's lineage rules.
    pub fn apply_leaf(&mut self, leaf_index: u64, leaf: &TransparencyLeaf) -> KeyingResult<()> {
        leaf.validate()?;
        let next_index = self.next_dense_index(leaf_index)?;

        let in_genesis = leaf_index < self.genesis_tree_size;
        let object_key = leaf.object_key();
        let doc_scope = document_scope(leaf);

        if let Some((org_id, doc_id)) = doc_scope
            && self.is_document_purged(org_id, doc_id)
        {
            return refuse(
                KeyingVerificationCode::Unauthorized,
                "transparency leaf targets a document already terminated by purge_proof",
            );
        }

        if in_genesis {
            self.validate_genesis_leaf(&object_key, leaf)?;
        } else {
            validate_post_genesis(self.tips.get(&object_key), leaf)?;
        }

        let prior = if in_genesis {
            None
        } else {
            self.tips.remove(&object_key)
        };
        let next_tip = advance_tip(prior, leaf);
        self.tips.insert(object_key, next_tip);
        if let TransparencyLeaf::PurgeProof(purge) = leaf
            && purge.object_kind == TransparencyManifestObjectKind::Document
        {
            let _ = self
                .purged_documents
                .insert(doc_scope_key(&purge.organization_id, &purge.object_id));
        } else if in_genesis && let Some((org_id, doc_id)) = doc_scope {
            let _ = self
                .genesis_live_documents
                .insert(doc_scope_key(org_id, doc_id));
        }
        self.next_leaf_index = next_index;
        Ok(())
    }

    fn validate_genesis_leaf(&self, object_key: &str, leaf: &TransparencyLeaf) -> KeyingResult<()> {
        if self.tips.contains_key(object_key) {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "genesis snapshot contains duplicate leaf for the same objectKey",
            );
        }
        if let TransparencyLeaf::PurgeProof(purge) = leaf
            && purge.object_kind == TransparencyManifestObjectKind::Document
            && self
                .genesis_live_documents
                .contains(&doc_scope_key(&purge.organization_id, &purge.object_id))
        {
            return refuse(
                KeyingVerificationCode::Equivocation,
                "genesis snapshot mixes live document leaves with a terminal purge_proof",
            );
        }
        Ok(())
    }
}

/// Verifies that a `container.delete`-derived document `purge_proof` genuinely
/// targets the deleted container's organization, paired `metadataDocumentId`,
/// and matching `container.delete` `eventHash`.
///
/// # Errors
///
/// Refuses with `object_mismatch` or `hash_mismatch` if any binding disagrees.
pub fn verify_container_delete_metadata_purge(
    leaf: &PurgeProofLeaf,
    deleted_container_organization_id: &str,
    deleted_container_id: &str,
    deleted_container_metadata_document_id: &str,
    container_delete_event_hash: &str,
) -> KeyingResult<()> {
    if leaf.object_kind != TransparencyManifestObjectKind::Document {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "container.delete metadata purge_proof must have objectKind document",
        );
    }
    if leaf.organization_id != deleted_container_organization_id {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "container.delete metadata purge_proof.organizationId does not match deleted container",
        );
    }
    if leaf.source_container_id.as_deref() != Some(deleted_container_id) {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "container.delete metadata purge_proof.sourceContainerId does not match deleted container",
        );
    }
    if leaf.object_id != deleted_container_metadata_document_id {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "container.delete metadata purge_proof.objectId does not match container metadataDocumentId",
        );
    }
    if leaf.event_hash != container_delete_event_hash {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "container.delete metadata purge_proof.eventHash does not match container.delete event",
        );
    }
    Ok(())
}

fn document_scope(leaf: &TransparencyLeaf) -> Option<(&str, &str)> {
    match leaf {
        TransparencyLeaf::AccessManifestHead(head)
            if head.object_kind == TransparencyManifestObjectKind::Document =>
        {
            Some((&head.organization_id, &head.object_id))
        }
        TransparencyLeaf::DocumentContentKeyBundle(bundle) => {
            Some((&bundle.organization_id, &bundle.document_id))
        }
        TransparencyLeaf::AttachmentBindingEvent(event) => {
            Some((&event.organization_id, &event.document_id))
        }
        TransparencyLeaf::PurgeProof(purge)
            if purge.object_kind == TransparencyManifestObjectKind::Document =>
        {
            Some((&purge.organization_id, &purge.object_id))
        }
        TransparencyLeaf::DocumentContentHead(head) => {
            Some((&head.organization_id, &head.document_id))
        }
        _ => None,
    }
}
