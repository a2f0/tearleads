//! Container `rekey` plan builder, shared rotation assembly helper, and
//! speculative post-rotation writer-projection synthesis.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::enums::ContainerAccessLevel;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::epoch_keys::KeyringEntry;
use super::author::{
    ContainerMutationAuthor, GroupPrincipalPolicyRef, UserEncryptionTarget,
    build_container_key_epoch_json,
};
use super::codec::plan_wire::{
    DirectGrantsWire, ancestor_override_path_and_keks, replace_projection_path_and_keks,
    rotation_head_links,
};
use super::plan_helpers::{
    ParentTarget, ProjectionLeaf, SpeculativeKekLevelInput, build_speculative_kek_level,
    read_projection_leaf_wire, sort_grants_and_heads, with_fields,
};
use super::plan_kek_rotate::{
    RotatedKekArtifacts, RotationRecipientWraps, RotationWrapSpec, build_rotation_wraps,
    mint_and_seal_rotated_kek, refresh_user_device_heads,
};
use super::plan_sign::{
    FolderChange, NextManifest, SignedFolderChange, assert_author_access, current_kek,
};
use super::projection_verify::ContainerProjectionWire;
use super::wire_types::ContainerMutationPlanHead;
use super::wraps::{CallerUnwrapKeys, unwrap_container_kek_path_for_mutation};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;

/// Authored container rotation plan (`rekey`, `revoke`, or `move`) carrying the
/// newly minted 32-byte KEK and speculative post-rotation projection.
pub struct ContainerRotationPlan {
    /// Plan head for ack correlation and atomic SQLite persistence.
    pub head: ContainerMutationPlanHead,
    /// Complete `ContainerMutationRequest` JSON (before any `containerRekeys` attach).
    pub request: Value,
    /// Freshly minted 32-byte container KEK (zeroized on drop).
    pub container_kek: Zeroizing<[u8; 32]>,
    /// Next positive KEK epoch number.
    pub container_key_epoch: u32,
    /// Committed v2 `containerKeyEpochId`.
    pub container_key_epoch_id: String,
    /// Speculative writer projection after this rotation commits.
    pub writer_projection: Value,
}

tearleads_core::debug_fields! { |it| ContainerRotationPlan {
    container_id = it.head.container_id, container_key_epoch, container_key_epoch_id,
    manifest_hash = it.head.manifest_hash, container_kek: "[REDACTED]", ..
} }

/// Shared inputs for container rotation plan builders.
pub struct ContainerRotationPlanInput<'a> {
    /// Verified container writer projection to rotate.
    pub projection: &'a Value,
    /// Optional rebuilt predecessor keyring override (`rekey` only).
    pub keyring_entries_override: Option<&'a [KeyringEntry]>,
    /// Author identity and ML-DSA-87 signing keys.
    pub author: &'a ContainerMutationAuthor,
    /// Caller ML-KEM secret keys.
    pub caller_keys: &'a CallerUnwrapKeys,
    /// Current verified user encryption targets indexed by `userId`.
    pub user_targets: &'a StringMap<UserEncryptionTarget>,
    /// Current verified group principal policy refs indexed by `principalId`.
    pub group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
    /// The newest states this device has verified. No key is wrapped for an older one.
    pub checkpoints: &'a RecipientCheckpoints,
    /// Pre-unwrapped container KEKs indexed by `containerKeyEpochId`.
    pub known_keks: &'a StringMap<Zeroizing<[u8; 32]>>,
    /// ISO-8601 UTC `signedAt` timestamp.
    pub signed_at: &'a str,
}

impl<'a> ContainerRotationPlanInput<'a> {
    /// The folder that gets a new key.
    pub(super) const fn source(&self) -> ContainerProjectionWire<'a> {
        ContainerProjectionWire::from_wire(self.projection)
    }

    /// Refuses unless the author has `minimum_access` to the last folder of `projection`.
    pub(super) fn assert_author_access(
        &self,
        projection: ContainerProjectionWire<'_>,
        minimum_access: ContainerAccessLevel,
    ) -> Result<(), SyncError> {
        assert_author_access(projection, self.author, self.group_policies, minimum_access)
    }

    /// The keys on the path of `projection`, and those in `known_keks`.
    pub(super) fn unwrap_path<C: BulkCryptoPort + ?Sized>(
        &self,
        crypto: &C,
        projection: ContainerProjectionWire<'_>,
        known_keks: &StringMap<Zeroizing<[u8; 32]>>,
    ) -> Result<StringMap<Zeroizing<[u8; 32]>>, SyncError> {
        unwrap_container_kek_path_for_mutation(crypto, projection, self.caller_keys, known_keks)
    }
}

tearleads_core::debug_fields! { |it| ContainerRotationPlanInput<'_> {
    author, has_override = it.keyring_entries_override.is_some(),
    known_keks_count = it.known_keks.len(), ..
} }

/// Synthesizes the speculative post-rotation `ContainerWriterProjection` for a
/// rotation plan (`containerWriterProjectionFromRotationPlan` in `rekeyProjection.ts`).
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the predecessor projection disagrees with `head`.
pub fn speculative_projection_from_rotation_plan(
    previous_projection: ContainerProjectionWire<'_>,
    head: &ContainerMutationPlanHead,
    next_key_epoch: u32,
    next_key_epoch_id: &str,
    ancestors_override: Option<ContainerProjectionWire<'_>>,
) -> Result<Value, SyncError> {
    let prev_leaf = read_projection_leaf_wire(previous_projection)?;
    let (expected_prev_hash, key_epoch, parent_ep_id) = rotation_head_links(head)?;
    if expected_prev_hash != Some(prev_leaf.manifest_hash)
        || prev_leaf.container_id != head.container_id
    {
        return Err(SyncError::protocol(
            "Container rotation projection predecessor mismatch",
        ));
    }

    let history = prev_leaf.collect_rotation_history(ancestors_override.is_some());
    let next_kek = build_speculative_kek_level(&SpeculativeKekLevelInput {
        container_id: &head.container_id,
        manifest_hash: &head.manifest_hash,
        key_epoch,
        key_epoch_num: next_key_epoch,
        key_epoch_id: next_key_epoch_id,
        parent_key_epoch_id: parent_ep_id,
        keyring: head.keyring.as_ref(),
        wraps: &head.wraps,
        history: &history,
    })?;

    let (mut next_path, mut next_keks) = if let Some(anc) = ancestors_override {
        ancestor_override_path_and_keks(anc)?
    } else {
        let (anc_path, anc_keks) = prev_leaf.ancestor_slices();
        (anc_path.to_vec(), anc_keks.to_vec())
    };
    next_path.push(head.manifest_bundle_json());
    next_keks.push(next_kek);

    Ok(replace_projection_path_and_keks(
        previous_projection,
        head.parent_id.as_deref(),
        next_path,
        next_keks,
    ))
}

/// Builds a signed `container.rekey` plan, optionally validating and sealing a
/// rebuilt `keyring_entries_override` against the verified signed lineage.
///
/// # Errors
/// Returns [`SyncError`] on access refusal, unreachable KEK, stale/tampered
/// keyring override, or signing/wrapping failure.
pub fn build_container_rekey_plan<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    input: &ContainerRotationPlanInput<'_>,
) -> Result<ContainerRotationPlan, SyncError> {
    let source = input.source();
    let leaf = read_projection_leaf_wire(source)?;
    input.assert_author_access(source, ContainerAccessLevel::Write)?;
    let unwrapped = input.unwrap_path(crypto, source, input.known_keks)?;
    let direct_grants = leaf.direct_grants_json();
    let principal_heads = leaf.merged_principal_heads(
        DirectGrantsWire::from_slice(&direct_grants),
        input.group_policies,
    );
    Rotation {
        input,
        leaf: &leaf,
        event: RotationEvent::Rekey,
        place: RotationPlace::unchanged(&leaf)?,
        unwrapped_keks: &unwrapped,
        direct_grants,
        principal_heads,
    }
    .plan(crypto, rng)
}

/// What gives the folder a new key.
#[derive(Clone, Copy)]
pub(super) enum RotationEvent<'a> {
    Rekey,
    Revoke {
        subject_type: &'a str,
        subject_id: &'a str,
    },
    Move,
}

impl RotationEvent<'_> {
    const fn event_type(self) -> &'static str {
        match self {
            Self::Rekey => "container.rekey",
            Self::Revoke { .. } => "container.revoke",
            Self::Move => "container.move",
        }
    }

    /// The access that the author has at least, as it was checked before.
    const fn effective_access_level(self) -> &'static str {
        match self {
            Self::Rekey => "write",
            Self::Revoke { .. } | Self::Move => "admin",
        }
    }
}

pub(super) struct MoveDestination<'a> {
    pub(super) leaf: &'a ProjectionLeaf<'a>,
    pub(super) projection: ContainerProjectionWire<'a>,
}

/// Where a rotation leaves the folder.
pub(super) struct RotationPlace<'a> {
    pub(super) parent_id: Option<&'a str>,
    pub(super) parent_manifest_hash: Option<&'a str>,
    pub(super) parent_target: Option<ParentTarget<'a>>,
    pub(super) destination: Option<MoveDestination<'a>>,
}

impl<'a> RotationPlace<'a> {
    /// The place that the folder in `leaf` has now.
    pub(super) fn unchanged(leaf: &ProjectionLeaf<'a>) -> Result<Self, SyncError> {
        Ok(Self {
            parent_id: leaf.parent_id,
            parent_manifest_hash: leaf.parent_manifest_hash()?,
            parent_target: leaf.parent_target()?,
            destination: None,
        })
    }
}

/// A rotation that its author may make, with the grants and group states that stay.
pub(super) struct Rotation<'a> {
    pub(super) input: &'a ContainerRotationPlanInput<'a>,
    pub(super) leaf: &'a ProjectionLeaf<'a>,
    pub(super) event: RotationEvent<'a>,
    pub(super) place: RotationPlace<'a>,
    pub(super) unwrapped_keks: &'a StringMap<Zeroizing<[u8; 32]>>,
    pub(super) direct_grants: Vec<Value>,
    pub(super) principal_heads: Vec<Value>,
}

impl Rotation<'_> {
    /// Mints the new key, signs the event and wraps the key for all who keep access.
    pub(super) fn plan<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
        mut self,
        crypto: &C,
        rng: &mut R,
    ) -> Result<ContainerRotationPlan, SyncError> {
        let (input, leaf) = (self.input, self.leaf);
        let rotated = mint_and_seal_rotated_kek(
            crypto,
            rng,
            input.source(),
            leaf,
            current_kek(self.unwrapped_keks, leaf)?,
            match self.event {
                RotationEvent::Rekey => input.keyring_entries_override,
                RotationEvent::Revoke { .. } | RotationEvent::Move => None,
            },
        )?;
        let user_heads = refresh_user_device_heads(
            leaf,
            DirectGrantsWire::from_slice(&self.direct_grants),
            &input.author.signer_user_id,
            input.user_targets,
            input.checkpoints,
        )?;
        let (direct_grants, principal_heads, user_heads) =
            sort_grants_and_heads(self.direct_grants, self.principal_heads, user_heads);
        (self.direct_grants, self.principal_heads) = (direct_grants, principal_heads);
        let change = FolderChange {
            leaf,
            destination: self.place.destination.as_ref().map(|dest| dest.leaf),
            event_type: self.event.event_type(),
            author: input.author,
            signed_at: input.signed_at,
        }
        .sign(
            rng,
            self.event_body(&rotated, user_heads.clone()),
            NextManifest {
                parent_id: self.place.parent_id,
                parent_manifest_hash: self.place.parent_manifest_hash.into(),
                key_epoch_id: &rotated.next_epoch_id,
                key_public_key: &rotated.next_public_key_b64,
                direct_grants: self.direct_grants.clone().into(),
                referenced_principal_heads: self.principal_heads.clone().into(),
                referenced_user_device_heads: user_heads.into(),
            },
        )?;
        let wraps = build_rotation_wraps(
            rng,
            &RotationWrapSpec {
                container_key_epoch_id: &rotated.next_epoch_id,
                manifest_hash: &change.derived.manifest_hash,
                next_kek: &rotated.next_kek,
                parent_target: self.place.parent_target.as_ref(),
                unwrapped_keks: self.unwrapped_keks,
                direct_grants: DirectGrantsWire::from_slice(&self.direct_grants),
                user_targets: input.user_targets,
                group_policies: input.group_policies,
                checkpoints: input.checkpoints,
            },
        )?;
        self.assemble(rotated, change, wraps)
    }

    fn event_body(&self, rotated: &RotatedKekArtifacts, user_heads: Vec<Value>) -> Value {
        let body = crate::json_obj! {
            "eventType": self.event.event_type(),
            "parentManifestHash": self.place.parent_manifest_hash,
            "containerKeyEpochId": &rotated.next_epoch_id,
            "containerKeyPublicKey": &rotated.next_public_key_b64,
            "keyringHash": &rotated.keyring_hash,
            "predecessorBridgeHash": &rotated.bridge_hash,
            "referencedUserDeviceHeads": user_heads,
        };
        let more = match self.event {
            RotationEvent::Rekey => crate::json_obj! {
                "referencedPrincipalHeads": &self.principal_heads,
            },
            RotationEvent::Revoke {
                subject_type,
                subject_id,
            } => crate::json_obj! {
                "subjectId": subject_id,
                "subjectType": subject_type,
            },
            // The group states stay as they are, so the event does not repeat them
            // (`deriveContainerMoveManifest` in `moveArtifacts.ts`).
            RotationEvent::Move => crate::json_obj! {
                "parentContainerId": self.place.parent_id,
            },
        };
        with_fields(body, more)
    }

    fn assemble(
        self,
        rotated: RotatedKekArtifacts,
        change: SignedFolderChange,
        wraps: RotationRecipientWraps,
    ) -> Result<ContainerRotationPlan, SyncError> {
        let (leaf, place) = (self.leaf, self.place);
        let destination = place.destination.as_ref().map(|dest| dest.leaf);
        let parent_target = place.parent_target.as_ref();
        let key_epoch = build_container_key_epoch_json(
            leaf.container_id,
            &rotated.next_epoch_id,
            rotated.next_key_epoch,
            &change.derived.manifest_hash,
            &change.signed.event_hash,
            parent_target.map(ParentTarget::key_epoch_id).transpose()?,
        );
        let mut request = crate::json_obj! {
            "body": &change.body,
            "event": &change.signed.event,
            "expectedManifestHash": &change.derived.manifest_hash,
            "keyEpoch": &key_epoch,
            "keyring": &rotated.keyring_json,
            "parentKekRef": wraps.parent_kek_ref,
            "predecessorBridge": rotated.bridge_json,
            "previousContainerPathRefs": leaf.path_refs()?,
            "previousManifestRef": leaf.manifest_ref()?,
            "principalPolicyRefs": leaf.collect_policy_refs(destination, self.input.group_policies, &[]),
            "userRecipientKeys": wraps.user_recipient_keys,
            "wraps": &wraps.wraps,
        };
        if let Some(destination) = destination {
            let path = crate::json_obj! {
                "destinationParentContainerPathRefs": destination.path_refs()?,
            };
            request = with_fields(request, path);
        }
        let access = self.event.effective_access_level();
        let head = ContainerMutationPlanHead {
            key_epoch: Some(key_epoch),
            keyring: Some(rotated.keyring_json),
            wraps: wraps.wraps,
            ..change.into_head(leaf, place.parent_id, access)
        };
        let writer_projection = speculative_projection_from_rotation_plan(
            self.input.source(),
            &head,
            rotated.next_key_epoch,
            &rotated.next_epoch_id,
            place.destination.as_ref().map(|dest| dest.projection),
        )?;
        Ok(ContainerRotationPlan {
            head,
            request,
            container_kek: rotated.next_kek,
            container_key_epoch: rotated.next_key_epoch,
            container_key_epoch_id: rotated.next_epoch_id,
            writer_projection,
        })
    }
}
