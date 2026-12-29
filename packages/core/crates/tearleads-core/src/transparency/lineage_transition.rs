//! Pure post-genesis lineage validation and O(1)-move state advancement for
//! [`ObjectLineageTip`].

use std::collections::BTreeSet;

use super::leaf::{
    AttachmentBindingEventLeaf, TransparencyAttachmentEventType, TransparencyLeaf,
    TransparencyLeafKind,
};
use super::lineage::{AttachmentSlotState, ObjectLineageTip};
use crate::keying::{KeyingResult, KeyingVerificationCode, refuse};

/// Pure read-only validation of one post-genesis `objectKey` transition.
pub(super) fn validate_post_genesis(
    prior: Option<&ObjectLineageTip>,
    leaf: &TransparencyLeaf,
) -> KeyingResult<()> {
    let Some(prior) = prior else {
        return validate_first_post_genesis_leaf(leaf);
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
        ) => Ok(()),
        (
            ObjectLineageTip::Counter {
                kind: prior_kind,
                counter: prior_counter,
                ..
            },
            leaf,
        ) if *prior_kind == leaf.kind() => validate_counter_advance(*prior_counter, leaf),
        (
            ObjectLineageTip::KeyedCounter {
                kind: prior_kind,
                counter: prior_counter,
                key_epoch: prior_epoch,
                key_fingerprint: prior_fp,
                seen_key_fingerprints,
                ..
            },
            leaf,
        ) if *prior_kind == leaf.kind() => {
            validate_counter_advance(*prior_counter, leaf)?;
            if let Some((next_epoch, next_fp)) = leaf_key_epoch(leaf) {
                validate_key_epoch_continuity(
                    *prior_epoch,
                    prior_fp,
                    seen_key_fingerprints,
                    next_epoch,
                    next_fp,
                )?;
            }
            Ok(())
        }
        (
            ObjectLineageTip::Slot {
                state,
                seen_binding_ids,
                ..
            },
            TransparencyLeaf::AttachmentBindingEvent(next),
        ) => validate_attachment_slot_transition(state, seen_binding_ids, next),
        _ => refuse(
            KeyingVerificationCode::Equivocation,
            "transparency leaf kind is incompatible with prior objectKey lineage",
        ),
    }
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

fn leaf_key_epoch(leaf: &TransparencyLeaf) -> Option<(u64, &str)> {
    match leaf {
        TransparencyLeaf::UserDeviceStateHead(v) => {
            Some((v.key_epoch, v.user_encryption_key_fingerprint.as_str()))
        }
        TransparencyLeaf::PrincipalPolicyHead(v) => Some((v.key_epoch, v.key_fingerprint.as_str())),
        _ => None,
    }
}

fn validate_key_epoch_continuity(
    prev_epoch: u64,
    prev_fp: &str,
    seen_key_fingerprints: &BTreeSet<String>,
    next_epoch: u64,
    next_fp: &str,
) -> KeyingResult<()> {
    if next_epoch < prev_epoch {
        return refuse(
            KeyingVerificationCode::KeyEpochReuse,
            "transparency leaf.keyEpoch cannot decrease",
        );
    }
    if next_epoch > prev_epoch && prev_epoch.checked_add(1) != Some(next_epoch) {
        return refuse(
            KeyingVerificationCode::KeyEpochReuse,
            "transparency leaf.keyEpoch must advance by at most 1",
        );
    }
    if next_epoch == prev_epoch && next_fp != prev_fp {
        return refuse(
            KeyingVerificationCode::KeyEpochReuse,
            "transparency leaf key fingerprint changed without advancing keyEpoch",
        );
    }
    if next_epoch > prev_epoch && next_fp == prev_fp {
        return refuse(
            KeyingVerificationCode::KeyEpochReuse,
            "transparency leaf.keyEpoch advanced without rotating key material",
        );
    }
    if next_epoch > prev_epoch && seen_key_fingerprints.contains(next_fp) {
        return refuse(
            KeyingVerificationCode::KeyEpochReuse,
            "transparency leaf key fingerprint was already used in an earlier keyEpoch",
        );
    }
    Ok(())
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
    seen_binding_ids: &BTreeSet<String>,
    next: &AttachmentBindingEventLeaf,
) -> KeyingResult<()> {
    match (prior_slot, next.event_type) {
        (
            AttachmentSlotState::Bound {
                binding_id: active_id,
                ..
            },
            TransparencyAttachmentEventType::Bind,
        ) => {
            if next.previous_binding_id.as_deref() != Some(active_id.as_str()) {
                return refuse(
                    KeyingVerificationCode::StalePredecessor,
                    "replacement attachment.bind must cite the active bindingId in previousBindingId",
                );
            }
            if seen_binding_ids.contains(&next.binding_id) {
                return refuse(
                    KeyingVerificationCode::Equivocation,
                    "attachment.bind must not reuse a prior bindingId in the same slot",
                );
            }
            Ok(())
        }
        (
            AttachmentSlotState::Bound {
                binding_id: active_id,
                blob_id: active_blob,
            },
            TransparencyAttachmentEventType::Detach,
        ) => {
            if next.binding_id != *active_id {
                return refuse(
                    KeyingVerificationCode::ObjectMismatch,
                    "attachment.detach bindingId must match the active slot bindingId",
                );
            }
            if next.blob_id != *active_blob {
                return refuse(
                    KeyingVerificationCode::ObjectMismatch,
                    "attachment.detach blobId must match the active slot blobId",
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
        (AttachmentSlotState::Detached(_), TransparencyAttachmentEventType::Bind) => {
            if next.previous_binding_id.is_some() {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "post-detach attachment.bind must set previousBindingId to null",
                );
            }
            if seen_binding_ids.contains(&next.binding_id) {
                return refuse(
                    KeyingVerificationCode::Equivocation,
                    "post-detach attachment.bind must not reuse a prior bindingId in the same slot",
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

/// Pure total state transition that consumes `prior` so `seen_*` sets move in
/// O(1) without cloning across long-lived histories.
pub(super) fn advance_tip(
    prior: Option<ObjectLineageTip>,
    leaf: &TransparencyLeaf,
) -> ObjectLineageTip {
    let commitment_hash = leaf.commitment_hash().to_owned();
    if let Some((counter, _, _)) = leaf_counter(leaf) {
        if let Some((key_epoch, key_fp)) = leaf_key_epoch(leaf) {
            let mut seen_key_fingerprints = match prior {
                Some(ObjectLineageTip::KeyedCounter {
                    seen_key_fingerprints,
                    ..
                }) => seen_key_fingerprints,
                _ => BTreeSet::new(),
            };
            seen_key_fingerprints.insert(key_fp.to_owned());
            return ObjectLineageTip::KeyedCounter {
                kind: leaf.kind(),
                commitment_hash,
                counter,
                key_epoch,
                key_fingerprint: key_fp.to_owned(),
                seen_key_fingerprints,
            };
        }
        return ObjectLineageTip::Counter {
            kind: leaf.kind(),
            commitment_hash,
            counter,
        };
    }
    match leaf {
        TransparencyLeaf::AttachmentBindingEvent(event) => {
            let mut seen_binding_ids = match prior {
                Some(ObjectLineageTip::Slot {
                    seen_binding_ids, ..
                }) => seen_binding_ids,
                _ => BTreeSet::new(),
            };
            if let Some(prev_id) = &event.previous_binding_id {
                seen_binding_ids.insert(prev_id.clone());
            }
            seen_binding_ids.insert(event.binding_id.clone());
            let state = match event.event_type {
                TransparencyAttachmentEventType::Bind => AttachmentSlotState::Bound {
                    binding_id: event.binding_id.clone(),
                    blob_id: event.blob_id.clone(),
                },
                TransparencyAttachmentEventType::Detach => {
                    AttachmentSlotState::Detached(event.binding_id.clone())
                }
            };
            ObjectLineageTip::Slot {
                commitment_hash,
                state,
                seen_binding_ids,
            }
        }
        _ => ObjectLineageTip::Terminal {
            kind: leaf.kind(),
            commitment_hash,
        },
    }
}
