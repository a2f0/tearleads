//! Signs the deletion of a folder (`container.delete`).

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::enums::ContainerAccessLevel;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::SyncError;
use super::super::document_write::random_uuid_v4;
use super::ack_verify::req_str;
use super::author::{
    AccessEventSignInput, ContainerMutationAuthor, GroupPrincipalPolicyRef, sign_access_event,
};
use super::plan_helpers::{read_projection_leaf, unique_sorted_path_hashes};
use super::wraps::assert_author_access_on_projection;

/// Builds the `ContainerDeleteRequest` for the last folder of the verified
/// `projection`. It names the whole path, so it deletes the folder in this place
/// and in no other.
///
/// Returns `None` if the folder no longer lies in `required_ancestor_id`. Whoever
/// asked for the deletion saw it there, and nothing is signed for another place.
///
/// # Errors
/// Returns [`SyncError::Keying`] for a root or system folder,
/// [`SyncError::ContainerAuthorAccess`] if the author is not an admin of the folder,
/// or another [`SyncError`] if signing fails.
pub(super) fn build_container_delete_request<R: RngPort + ?Sized>(
    rng: &mut R,
    projection: &Value,
    required_ancestor_id: Option<&str>,
    author: &ContainerMutationAuthor,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    signed_at: &str,
) -> Result<Option<Value>, SyncError> {
    let leaf = read_projection_leaf(projection)?;
    if leaf.parent_id.is_none() || leaf.system_slot.is_some() {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidDomain,
            "root and system containers cannot be deleted",
        )));
    }
    if let Some(ancestor) = required_ancestor_id {
        let is_ancestor = |bundle: &Value| {
            bundle.pointer("/state/containerId").and_then(Value::as_str) == Some(ancestor)
        };
        if !leaf.path.iter().any(is_ancestor) {
            return Ok(None);
        }
    }
    let policies: Vec<GroupPrincipalPolicyRef> = group_policies.values().cloned().collect();
    assert_author_access_on_projection(
        projection,
        &author.signer_user_id,
        &author.organization_id,
        ContainerAccessLevel::Admin,
        &policies,
    )?;
    let path_hashes = leaf
        .path
        .iter()
        .map(|bundle| req_str(bundle, "manifestHash", "path bundle"))
        .collect::<Result<Vec<&str>, SyncError>>()?;
    let body = crate::json_obj! {
        "authorizingContainerManifestHashes": Value::from(path_hashes),
        "eventType": "container.delete",
    };
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: leaf.container_id,
            organization_id: leaf.organization_id,
            event_type: "container.delete",
            previous_manifest_hash: Some(leaf.manifest_hash),
            dependency_manifest_hashes: &unique_sorted_path_hashes(&[leaf.path])?,
            body: &body,
            event_id: &event_id,
            signed_at,
        },
        author,
    )?;
    Ok(Some(crate::json_obj! {
        "body": body,
        "event": signed.event,
    }))
}
