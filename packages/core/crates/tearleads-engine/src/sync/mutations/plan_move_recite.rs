//! Container `move` (with replay adoption) and `recite` plan builders
//! (`moveArtifacts.ts` and `recitePlan.ts` parity).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::keying::enums::ContainerAccessLevel;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::SyncError;
use super::super::document_write::random_uuid_v4;
use super::ack_verify::req_str;
use super::author::{
    AccessEventSignInput, ContainerMutationAuthor, GroupPrincipalPolicyRef,
    derive_container_manifest_from_state, sign_access_event,
};
use super::plan_helpers::{
    collect_policy_refs_for_paths, manifest_ref_from_bundle, path_refs_from_bundles,
    read_projection_leaf, sort_grants_and_heads, unique_sorted_path_hashes,
};
use super::plan_kek_rotate::{mint_and_seal_rotated_kek, refresh_user_device_heads_for_input};
use super::plan_rekey::{
    ContainerRotationPlan, ContainerRotationPlanInput, RotationFinalizeInput,
    finalize_rotation_plan,
};
use super::wire_types::{
    ContainerMutationPlanHead, MAX_CONTAINER_PATH_LENGTH, MAX_CONTAINER_RECITATION_EPOCH,
};
use super::wraps::{assert_author_access_on_projection, unwrap_container_kek_path_for_mutation};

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
    dest_projection: &Value,
    adopt_applied_move: bool,
) -> Result<MovePlanOutcome, SyncError> {
    let leaf = read_projection_leaf(input.projection)?;
    let dest = read_projection_leaf(dest_projection)?;
    if adopt_applied_move && leaf.parent_id == Some(dest.container_id) {
        return Ok(MovePlanOutcome::AlreadyApplied(AppliedContainerMove {
            container_id: leaf.container_id.to_owned(),
            destination_parent_id: dest.container_id.to_owned(),
            manifest_epoch: leaf.epoch,
            manifest_hash: leaf.manifest_hash.to_owned(),
        }));
    }
    validate_move_invariants(&leaf, &dest)?;
    let all_policies: Vec<GroupPrincipalPolicyRef> =
        input.group_policies.values().cloned().collect();
    assert_author_access_on_projection(
        input.projection,
        &input.author.signer_user_id,
        &input.author.organization_id,
        ContainerAccessLevel::Admin,
        &all_policies,
    )?;
    assert_author_access_on_projection(
        dest_projection,
        &input.author.signer_user_id,
        &input.author.organization_id,
        ContainerAccessLevel::Write,
        &all_policies,
    )?;
    let unwrapped = unwrap_container_kek_path_for_mutation(
        crypto,
        input.projection,
        input.caller_keys,
        input.known_keks,
    )?;
    let unwrapped_all = unwrap_container_kek_path_for_mutation(
        crypto,
        dest_projection,
        input.caller_keys,
        &unwrapped,
    )?;
    let pred_kek = unwrapped_all.get(leaf.key_epoch_id).ok_or_else(|| {
        SyncError::ContainerKekTargetUnreachable {
            container_id: leaf.container_id.to_owned(),
        }
    })?;
    let rotated = mint_and_seal_rotated_kek(crypto, rng, input.projection, &leaf, pred_kek, None)?;

    let prev_grants = leaf
        .state
        .get("directGrants")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    // `container.move` preserves `referencedPrincipalHeads` unchanged (matching
    // `deriveContainerMoveManifest` in `moveArtifacts.ts`, which only updates
    // `referencedUserDeviceHeads` in the move event body).
    let principal_heads = leaf
        .state
        .get("referencedPrincipalHeads")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let user_heads = refresh_user_device_heads_for_input(leaf.state, &prev_grants, input)?;
    let (direct_grants, referenced_principal_heads, referenced_user_device_heads) =
        sort_grants_and_heads(prev_grants, principal_heads, user_heads);

    let body = crate::json_obj! {
        "eventType": "container.move",
        "parentContainerId": dest.container_id,
        "parentManifestHash": dest.manifest_hash,
        "containerKeyEpochId": &rotated.next_epoch_id,
        "containerKeyPublicKey": &rotated.next_public_key_b64,
        "keyringHash": &rotated.keyring_hash,
        "predecessorBridgeHash": &rotated.bridge_hash,
        "referencedUserDeviceHeads": &referenced_user_device_heads,
    };
    let plan = finalize_rotation_plan(
        rng,
        &RotationFinalizeInput {
            input,
            leaf: &leaf,
            event_type: "container.move",
            body,
            rotated,
            new_parent_id: Some(dest.container_id),
            new_parent_manifest_hash: Some(dest.manifest_hash),
            parent_target: Some(dest.as_parent()?),
            unwrapped_keks: &unwrapped_all,
            dest_projection: Some(dest_projection),
            direct_grants,
            referenced_principal_heads,
            referenced_user_device_heads,
            effective_access_level: "admin",
        },
    )?;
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
    projection: &Value,
    author: &ContainerMutationAuthor,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    signed_at: &str,
) -> Result<ContainerRecitePlan, SyncError> {
    let leaf = read_projection_leaf(projection)?;
    if leaf.epoch >= u64::from(MAX_CONTAINER_RECITATION_EPOCH) {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "Container re-citation history budget is exhausted",
        )));
    }
    let all_policies: Vec<GroupPrincipalPolicyRef> = group_policies.values().cloned().collect();
    assert_author_access_on_projection(
        projection,
        &author.signer_user_id,
        &author.organization_id,
        ContainerAccessLevel::Admin,
        &all_policies,
    )?;
    let body = crate::json_obj! {
        "eventType": "container.recite",
        "containerKeyEpochId": leaf.key_epoch_id,
        "containerKeyPublicKey": leaf.key_public_key,
    };
    let dep_hashes = unique_sorted_path_hashes(&[leaf.path])?;
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: leaf.container_id,
            organization_id: leaf.organization_id,
            event_type: "container.recite",
            previous_manifest_hash: Some(leaf.manifest_hash),
            dependency_manifest_hashes: &dep_hashes,
            body: &body,
            event_id: &event_id,
            signed_at,
        },
        author,
    )?;
    let next_epoch = leaf
        .epoch
        .checked_add(1)
        .ok_or_else(|| SyncError::protocol("manifest epoch overflow"))?;
    let derived = derive_container_manifest_from_state(&crate::json_obj! {
        "version": 1,
        "containerId": leaf.container_id,
        "organizationId": leaf.organization_id,
        "epoch": next_epoch,
        "previousManifestHash": leaf.manifest_hash,
        "eventHash": &signed.event_hash,
        "parentContainerId": leaf.parent_id,
        "parentManifestHash": leaf.state.get("parentManifestHash").cloned().unwrap_or(Value::Null),
        "metadataDocumentId": leaf.metadata_document_id,
        "systemSlot": leaf.system_slot,
        "containerKeyEpochId": leaf.key_epoch_id,
        "containerKeyPublicKey": leaf.key_public_key,
        "directGrants": leaf.state.get("directGrants").cloned().unwrap_or_else(|| crate::json_arr![]),
        "referencedPrincipalHeads": leaf.state.get("referencedPrincipalHeads").cloned().unwrap_or_else(|| crate::json_arr![]),
        "referencedUserDeviceHeads": leaf.state.get("referencedUserDeviceHeads").cloned().unwrap_or_else(|| crate::json_arr![]),
    })?;
    let request = crate::json_obj! {
        "body": &body,
        "event": &signed.event,
        "expectedManifestHash": &derived.manifest_hash,
        "previousContainerPathRefs": path_refs_from_bundles(leaf.path)?,
        "previousManifestRef": manifest_ref_from_bundle(leaf.manifest_bundle)?,
        "principalPolicyRefs": collect_policy_refs_for_paths(&[leaf.path], group_policies, &[]),
    };
    let expected_path_pins = collect_path_pins(leaf.path)?;
    let head = ContainerMutationPlanHead {
        container_id: leaf.container_id.to_owned(),
        organization_id: leaf.organization_id.to_owned(),
        parent_id: leaf.parent_id.map(str::to_owned),
        metadata_document_id: leaf.metadata_document_id.to_owned(),
        system_slot: leaf.system_slot.map(str::to_owned),
        epoch: next_epoch,
        event_hash: signed.event_hash,
        manifest_hash: derived.manifest_hash,
        body,
        event: signed.event,
        manifest: derived.manifest,
        state: derived.state,
        key_epoch: None,
        keyring: None,
        previous_keyring: None,
        wraps: Vec::new(),
        effective_access_level: "admin".to_owned(),
    };
    Ok(ContainerRecitePlan {
        head,
        request,
        expected_path_pins,
    })
}

/// Refuses to move a root or system folder, and any folder into itself or a
/// folder inside it.
pub(super) fn assert_move_is_possible(
    leaf: &super::plan_helpers::ProjectionLeaf<'_>,
    dest: &super::plan_helpers::ProjectionLeaf<'_>,
) -> Result<(), SyncError> {
    if leaf.parent_id.is_none() || leaf.system_slot.is_some() {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "root and system containers cannot move",
        )));
    }
    let is_inside = dest.path.iter().any(|b| {
        b.get("state")
            .and_then(|s| s.get("containerId"))
            .and_then(Value::as_str)
            == Some(leaf.container_id)
    });
    if is_inside {
        return Err(SyncError::ContainerMoveCycle);
    }
    Ok(())
}

fn validate_move_invariants(
    leaf: &super::plan_helpers::ProjectionLeaf<'_>,
    dest: &super::plan_helpers::ProjectionLeaf<'_>,
) -> Result<(), SyncError> {
    assert_move_is_possible(leaf, dest)?;
    if dest.path.len() >= MAX_CONTAINER_PATH_LENGTH {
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

fn collect_path_pins(path: &[Value]) -> Result<Vec<(String, String, u64, String)>, SyncError> {
    let mut pins = Vec::with_capacity(path.len());
    for bundle in path {
        let st = bundle
            .get("state")
            .ok_or_else(|| SyncError::protocol("path bundle missing state"))?;
        let cid = req_str(st, "containerId", "path pin")?.to_owned();
        let oid = req_str(st, "organizationId", "path pin")?.to_owned();
        let ep = st
            .get("epoch")
            .and_then(Value::as_u64)
            .ok_or_else(|| SyncError::protocol("path pin missing epoch"))?;
        let mh = req_str(bundle, "manifestHash", "path pin")?.to_owned();
        pins.push((oid, cid, ep, mh));
    }
    Ok(pins)
}
