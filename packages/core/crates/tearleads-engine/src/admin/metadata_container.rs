//! The container that an organization keeps its group names in.
//!
//! Its key seals the name of every custom group, so a server that could choose the
//! container, or answer with an old one, could choose who reads the next name.

use std::borrow::Cow;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::container_roles::list_folders_with_role;
use tearleads_core::keying::container::derive_organization_metadata_container_system_slot;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::group_commit::DirectoryGroups;
use crate::sync::folder_group_keys::groups_with_a_newer_key;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{ContainerMutationAuthor, query_single_container_projection};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::{Recipient, RecipientCheckpoints};
use crate::sync::step_projection_checkpoints::{
    accept_container_projection, container_projection_is_current,
};
use crate::sync::{SyncError, WriterKeyMap, warm_missing_projection_device_signers};

/// The signed state of the organization's metadata container in `projection`.
///
/// It is a root with the slot for group names, which the policy of Admins lists and
/// which Admins and Members alone open. The server might offer one that others read.
fn metadata_container_state<'a>(
    projection: &'a Value,
    directory: &DirectoryGroups,
) -> Result<&'a Value, SyncError> {
    let organization_id = directory.organization_id.as_str();
    let slot = derive_organization_metadata_container_system_slot(organization_id)?;
    let path = projection.get("path").and_then(Value::as_array);
    let state = match path.map(Vec::as_slice) {
        Some([container]) => {
            // Verification would take the history's version of the same state. The decoder of
            // the answer has only one per hash, but no name is sealed on that ground alone.
            let another = |bundle: &Value| {
                bundle.get("manifestHash") == container.get("manifestHash")
                    && bundle.get("state") != container.get("state")
            };
            let state = container.get("state");
            state.filter(|_| !earlier_states(projection).any(another))
        }
        _ => None,
    };
    let state = state.filter(|state| {
        let signed = |field| state.get(field).and_then(Value::as_str);
        signed("systemSlot") == Some(&*slot)
            && signed("organizationId") == Some(organization_id)
            && signed("containerId").is_some_and(|id| directory.admins_containers.contains(id))
    });
    let state = state.ok_or_else(|| {
        SyncError::protocol("group names are sealed only for the organization's metadata container")
    })?;
    let readers = [
        (&directory.admin_group_id, "admin"),
        (&directory.member_group_id, "read"),
    ]
    .map(|(id, level)| crate::json_obj! { "subjectType": "group", "subjectId": id, "accessLevel": level });
    let grants = state.get("directGrants").and_then(Value::as_array);
    if !grants.is_some_and(|g| g.len() == readers.len() && readers.iter().all(|r| g.contains(r))) {
        return Err(SyncError::protocol(
            "the organization's metadata container is not shared with Admins and Members alone",
        ));
    }
    Ok(state)
}

/// Asks the server for the organization's metadata container. The stored roles only say
/// which folders of Admins to ask for, and in which order. The caller still has to verify
/// what this returns, with [`current_metadata_container`].
///
/// # Errors
/// Returns why the first of them is not the container, or [`SyncError::Protocol`] if this
/// device knows of none.
pub fn find_metadata_container<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    directory: &DirectoryGroups,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let organization_id = &directory.organization_id;
    let slot = derive_organization_metadata_container_system_slot(organization_id)?;
    let mut refusal = None;
    for id in list_folders_with_role(storage, organization_id, &slot)? {
        if !directory.admins_containers.contains(&id) {
            continue;
        }
        let found = query_single_container_projection(storage, client, held, &id);
        let refused = match &found {
            Ok(found) => metadata_container_state(found, directory).err(),
            // The run goes on once the server has answered.
            Err(SyncError::Port(_)) => return found,
            Err(_) => None,
        };
        match (found, refused) {
            (Ok(found), None) => return Ok(found),
            (Err(err), _) | (_, Some(err)) => refusal = refusal.or(Some(err)),
        }
    }
    Err(refusal.unwrap_or_else(|| {
        SyncError::protocol("this device does not know the organization's metadata container yet")
    }))
}

fn earlier_states(projection: &Value) -> impl Iterator<Item = &Value> {
    let history = projection.pointer("/containerKeks/0/containerManifestHistory");
    history.and_then(Value::as_array).into_iter().flatten()
}

/// The change has to read the directory again, and starts over with that.
fn directory_is_stale(directory: &DirectoryGroups) -> SyncError {
    SyncError::RecipientBehind(Recipient::Organization(directory.organization_id.clone()))
}

/// Whether the container has the keys that Admins and Members have now.
///
/// Nothing has verified `projection` yet. That does no harm: its claims can only
/// have it refused, or have it or the directory read again.
fn has_current_group_keys(
    projection: &Value,
    directory: &DirectoryGroups,
) -> Result<bool, SyncError> {
    let state = metadata_container_state(projection, directory)?;
    let newer = groups_with_a_newer_key(state, &directory.policies)?;
    let cited = state.get("referencedPrincipalHeads");
    let cites_a_newer_state = |head: &Value| {
        let id = head.get("principalId").and_then(Value::as_str);
        let known = id.and_then(|id| directory.policies.get(id));
        let version = head.get("version").and_then(Value::as_u64);
        known.is_some_and(|group| version > Some(group.version))
    };
    let mut cited = cited.and_then(Value::as_array).into_iter().flatten();
    // A group has a new key only in a new state, so this covers its key as well.
    if cited.any(cites_a_newer_state) {
        return Err(directory_is_stale(directory));
    }
    Ok(newer.is_current())
}

/// Refuses a container whose current key somebody other than an admin signed for.
///
/// Whoever does knows the key. The states of the groups that he has to cite are
/// public, so citing the current ones does not show that he still is an admin. A
/// later state may give the same key to a new member and carry an admin's signature.
///
/// This reads signers and history that nothing has verified, and proves nothing by
/// itself: the server may have left a state out or changed one. Only
/// [`accept_container_projection`] refuses that, so nothing may be sealed for the
/// container before it has passed for the same `projection`.
fn assert_key_is_from_admins(
    projection: &Value,
    directory: &DirectoryGroups,
) -> Result<(), SyncError> {
    let admins = directory.policies.get(&directory.admin_group_id);
    let is_admin = |id: &str| admins.is_some_and(|g| g.member_user_ids.iter().any(|m| m == id));
    let key = |bundle: &Value| bundle.pointer("/state/containerKeyEpochId").cloned();
    let current = projection.pointer("/path/0");
    for bundle in earlier_states(projection).chain(current) {
        let signer = bundle.pointer("/event/event/signerUserId");
        if key(bundle) == current.and_then(key)
            && !signer.and_then(Value::as_str).is_some_and(is_admin)
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Unauthorized,
                "somebody who is not an admin chose the key that seals group names; \
                 removing a member from the organization replaces it",
            )));
        }
    }
    Ok(())
}

/// Verifies the organization's metadata container and returns it with the current
/// keys of Admins and Members. The caller may seal a name for it.
///
/// `projection` is what [`find_metadata_container`] was answered, which nothing has
/// verified. An earlier run of the change may have asked for it, and somebody may have
/// left since then without the server being at fault. So this asks once more and judges
/// only that answer.
///
/// # Errors
/// Returns [`SyncError::RecipientBehind`] if `directory` is older than what this
/// device or the container knows of it, and another [`SyncError`] if the container
/// cannot be read or is refused.
#[allow(clippy::too_many_arguments)]
pub fn current_metadata_container<'p, S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    projection: &'p Value,
    directory: &DirectoryGroups,
    author: &ContainerMutationAuthor,
    signers: &mut WriterKeyMap,
    now_iso: &str,
) -> Result<
    (
        Cow<'p, Value>,
        crate::sync::executor::SignedAccessSideEffects,
    ),
    SyncError,
>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let checkpoints = RecipientCheckpoints::load(storage)?;
    for id in [&directory.admin_group_id, &directory.member_group_id] {
        let group = directory.policies.get(id);
        if group.is_none_or(|group| checkpoints.check_group(group).is_err()) {
            return Err(directory_is_stale(directory));
        }
    }
    let mut container = Cow::Borrowed(projection);
    if !has_current_group_keys(&container, directory)?
        || !container_projection_is_current(storage, &container)?
    {
        let state = metadata_container_state(&container, directory)?;
        let id = state.get("containerId").and_then(Value::as_str);
        let fresh =
            query_single_container_projection(storage, client, held, id.unwrap_or_default())?;
        container = Cow::Owned(fresh);
        if !has_current_group_keys(&container, directory)? {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Rollback,
                "the organization's metadata container has a key from before someone left",
            )));
        }
    }
    assert_key_is_from_admins(&container, directory)?;
    warm_missing_projection_device_signers(
        storage,
        client,
        &[&container],
        Some(&directory.administrators),
        signers,
        now_iso,
    )?;
    let policies = &directory.policies;
    let signed_access =
        accept_container_projection(storage, &container, author, signers, policies, now_iso)?;
    Ok((container, signed_access))
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tearleads_core::canonical::{StringMap, StringSet};

    use super::*;

    /// Whoever checks the signatures takes the state from the history, and the name would be
    /// sealed for the one in the path.
    #[test]
    fn two_versions_of_one_state_are_refused() {
        let [org, admins, members, folder] = ["org-1", "admins", "members", "folder-1"];
        let mut admins_containers = StringSet::new();
        admins_containers.extend([folder.to_owned()]);
        let directory = DirectoryGroups {
            organization_id: org.to_owned(),
            admin_group_id: admins.to_owned(),
            member_group_id: members.to_owned(),
            policies: StringMap::new(),
            administrators: StringSet::new(),
            admins_containers,
        };
        let slot = derive_organization_metadata_container_system_slot(org).unwrap();
        let state = |epoch: u64| {
            json!({
                "containerId": folder,
                "organizationId": org,
                "systemSlot": &*slot,
                "epoch": epoch,
                "directGrants": [
                    { "subjectType": "group", "subjectId": admins, "accessLevel": "admin" },
                    { "subjectType": "group", "subjectId": members, "accessLevel": "read" },
                ],
            })
        };
        let answer = |earlier: Value| {
            json!({
                "path": [{ "manifestHash": "h2", "state": state(2) }],
                "containerKeks": [{ "containerManifestHistory": [earlier] }],
            })
        };
        for (hash, epoch, is_taken) in [("h1", 1, true), ("h2", 2, true), ("h2", 1, false)] {
            let answer = answer(json!({ "manifestHash": hash, "state": state(epoch) }));
            let taken = metadata_container_state(&answer, &directory).is_ok();
            assert_eq!(taken, is_taken, "{hash} {epoch}");
        }
    }
}
