//! Container `revoke` rotation plan builder (`revokeManifest.ts` parity).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::keying::enums::ContainerAccessLevel;

use super::super::SyncError;
use super::author::GroupPrincipalPolicyRef;
use super::codec::plan_wire::DirectGrantsWire;
use super::plan_helpers::{read_projection_leaf_wire, sort_grants_and_heads};
use super::plan_kek_rotate::{mint_and_seal_rotated_kek, refresh_user_device_heads_for_input};
use super::plan_rekey::{
    ContainerRotationPlan, ContainerRotationPlanInput, RotationFinalizeInput,
    finalize_rotation_plan,
};
use super::projection_verify::ContainerProjectionWire;
use super::wraps::{assert_author_access_on_projection, unwrap_container_kek_path_for_mutation};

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
    let all_policies: Vec<GroupPrincipalPolicyRef> =
        input.group_policies.values().cloned().collect();
    assert_author_access_on_projection(
        input.projection,
        &input.author.signer_user_id,
        &input.author.organization_id,
        ContainerAccessLevel::Admin,
        &all_policies,
    )?;
    let prev_grants = leaf.direct_grants_json();
    let has_grant = prev_grants.iter().any(|g| {
        g.get("subjectType").and_then(Value::as_str) == Some(subject_type)
            && g.get("subjectId").and_then(Value::as_str) == Some(subject_id)
    });
    if !has_grant {
        return Err(SyncError::Protocol(format!(
            "cannot revoke missing {subject_type} grant {subject_id} on container {}",
            leaf.container_id
        )));
    }
    let unwrapped = unwrap_container_kek_path_for_mutation(
        crypto,
        input.projection,
        input.caller_keys,
        input.known_keks,
    )?;
    let pred_kek = unwrapped.get(leaf.key_epoch_id).ok_or_else(|| {
        SyncError::ContainerKekTargetUnreachable {
            container_id: leaf.container_id.to_owned(),
        }
    })?;
    let rotated = mint_and_seal_rotated_kek(crypto, rng, proj_wire, &leaf, pred_kek, None)?;

    let remaining_grants: Vec<Value> = prev_grants
        .into_iter()
        .filter(|g| {
            !(g.get("subjectType").and_then(Value::as_str) == Some(subject_type)
                && g.get("subjectId").and_then(Value::as_str) == Some(subject_id))
        })
        .collect();
    let principal_heads: Vec<Value> = leaf
        .referenced_principal_heads_json()
        .into_iter()
        .filter(|h| {
            !(subject_type == "group"
                && h.get("principalType").and_then(Value::as_str) == Some("group")
                && h.get("principalId").and_then(Value::as_str) == Some(subject_id))
        })
        .collect();
    let user_heads = refresh_user_device_heads_for_input(
        &leaf,
        DirectGrantsWire::from_slice(&remaining_grants),
        input,
    )?;
    let (direct_grants, referenced_principal_heads, referenced_user_device_heads) =
        sort_grants_and_heads(remaining_grants, principal_heads, user_heads);

    let parent_manifest_hash = leaf.parent_manifest_hash()?;
    let body = crate::json_obj! {
        "eventType": "container.revoke",
        "parentManifestHash": parent_manifest_hash,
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
            new_parent_id: leaf.parent_id,
            new_parent_manifest_hash: parent_manifest_hash,
            parent_target: leaf.parent_target()?,
            unwrapped_keks: &unwrapped,
            dest_leaf: None,
            dest_projection: None,
            direct_grants,
            referenced_principal_heads,
            referenced_user_device_heads,
            effective_access_level: "admin",
        },
    )
}
