//! Container `move` (with replay adoption) and `recite` plan builders
//! (`moveArtifacts.ts` and `recitePlan.ts` parity).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::enums::ContainerAccessLevel;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::SyncError;
use super::author::{ContainerMutationAuthor, GroupPrincipalPolicyRef};
use super::plan_helpers::{ProjectionLeaf, read_projection_leaf_wire};
use super::plan_rekey::{
    ContainerRotationPlan, ContainerRotationPlanInput, MoveDestination, Rotation, RotationEvent,
    RotationPlace,
};
use super::plan_sign::{FolderChange, NextManifest, assert_author_access};
use super::projection_verify::ContainerProjectionWire;
use super::wire_types::{
    ContainerMutationPlanHead, MAX_CONTAINER_PATH_LENGTH, MAX_CONTAINER_RECITATION_EPOCH,
};

/// Replay result when a move has already been committed under the destination parent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppliedContainerMove {
    /// Container ID.
    pub container_id: String,
    /// Destination parent container ID.
    pub destination_parent_id: String,
    /// Committed manifest epoch already observed on the server.
    pub manifest_epoch: u64,
    /// Committed manifest hash already observed on the server.
    pub manifest_hash: String,
}

/// Outcome of [`build_container_move_plan`].
#[derive(Debug)]
pub enum MovePlanOutcome {
    /// Container is already under the requested destination parent (replay adoption).
    AlreadyApplied(AppliedContainerMove),
    /// Fresh move rotation plan ready for submission.
    Plan(Box<ContainerRotationPlan>),
}

/// Authored container re-citation plan ready for `POST /containers/{id}/recite`.
#[derive(Debug, Clone)]
pub struct ContainerRecitePlan {
    /// Plan head for ack correlation and conditional SQLite persistence.
    pub head: ContainerMutationPlanHead,
    /// Complete `ContainerReciteRequest` JSON.
    pub request: Value,
    /// Expected `(organization_id, container_id, epoch, manifest_hash)` pins along
    /// the path that must still match locally when persisting the recitation ack.
    pub expected_path_pins: Vec<(String, String, u64, String)>,
}

/// Builds a signed `container.move` plan (or returns [`MovePlanOutcome::AlreadyApplied`]
/// when `adopt_applied_move` is `true` and the container already sits under `dest_projection`).
///
/// # Errors
/// Returns [`SyncError::ContainerPathTooDeep`] if depth limit would be exceeded,
/// [`SyncError::ContainerMoveCycle`] on a move into the folder itself,
/// [`SyncError::Keying`] on root/system/cross-org move, or [`SyncError`] on
/// access/unwrap/signing failure.
pub(crate) fn build_container_move_plan<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    input: &ContainerRotationPlanInput<'_>,
    dest_projection: ContainerProjectionWire<'_>,
    adopt_applied_move: bool,
) -> Result<MovePlanOutcome, SyncError> {
    let source = input.source();
    let leaf = read_projection_leaf_wire(source)?;
    let dest = read_projection_leaf_wire(dest_projection)?;
    if adopt_applied_move && leaf.parent_id == Some(dest.container_id) {
        return Ok(MovePlanOutcome::AlreadyApplied(AppliedContainerMove {
            container_id: leaf.container_id.to_owned(),
            destination_parent_id: dest.container_id.to_owned(),
            manifest_epoch: leaf.epoch,
            manifest_hash: leaf.manifest_hash.to_owned(),
        }));
    }
    validate_move_invariants(&leaf, &dest)?;
    input.assert_author_access(source, ContainerAccessLevel::Admin)?;
    input.assert_author_access(dest_projection, ContainerAccessLevel::Write)?;
    let unwrapped = input.unwrap_path(crypto, source, input.known_keks)?;
    let unwrapped = input.unwrap_path(crypto, dest_projection, &unwrapped)?;
    let plan = Rotation {
        input,
        leaf: &leaf,
        event: RotationEvent::Move,
        place: RotationPlace {
            parent_id: Some(dest.container_id),
            parent_manifest_hash: Some(dest.manifest_hash),
            parent_target: Some(dest.as_parent()?),
            destination: Some(MoveDestination {
                leaf: &dest,
                projection: dest_projection,
            }),
        },
        unwrapped_keks: &unwrapped,
        direct_grants: leaf.direct_grants_json(),
        principal_heads: leaf.referenced_principal_heads_json(),
    }
    .plan(crypto, rng)?;
    Ok(MovePlanOutcome::Plan(Box::new(plan)))
}

/// Builds a signed `container.recite` plan keeping the current KEK epoch and
/// re-signing the container's path citations under the author's current key.
///
/// # Errors
/// Returns [`SyncError::Keying`] if the recitation epoch budget (`512`) is exhausted,
/// [`SyncError::ContainerAuthorAccess`] if author lacks `Admin`, or [`SyncError`] on
/// signing failure.
pub(super) fn build_container_recite_plan<R: RngPort + ?Sized>(
    rng: &mut R,
    projection: ContainerProjectionWire<'_>,
    author: &ContainerMutationAuthor,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    signed_at: &str,
) -> Result<ContainerRecitePlan, SyncError> {
    let leaf = read_projection_leaf_wire(projection)?;
    if leaf.epoch >= u64::from(MAX_CONTAINER_RECITATION_EPOCH) {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "Container re-citation history budget is exhausted",
        )));
    }
    assert_author_access(
        projection,
        author,
        group_policies,
        ContainerAccessLevel::Admin,
    )?;
    let body = crate::json_obj! {
        "eventType": "container.recite",
        "containerKeyEpochId": leaf.key_epoch_id,
        "containerKeyPublicKey": leaf.key_public_key,
    };
    let change = FolderChange {
        leaf: &leaf,
        destination: None,
        event_type: "container.recite",
        author,
        signed_at,
    }
    .sign(
        rng,
        body,
        NextManifest {
            parent_id: leaf.parent_id,
            parent_manifest_hash: leaf.parent_manifest_hash_json(),
            key_epoch_id: leaf.key_epoch_id,
            key_public_key: leaf.key_public_key,
            direct_grants: leaf.state_field_or_empty_array("directGrants"),
            referenced_principal_heads: leaf.state_field_or_empty_array("referencedPrincipalHeads"),
            referenced_user_device_heads: leaf
                .state_field_or_empty_array("referencedUserDeviceHeads"),
        },
    )?;
    let request = crate::json_obj! {
        "body": &change.body,
        "event": &change.signed.event,
        "expectedManifestHash": &change.derived.manifest_hash,
        "previousContainerPathRefs": leaf.path_refs()?,
        "previousManifestRef": leaf.manifest_ref()?,
        "principalPolicyRefs": leaf.collect_policy_refs(None, group_policies, &[]),
    };
    let expected_path_pins = leaf.collect_path_pins()?;
    Ok(ContainerRecitePlan {
        head: change.into_head(&leaf, leaf.parent_id, "admin"),
        request,
        expected_path_pins,
    })
}

/// Refuses to move a root or system folder, and any folder into itself or a
/// folder inside it.
pub(super) fn assert_move_is_possible(
    leaf: &ProjectionLeaf<'_>,
    dest: &ProjectionLeaf<'_>,
) -> Result<(), SyncError> {
    if leaf.parent_id.is_none() || leaf.system_slot.is_some() {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "root and system containers cannot move",
        )));
    }
    if dest.path_contains_container(leaf.container_id) {
        return Err(SyncError::ContainerMoveCycle);
    }
    Ok(())
}

fn validate_move_invariants(
    leaf: &ProjectionLeaf<'_>,
    dest: &ProjectionLeaf<'_>,
) -> Result<(), SyncError> {
    assert_move_is_possible(leaf, dest)?;
    if dest.path_len() >= MAX_CONTAINER_PATH_LENGTH {
        return Err(SyncError::ContainerPathTooDeep);
    }
    if leaf.organization_id != dest.organization_id {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::ObjectMismatch,
            "container.move destination parent must belong to the same organization",
        )));
    }
    Ok(())
}
