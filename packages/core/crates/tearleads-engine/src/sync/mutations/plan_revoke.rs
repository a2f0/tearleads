//! Container `revoke` rotation plan builder (`revokeManifest.ts` parity).

use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::keying::enums::ContainerAccessLevel;

use super::super::SyncError;
use super::codec::plan_wire::DirectGrantsWire;
use super::plan_helpers::{
    read_projection_leaf_wire, sort_grants_and_heads, without_grants_of, without_group_head,
};
use super::plan_kek_rotate::{mint_and_seal_rotated_kek, refresh_user_device_heads_for_input};
use super::plan_rekey::{
    ContainerRotationPlan, ContainerRotationPlanInput, RotationFinalizeInput, RotationPlace,
    finalize_rotation_plan,
};
use super::plan_sign::{assert_author_access, current_kek};
use super::projection_verify::ContainerProjectionWire;
use super::wraps::unwrap_container_kek_path_for_mutation;

/// Builds a signed `container.revoke` rotation plan removing `(subject_type, subject_id)`.
///
/// # Errors
/// Returns [`SyncError`] if author lacks `Admin`, grant is absent, KEK is unreachable,
/// or signing/wrapping fails.
pub fn build_container_revoke_plan<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    input: &ContainerRotationPlanInput<'_>,
    subject_type: &str,
    subject_id: &str,
) -> Result<ContainerRotationPlan, SyncError> {
    let proj_wire = ContainerProjectionWire::from_wire(input.projection);
    let leaf = read_projection_leaf_wire(proj_wire)?;
    assert_author_access(
        proj_wire,
        input.author,
        input.group_policies,
        ContainerAccessLevel::Admin,
    )?;
    let prev_grants = leaf.direct_grants_json();
    let grants_before = prev_grants.len();
    let remaining_grants = without_grants_of(prev_grants, subject_type, subject_id);
    if remaining_grants.len() == grants_before {
        return Err(SyncError::Protocol(format!(
            "cannot revoke missing {subject_type} grant {subject_id} on container {}",
            leaf.container_id
        )));
    }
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
        None,
    )?;

    let mut principal_heads = leaf.referenced_principal_heads_json();
    if subject_type == "group" {
        principal_heads = without_group_head(principal_heads, subject_id);
    }
    let user_heads = refresh_user_device_heads_for_input(
        &leaf,
        DirectGrantsWire::from_slice(&remaining_grants),
        input,
    )?;
    let (direct_grants, referenced_principal_heads, referenced_user_device_heads) =
        sort_grants_and_heads(remaining_grants, principal_heads, user_heads);

    let place = RotationPlace::unchanged(&leaf)?;
    let body = crate::json_obj! {
        "eventType": "container.revoke",
        "parentManifestHash": place.parent_manifest_hash,
        "containerKeyEpochId": &rotated.next_epoch_id,
        "containerKeyPublicKey": &rotated.next_public_key_b64,
        "keyringHash": &rotated.keyring_hash,
        "predecessorBridgeHash": &rotated.bridge_hash,
        "referencedUserDeviceHeads": &referenced_user_device_heads,
        "subjectId": subject_id,
        "subjectType": subject_type,
    };
    finalize_rotation_plan(
        rng,
        &RotationFinalizeInput {
            input,
            leaf: &leaf,
            event_type: "container.revoke",
            body,
            rotated,
            place,
            unwrapped_keks: &unwrapped,
            direct_grants,
            referenced_principal_heads,
            referenced_user_device_heads,
            effective_access_level: "admin",
        },
    )
}
