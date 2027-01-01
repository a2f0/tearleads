//! Container `rekey` plan builder, shared rotation assembly helper, and
//! speculative post-rotation writer-projection synthesis.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::enums::ContainerAccessLevel;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::crypto_kek_seal::ContainerKekKeyringEntryInput;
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
    read_projection_leaf_wire, sort_grants_and_heads,
};
use super::plan_kek_rotate::{
    RotatedKekArtifacts, RotationRecipientWraps, RotationWrapSpec, build_rotation_wraps,
    mint_and_seal_rotated_kek, refresh_principal_heads, refresh_user_device_heads_for_input,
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

impl fmt::Debug for ContainerRotationPlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerRotationPlan")
            .field("container_id", &self.head.container_id)
            .field("container_key_epoch", &self.container_key_epoch)
            .field("container_key_epoch_id", &self.container_key_epoch_id)
            .field("manifest_hash", &self.head.manifest_hash)
            .field("container_kek", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

/// Shared inputs for container rotation plan builders.
pub struct ContainerRotationPlanInput<'a> {
    /// Verified container writer projection to rotate.
    pub projection: &'a Value,
    /// Optional rebuilt predecessor keyring override (`rekey` only).
    pub keyring_entries_override: Option<&'a [ContainerKekKeyringEntryInput]>,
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

impl fmt::Debug for ContainerRotationPlanInput<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerRotationPlanInput")
            .field("author", &self.author)
            .field("has_override", &self.keyring_entries_override.is_some())
            .field("known_keks_count", &self.known_keks.len())
            .finish_non_exhaustive()
    }
}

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
    let proj_wire = ContainerProjectionWire::from_wire(input.projection);
    let leaf = read_projection_leaf_wire(proj_wire)?;
    assert_author_access(
        proj_wire,
        input.author,
        input.group_policies,
        ContainerAccessLevel::Write,
    )?;
    let unwrapped = unwrap_container_kek_path_for_mutation(
        crypto,
        proj_wire,
        input.caller_keys,
        input.known_keks,
    )?;
    let rotated = mint_and_seal_rotated_kek(
        crypto,
        rng,
        proj_wire,
        &leaf,
        current_kek(&unwrapped, &leaf)?,
        input.keyring_entries_override,
    )?;

    let grants_raw = leaf.direct_grants_json();
    let grants_wire = DirectGrantsWire::from_slice(&grants_raw);
    let principal_heads = refresh_principal_heads(&leaf, grants_wire, input.group_policies);
    let user_heads = refresh_user_device_heads_for_input(&leaf, grants_wire, input)?;
    let (direct_grants, referenced_principal_heads, referenced_user_device_heads) =
        sort_grants_and_heads(grants_raw, principal_heads, user_heads);
    let place = RotationPlace::unchanged(&leaf)?;
    let body = crate::json_obj! {
        "eventType": "container.rekey",
        "parentManifestHash": place.parent_manifest_hash,
        "containerKeyEpochId": &rotated.next_epoch_id,
        "containerKeyPublicKey": &rotated.next_public_key_b64,
        "keyringHash": &rotated.keyring_hash,
        "predecessorBridgeHash": &rotated.bridge_hash,
        "referencedPrincipalHeads": &referenced_principal_heads,
        "referencedUserDeviceHeads": &referenced_user_device_heads,
    };
    finalize_rotation_plan(
        rng,
        &RotationFinalizeInput {
            input,
            leaf: &leaf,
            event_type: "container.rekey",
            body,
            rotated,
            place,
            unwrapped_keks: &unwrapped,
            direct_grants,
            referenced_principal_heads,
            referenced_user_device_heads,
            effective_access_level: "write",
        },
    )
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

pub(super) struct RotationFinalizeInput<'a> {
    pub(super) input: &'a ContainerRotationPlanInput<'a>,
    pub(super) leaf: &'a ProjectionLeaf<'a>,
    pub(super) event_type: &'a str,
    pub(super) body: Value,
    pub(super) rotated: RotatedKekArtifacts,
    pub(super) place: RotationPlace<'a>,
    pub(super) unwrapped_keks: &'a StringMap<Zeroizing<[u8; 32]>>,
    pub(super) direct_grants: Vec<Value>,
    pub(super) referenced_principal_heads: Vec<Value>,
    pub(super) referenced_user_device_heads: Vec<Value>,
    pub(super) effective_access_level: &'a str,
}

pub(super) fn finalize_rotation_plan<R: RngPort + ?Sized>(
    rng: &mut R,
    spec: &RotationFinalizeInput<'_>,
) -> Result<ContainerRotationPlan, SyncError> {
    let dest_leaf = spec.place.destination.as_ref().map(|d| d.leaf);
    let change = FolderChange {
        leaf: spec.leaf,
        destination: dest_leaf,
        event_type: spec.event_type,
        author: spec.input.author,
        signed_at: spec.input.signed_at,
    }
    .sign(
        rng,
        spec.body.clone(),
        NextManifest {
            parent_id: spec.place.parent_id,
            parent_manifest_hash: spec.place.parent_manifest_hash.into(),
            key_epoch_id: &spec.rotated.next_epoch_id,
            key_public_key: &spec.rotated.next_public_key_b64,
            direct_grants: spec.direct_grants.clone().into(),
            referenced_principal_heads: spec.referenced_principal_heads.clone().into(),
            referenced_user_device_heads: spec.referenced_user_device_heads.clone().into(),
        },
    )?;
    let parent_ep_id = spec
        .place
        .parent_target
        .as_ref()
        .map(ParentTarget::key_epoch_id)
        .transpose()?;
    let key_epoch = build_container_key_epoch_json(
        spec.leaf.container_id,
        &spec.rotated.next_epoch_id,
        spec.rotated.next_key_epoch,
        &change.derived.manifest_hash,
        &change.signed.event_hash,
        parent_ep_id,
    );
    let wraps_out = build_rotation_wraps(
        rng,
        &RotationWrapSpec {
            container_key_epoch_id: &spec.rotated.next_epoch_id,
            manifest_hash: &change.derived.manifest_hash,
            next_kek: &spec.rotated.next_kek,
            parent_target: spec.place.parent_target.as_ref(),
            unwrapped_keks: spec.unwrapped_keks,
            direct_grants: DirectGrantsWire::from_slice(&spec.direct_grants),
            user_targets: spec.input.user_targets,
            group_policies: spec.input.group_policies,
            checkpoints: spec.input.checkpoints,
        },
    )?;
    build_rotation_plan_output(spec, change, key_epoch, wraps_out)
}

fn build_rotation_plan_output(
    spec: &RotationFinalizeInput<'_>,
    change: SignedFolderChange,
    key_epoch: Value,
    wraps_out: RotationRecipientWraps,
) -> Result<ContainerRotationPlan, SyncError> {
    let dest_leaf = spec.place.destination.as_ref().map(|d| d.leaf);
    let mut request = crate::json_obj! {
        "body": &spec.body,
        "event": &change.signed.event,
        "expectedManifestHash": &change.derived.manifest_hash,
        "keyEpoch": &key_epoch,
        "keyring": &spec.rotated.keyring_json,
        "parentKekRef": wraps_out.parent_kek_ref,
        "predecessorBridge": &spec.rotated.bridge_json,
        "previousContainerPathRefs": spec.leaf.path_refs()?,
        "previousManifestRef": spec.leaf.manifest_ref()?,
        "principalPolicyRefs": spec.leaf.collect_policy_refs(dest_leaf, spec.input.group_policies, &[]),
        "userRecipientKeys": wraps_out.user_recipient_keys,
        "wraps": &wraps_out.wraps,
    };
    if let (Some(dest), Some(obj)) = (dest_leaf, request.as_object_mut()) {
        obj.insert(
            "destinationParentContainerPathRefs".to_owned(),
            Value::Array(dest.path_refs()?),
        );
    }
    let head = ContainerMutationPlanHead {
        key_epoch: Some(key_epoch),
        keyring: Some(spec.rotated.keyring_json.clone()),
        wraps: wraps_out.wraps,
        ..change.into_head(spec.leaf, spec.place.parent_id, spec.effective_access_level)
    };
    let writer_projection = speculative_projection_from_rotation_plan(
        ContainerProjectionWire::from_wire(spec.input.projection),
        &head,
        spec.rotated.next_key_epoch,
        &spec.rotated.next_epoch_id,
        spec.place.destination.as_ref().map(|d| d.projection),
    )?;
    Ok(ContainerRotationPlan {
        head,
        request,
        container_kek: spec.rotated.next_kek.clone(),
        container_key_epoch: spec.rotated.next_key_epoch,
        container_key_epoch_id: spec.rotated.next_epoch_id.clone(),
        writer_projection,
    })
}
