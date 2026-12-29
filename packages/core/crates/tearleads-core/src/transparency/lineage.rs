//! Deterministic per-`objectKey` lineage validation for `v1` transparency logs.
//!
//! Enforces genesis-snapshot import rules (`leaf_index < genesis_tree_size`),
//! post-genesis `prevHash` chaining and monotonic counters, attachment-slot
//! bind/detach transitions, terminal `purge_proof` enforcement (including
//! document purge termination of `dek:`, `attachment-slot:`, and `content:`
//! keys), and `container.delete` paired-metadata-document verification.

use std::collections::{BTreeMap, BTreeSet};

use super::leaf::{
    AttachmentBindingEventLeaf, PurgeProofLeaf, TransparencyAttachmentEventType, TransparencyLeaf,
    TransparencyLeafKind, TransparencyManifestObjectKind,
};
use crate::keying::{KeyingResult, KeyingVerificationCode, refuse};

/// State of an attachment slot after its latest logged event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachmentSlotState {
    /// Slot currently holds `binding_id`.
    Bound(String),
    /// Slot is empty after detaching `detached_binding_id`.
    Detached(String),
}

/// Closed per-`objectKey` lineage state carrying only the data valid for that
/// mode so invalid combinations are unrepresentable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ObjectLineageTip {
    /// Counter-indexed lineage (`user_device_state_head`,
    /// `principal_policy_head`, `access_manifest_head`,
    /// `document_content_key_bundle`, `document_content_head`).
    Counter {
        /// Kind of the latest committed leaf.
        kind: TransparencyLeafKind,
        /// Hash that a successor's `prevHash` must equal.
        commitment_hash: String,
        /// Latest monotonic counter (`deviceStateVersion`, `policyVersion`,
        /// `epoch`, `contentKeyEpoch`, or `sequence`).
        counter: u64,
    },
    /// Attachment-slot lineage (`attachment_binding_event`).
    Slot {
        /// Hash of the latest bind/detach event that a successor must cite.
        commitment_hash: String,
        /// Current slot occupancy state.
        state: AttachmentSlotState,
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
            Self::Counter { kind, .. } | Self::Terminal { kind, .. } => *kind,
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
            | Self::Slot {
                commitment_hash, ..
            }
            | Self::Terminal {
                commitment_hash, ..
            } => commitment_hash,
        }
    }
}

/// Sans-I/O lineage validator over a sequence of leaves in one transparency log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransparencyLineageTracker {
    genesis_tree_size: u64,
    next_leaf_index: u64,
    tips: BTreeMap<String, ObjectLineageTip>,
    purged_documents: BTreeSet<(String, String)>,
    genesis_live_documents: BTreeSet<(String, String)>,
}

impl TransparencyLineageTracker {
    /// Starts tracking a log whose genesis snapshot occupies
    /// `[0, genesis_tree_size)` (`0` for a greenfield log).
    #[must_use]
    pub const fn new(genesis_tree_size: u64) -> Self {
        Self {
            genesis_tree_size,
            next_leaf_index: 0,
            tips: BTreeMap::new(),
            purged_documents: BTreeSet::new(),
            genesis_live_documents: BTreeSet::new(),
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
            .contains(&(organization_id.to_owned(), document_id.to_owned()))
    }

    /// Validates and records `leaf` at `leaf_index`.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape`, `duplicate_entry`, `stale_predecessor`,
    /// `rollback`, `equivocation`, `missing_dependency`, or `unauthorized`
    /// when `leaf` violates the ADR's genesis, `prevHash`, slot-state, or
    /// terminal-purge lineage rules.
    pub fn apply_leaf(&mut self, leaf_index: u64, leaf: &TransparencyLeaf) -> KeyingResult<()> {
        leaf.validate()?;
        if leaf_index != self.next_leaf_index {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "transparency leaf index must advance densely from tree size",
            );
        }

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

        let next_tip = if in_genesis {
            self.validate_genesis_leaf(&object_key, leaf)?;
            tip_from_leaf(leaf)
        } else {
            transition_post_genesis(self.tips.get(&object_key), leaf)?
        };

        self.tips.insert(object_key, next_tip);
        if let TransparencyLeaf::PurgeProof(purge) = leaf
            && purge.object_kind == TransparencyManifestObjectKind::Document
        {
            self.purged_documents
                .insert((purge.organization_id.clone(), purge.object_id.clone()));
        } else if in_genesis && let Some((org_id, doc_id)) = doc_scope {
            self.genesis_live_documents
                .insert((org_id.to_owned(), doc_id.to_owned()));
        }
        self.next_leaf_index = leaf_index.checked_add(1).ok_or_else(|| {
            crate::keying::KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "transparency tree size overflowed u64",
            )
        })?;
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
                .contains(&(purge.organization_id.clone(), purge.object_id.clone()))
        {
            return refuse(
                KeyingVerificationCode::Equivocation,
                "genesis snapshot mixes live document leaves with a terminal purge_proof",
            );
        }
        Ok(())
    }
}

/// Pure transition function advancing one `objectKey` post-genesis.
fn transition_post_genesis(
    prior: Option<&ObjectLineageTip>,
    leaf: &TransparencyLeaf,
) -> KeyingResult<ObjectLineageTip> {
    let Some(prior) = prior else {
        validate_first_post_genesis_leaf(leaf)?;
        return Ok(tip_from_leaf(leaf));
    };

    if matches!(prior, ObjectLineageTip::Terminal { .. }) {
        return refuse(
            KeyingVerificationCode::Unauthorized,
            "transparency leaf cannot follow a terminal or immutable objectKey entry",
        );
    }
    if leaf.prev_hash() != Some(prior.commitment_hash()) {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            "transparency leaf.prevHash does not match prior logged commitment hash",
        );
    }

    match (prior, leaf) {
        (
            ObjectLineageTip::Counter {
                kind: TransparencyLeafKind::AccessManifestHead,
                ..
            },
            TransparencyLeaf::PurgeProof(_),
        ) => {}
        (
            ObjectLineageTip::Counter {
                kind: prior_kind,
                counter: prior_counter,
                ..
            },
            leaf,
        ) if *prior_kind == leaf.kind() => {
            validate_counter_advance(*prior_counter, leaf)?;
        }
        (ObjectLineageTip::Slot { state, .. }, TransparencyLeaf::AttachmentBindingEvent(next)) => {
            validate_attachment_slot_transition(state, next)?;
        }
        _ => {
            return refuse(
                KeyingVerificationCode::Equivocation,
                "transparency leaf kind is incompatible with prior objectKey lineage",
            );
        }
    }
    Ok(tip_from_leaf(leaf))
}

fn leaf_counter(leaf: &TransparencyLeaf) -> Option<(u64, &'static str, bool)> {
    match leaf {
        TransparencyLeaf::UserDeviceStateHead(v) => {
            Some((v.device_state_version, "deviceStateVersion", true))
        }
        TransparencyLeaf::PrincipalPolicyHead(v) => Some((v.policy_version, "policyVersion", true)),
        TransparencyLeaf::AccessManifestHead(v) => Some((v.epoch, "epoch", true)),
        TransparencyLeaf::DocumentContentKeyBundle(v) => {
            Some((v.content_key_epoch, "contentKeyEpoch", true))
        }
        TransparencyLeaf::DocumentContentHead(v) => Some((v.sequence, "sequence", false)),
        TransparencyLeaf::RootIdentityPop(_)
        | TransparencyLeaf::AttachmentBindingEvent(_)
        | TransparencyLeaf::PurgeProof(_) => None,
    }
}

fn validate_counter_advance(previous: u64, leaf: &TransparencyLeaf) -> KeyingResult<()> {
    let Some((next, field, exact_step)) = leaf_counter(leaf) else {
        return refuse(
            KeyingVerificationCode::Equivocation,
            "transparency leaf kind is incompatible with prior objectKey lineage",
        );
    };
    if next <= previous {
        return refuse(
            KeyingVerificationCode::Rollback,
            format!("transparency leaf.{field} must advance past prior value"),
        );
    }
    if exact_step && previous.checked_add(1) != Some(next) {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            format!("transparency leaf.{field} must increment by 1"),
        );
    }
    Ok(())
}

fn validate_first_post_genesis_leaf(leaf: &TransparencyLeaf) -> KeyingResult<()> {
    if let Some((counter, _, exact_step)) = leaf_counter(leaf) {
        if exact_step && counter != 1 {
            return refuse(
                KeyingVerificationCode::StalePredecessor,
                format!(
                    "first post-genesis {} leaf must start at 1 with null prevHash",
                    leaf.kind().as_str()
                ),
            );
        }
        if !exact_step && leaf.prev_hash().is_some() {
            return refuse(
                KeyingVerificationCode::StalePredecessor,
                "first post-genesis document_content_head must have null prevHash",
            );
        }
        return Ok(());
    }
    match leaf {
        TransparencyLeaf::AttachmentBindingEvent(event) => {
            if event.event_type != TransparencyAttachmentEventType::Bind
                || event.prev_hash.is_some()
                || event.previous_binding_id.is_some()
            {
                return refuse(
                    KeyingVerificationCode::StalePredecessor,
                    "first post-genesis attachment slot leaf must be an initial attachment.bind",
                );
            }
            Ok(())
        }
        TransparencyLeaf::PurgeProof(_) => refuse(
            KeyingVerificationCode::MissingDependency,
            "post-genesis purge_proof requires a prior logged access_manifest_head",
        ),
        TransparencyLeaf::RootIdentityPop(_)
        | TransparencyLeaf::UserDeviceStateHead(_)
        | TransparencyLeaf::PrincipalPolicyHead(_)
        | TransparencyLeaf::AccessManifestHead(_)
        | TransparencyLeaf::DocumentContentKeyBundle(_)
        | TransparencyLeaf::DocumentContentHead(_) => Ok(()),
    }
}

fn validate_attachment_slot_transition(
    prior_slot: &AttachmentSlotState,
    next: &AttachmentBindingEventLeaf,
) -> KeyingResult<()> {
    match (prior_slot, next.event_type) {
        (AttachmentSlotState::Bound(active_id), TransparencyAttachmentEventType::Bind) => {
            if next.previous_binding_id.as_deref() != Some(active_id.as_str()) {
                return refuse(
                    KeyingVerificationCode::StalePredecessor,
                    "replacement attachment.bind must cite the active bindingId in previousBindingId",
                );
            }
            Ok(())
        }
        (AttachmentSlotState::Bound(active_id), TransparencyAttachmentEventType::Detach) => {
            if next.binding_id != *active_id {
                return refuse(
                    KeyingVerificationCode::ObjectMismatch,
                    "attachment.detach bindingId must match the active slot bindingId",
                );
            }
            if next.previous_binding_id.is_some() {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "attachment.detach must set previousBindingId to null",
                );
            }
            Ok(())
        }
        (AttachmentSlotState::Detached(detached_id), TransparencyAttachmentEventType::Bind) => {
            if next.previous_binding_id.is_some() {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "post-detach attachment.bind must set previousBindingId to null",
                );
            }
            if next.binding_id == *detached_id {
                return refuse(
                    KeyingVerificationCode::Equivocation,
                    "post-detach attachment.bind must not reuse the detached bindingId",
                );
            }
            Ok(())
        }
        (AttachmentSlotState::Detached(_), TransparencyAttachmentEventType::Detach) => refuse(
            KeyingVerificationCode::StalePredecessor,
            "attachment.detach cannot follow an already-detached slot",
        ),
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

fn tip_from_leaf(leaf: &TransparencyLeaf) -> ObjectLineageTip {
    let commitment_hash = leaf.commitment_hash().to_owned();
    if let Some((counter, _, _)) = leaf_counter(leaf) {
        return ObjectLineageTip::Counter {
            kind: leaf.kind(),
            commitment_hash,
            counter,
        };
    }
    match leaf {
        TransparencyLeaf::AttachmentBindingEvent(event) => ObjectLineageTip::Slot {
            commitment_hash,
            state: match event.event_type {
                TransparencyAttachmentEventType::Bind => {
                    AttachmentSlotState::Bound(event.binding_id.clone())
                }
                TransparencyAttachmentEventType::Detach => {
                    AttachmentSlotState::Detached(event.binding_id.clone())
                }
            },
        },
        _ => ObjectLineageTip::Terminal {
            kind: leaf.kind(),
            commitment_hash,
        },
    }
}
