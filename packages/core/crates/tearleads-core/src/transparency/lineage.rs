//! Deterministic per-`objectKey` lineage validation for `v1` transparency logs.
//!
//! Enforces genesis-snapshot import rules (`leaf_index < genesis_tree_size`),
//! post-genesis `prevHash` chaining and monotonic counters, attachment-slot
//! bind/detach transitions, terminal `purge_proof` enforcement (including
//! document purge termination of `dek:` and `attachment-slot:` keys), and
//! `container.delete` paired-metadata-document verification.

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

/// Latest committed lineage tip for one `objectKey`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObjectLineageTip {
    /// Kind of the latest leaf committed for this key.
    pub kind: TransparencyLeafKind,
    /// Hash that a successor's `prevHash` must equal.
    pub commitment_hash: String,
    /// Counter (`deviceStateVersion`, `policyVersion`, `epoch`,
    /// `contentKeyEpoch`, or `sequence`) when applicable.
    pub counter: Option<u64>,
    /// Slot state for `attachment_binding_event` keys.
    pub attachment_slot: Option<AttachmentSlotState>,
    /// Whether this key has reached a terminal state (e.g. `purge_proof` or
    /// immutable `root_identity_pop`).
    pub terminated: bool,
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
    /// `rollback`, `equivocation`, or `unauthorized` when `leaf` violates the
    /// ADR's genesis, `prevHash`, slot-state, or terminal-purge lineage rules.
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

        if in_genesis {
            self.validate_genesis_leaf(&object_key, leaf, doc_scope)?;
        } else {
            self.validate_post_genesis_leaf(&object_key, leaf)?;
        }

        let next_tip = tip_from_leaf(leaf);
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

    fn validate_genesis_leaf(
        &self,
        object_key: &str,
        leaf: &TransparencyLeaf,
        doc_scope: Option<(&str, &str)>,
    ) -> KeyingResult<()> {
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
        let _ = doc_scope;
        Ok(())
    }

    fn validate_post_genesis_leaf(
        &self,
        object_key: &str,
        leaf: &TransparencyLeaf,
    ) -> KeyingResult<()> {
        let Some(prior) = self.tips.get(object_key) else {
            return validate_first_post_genesis_leaf(leaf);
        };
        if prior.terminated {
            return refuse(
                KeyingVerificationCode::Unauthorized,
                "transparency leaf cannot follow a terminal or immutable objectKey entry",
            );
        }
        if leaf.prev_hash() != Some(prior.commitment_hash.as_str()) {
            return refuse(
                KeyingVerificationCode::StalePredecessor,
                "transparency leaf.prevHash does not match prior logged commitment hash",
            );
        }
        validate_successor_transition(prior, leaf)
    }
}

fn validate_first_post_genesis_leaf(leaf: &TransparencyLeaf) -> KeyingResult<()> {
    match leaf {
        TransparencyLeaf::RootIdentityPop(_) => Ok(()),
        TransparencyLeaf::UserDeviceStateHead(head) => {
            require_initial_counter(head.device_state_version, "user_device_state_head")
        }
        TransparencyLeaf::PrincipalPolicyHead(head) => {
            require_initial_counter(head.policy_version, "principal_policy_head")
        }
        TransparencyLeaf::AccessManifestHead(head) => {
            require_initial_counter(head.epoch, "access_manifest_head")
        }
        TransparencyLeaf::DocumentContentKeyBundle(bundle) => {
            require_initial_counter(bundle.content_key_epoch, "document_content_key_bundle")
        }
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
        TransparencyLeaf::DocumentContentHead(head) => {
            if head.prev_hash.is_some() {
                return refuse(
                    KeyingVerificationCode::StalePredecessor,
                    "first post-genesis document_content_head must have null prevHash",
                );
            }
            Ok(())
        }
    }
}

fn require_initial_counter(counter: u64, kind: &str) -> KeyingResult<()> {
    if counter != 1 {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            format!("first post-genesis {kind} leaf must start at 1 with null prevHash"),
        );
    }
    Ok(())
}

fn validate_successor_transition(
    prior: &ObjectLineageTip,
    leaf: &TransparencyLeaf,
) -> KeyingResult<()> {
    match (prior.kind, leaf) {
        (
            TransparencyLeafKind::UserDeviceStateHead,
            TransparencyLeaf::UserDeviceStateHead(next),
        ) => require_exact_step(
            prior.counter,
            next.device_state_version,
            "deviceStateVersion",
        ),
        (
            TransparencyLeafKind::PrincipalPolicyHead,
            TransparencyLeaf::PrincipalPolicyHead(next),
        ) => require_exact_step(prior.counter, next.policy_version, "policyVersion"),
        (TransparencyLeafKind::AccessManifestHead, TransparencyLeaf::AccessManifestHead(next)) => {
            require_exact_step(prior.counter, next.epoch, "epoch")
        }
        (TransparencyLeafKind::AccessManifestHead, TransparencyLeaf::PurgeProof(_)) => Ok(()),
        (
            TransparencyLeafKind::DocumentContentKeyBundle,
            TransparencyLeaf::DocumentContentKeyBundle(next),
        ) => require_exact_step(prior.counter, next.content_key_epoch, "contentKeyEpoch"),
        (
            TransparencyLeafKind::AttachmentBindingEvent,
            TransparencyLeaf::AttachmentBindingEvent(next),
        ) => validate_attachment_slot_transition(prior.attachment_slot.as_ref(), next),
        (
            TransparencyLeafKind::DocumentContentHead,
            TransparencyLeaf::DocumentContentHead(next),
        ) => {
            let Some(prev_seq) = prior.counter else {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "prior document_content_head is missing sequence counter",
                );
            };
            if next.sequence <= prev_seq {
                return refuse(
                    KeyingVerificationCode::Rollback,
                    "document_content_head.sequence must strictly increase",
                );
            }
            Ok(())
        }
        _ => refuse(
            KeyingVerificationCode::Equivocation,
            "transparency leaf kind is incompatible with prior objectKey lineage",
        ),
    }
}

fn require_exact_step(prior: Option<u64>, next: u64, field: &str) -> KeyingResult<()> {
    let Some(previous) = prior else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("prior lineage entry is missing {field}"),
        );
    };
    if next <= previous {
        return refuse(
            KeyingVerificationCode::Rollback,
            format!("transparency leaf.{field} must advance past prior value"),
        );
    }
    if previous.checked_add(1) != Some(next) {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            format!("transparency leaf.{field} must increment by 1"),
        );
    }
    Ok(())
}

fn validate_attachment_slot_transition(
    prior_slot: Option<&AttachmentSlotState>,
    next: &AttachmentBindingEventLeaf,
) -> KeyingResult<()> {
    match (prior_slot, next.event_type) {
        (Some(AttachmentSlotState::Bound(active_id)), TransparencyAttachmentEventType::Bind) => {
            if next.previous_binding_id.as_deref() != Some(active_id.as_str()) {
                return refuse(
                    KeyingVerificationCode::StalePredecessor,
                    "replacement attachment.bind must cite the active bindingId in previousBindingId",
                );
            }
            Ok(())
        }
        (Some(AttachmentSlotState::Bound(active_id)), TransparencyAttachmentEventType::Detach) => {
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
        (
            Some(AttachmentSlotState::Detached(detached_id)),
            TransparencyAttachmentEventType::Bind,
        ) => {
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
        (Some(AttachmentSlotState::Detached(_)), TransparencyAttachmentEventType::Detach) => {
            refuse(
                KeyingVerificationCode::StalePredecessor,
                "attachment.detach cannot follow an already-detached slot",
            )
        }
        (None, _) => refuse(
            KeyingVerificationCode::InvalidShape,
            "missing prior attachment slot state",
        ),
    }
}

/// Verifies that a `container.delete`-derived document `purge_proof` genuinely
/// targets the deleted container's paired `metadataDocumentId` and cites the
/// matching `container.delete` `eventHash`.
///
/// # Errors
///
/// Refuses with `object_mismatch` or `hash_mismatch` if any binding disagrees.
pub fn verify_container_delete_metadata_purge(
    leaf: &PurgeProofLeaf,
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
    let counter = match leaf {
        TransparencyLeaf::UserDeviceStateHead(head) => Some(head.device_state_version),
        TransparencyLeaf::PrincipalPolicyHead(head) => Some(head.policy_version),
        TransparencyLeaf::AccessManifestHead(head) => Some(head.epoch),
        TransparencyLeaf::DocumentContentKeyBundle(bundle) => Some(bundle.content_key_epoch),
        TransparencyLeaf::DocumentContentHead(head) => Some(head.sequence),
        TransparencyLeaf::RootIdentityPop(_)
        | TransparencyLeaf::AttachmentBindingEvent(_)
        | TransparencyLeaf::PurgeProof(_) => None,
    };
    let attachment_slot = match leaf {
        TransparencyLeaf::AttachmentBindingEvent(event) => Some(match event.event_type {
            TransparencyAttachmentEventType::Bind => {
                AttachmentSlotState::Bound(event.binding_id.clone())
            }
            TransparencyAttachmentEventType::Detach => {
                AttachmentSlotState::Detached(event.binding_id.clone())
            }
        }),
        _ => None,
    };
    let terminated = matches!(
        leaf,
        TransparencyLeaf::RootIdentityPop(_) | TransparencyLeaf::PurgeProof(_)
    );
    ObjectLineageTip {
        kind: leaf.kind(),
        commitment_hash: leaf.commitment_hash().to_owned(),
        counter,
        attachment_slot,
        terminated,
    }
}
