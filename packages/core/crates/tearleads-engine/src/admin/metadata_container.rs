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
use crate::sync::folder_group_keys::groups_with_a_newer_key_in_state;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{ContainerMutationAuthor, query_single_container_projection};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::{Recipient, RecipientCheckpoints};
use crate::sync::step_projection_checkpoints::{
    accept_container_projection, container_projection_is_current,
};
use crate::sync::{
    ProjectionWireSlice, SyncError, WriterKeyMap, warm_missing_projection_device_signers,
};

/// Unverified metadata container projection returned by [`find_metadata_container`].
///
/// Must pass [`current_metadata_container`] before any group name is sealed under it.
#[derive(Debug, Clone)]
#[repr(transparent)]
pub struct CandidateMetadataContainer(Value);

/// Cryptographically verified, current metadata container projection returned by
/// [`current_metadata_container`]. Only this type may seal custom group names.
#[derive(Debug, Clone)]
#[repr(transparent)]
pub struct VerifiedMetadataContainer(Value);

impl VerifiedMetadataContainer {
    /// Exposes the verified projection JSON for KEK unwrapping and key extraction.
    #[must_use]
    pub const fn as_value(&self) -> &Value {
        &self.0
    }

    #[cfg(test)]
    pub(crate) const fn from_test_value(value: Value) -> Self {
        Self(value)
    }
}

/// Caller context required to verify a [`CandidateMetadataContainer`].
#[derive(Debug, Clone, Copy)]
pub struct MetadataContainerVerifyContext<'a> {
    /// Verified directory group policies for the organization.
    pub directory: &'a DirectoryGroups,
    /// Authenticated caller signing/actor context.
    pub author: &'a ContainerMutationAuthor,
    /// Current UTC ISO-8601 timestamp.
    pub now_iso: &'a str,
}

impl CandidateMetadataContainer {
    fn earlier_states(&self) -> impl Iterator<Item = &Value> {
        let history = self.0.pointer("/containerKeks/0/containerManifestHistory");
        history.and_then(Value::as_array).into_iter().flatten()
    }

    /// The signed state of the organization's metadata container in `self`.
    ///
    /// It is a root with the slot for group names, which the policy of Admins lists and
    /// which Admins and Members alone open. The server might offer one that others read.
    fn metadata_container_state(&self, directory: &DirectoryGroups) -> Result<&Value, SyncError> {
        let organization_id = directory.organization_id.as_str();
        let slot = derive_organization_metadata_container_system_slot(organization_id)?;
        let path = self.0.get("path").and_then(Value::as_array);
        let state = match path.map(Vec::as_slice) {
            Some([container]) => {
                // Verification would take the history's version of the same state. The decoder of
                // the answer has only one per hash, but no name is sealed on that ground alone.
                let another = |bundle: &Value| {
                    bundle.get("manifestHash") == container.get("manifestHash")
                        && bundle.get("state") != container.get("state")
                };
                let state = container.get("state");
                state.filter(|_| !self.earlier_states().any(another))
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
            SyncError::protocol(
                "group names are sealed only for the organization's metadata container",
            )
        })?;
        let readers = [
            (&directory.admin_group_id, "admin"),
            (&directory.member_group_id, "read"),
        ]
        .map(|(id, level)| {
            crate::json_obj! { "subjectType": "group", "subjectId": id, "accessLevel": level }
        });
        let grants = state.get("directGrants").and_then(Value::as_array);
        if !grants
            .is_some_and(|g| g.len() == readers.len() && readers.iter().all(|r| g.contains(r)))
        {
            return Err(SyncError::protocol(
                "the organization's metadata container is not shared with Admins and Members alone",
            ));
        }
        Ok(state)
    }

    /// Whether the container has the keys that Admins and Members have now.
    ///
    /// Nothing has verified `self` yet. That does no harm: its claims can only
    /// have it refused, or have it or the directory read again.
    fn has_current_group_keys(&self, directory: &DirectoryGroups) -> Result<bool, SyncError> {
        let state = self.metadata_container_state(directory)?;
        let newer = groups_with_a_newer_key_in_state(state, &directory.policies)?;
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
    /// container before it has passed for the same projection.
    fn assert_key_is_from_admins(&self, directory: &DirectoryGroups) -> Result<(), SyncError> {
        let admins = directory.policies.get(&directory.admin_group_id);
        let is_admin = |id: &str| admins.is_some_and(|g| g.member_user_ids.iter().any(|m| m == id));
        let key = |bundle: &Value| bundle.pointer("/state/containerKeyEpochId").cloned();
        let current = self.0.pointer("/path/0");
        for bundle in self.earlier_states().chain(current) {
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
) -> Result<CandidateMetadataContainer, SyncError>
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
        let found = query_single_container_projection(storage, client, held, &id)
            .map(CandidateMetadataContainer);
        let refused = match &found {
            Ok(found) => found.metadata_container_state(directory).err(),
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

/// The change has to read the directory again, and starts over with that.
fn directory_is_stale(directory: &DirectoryGroups) -> SyncError {
    SyncError::RecipientBehind(Recipient::Organization(directory.organization_id.clone()))
}

/// Verifies the organization's metadata container and returns it with the current
/// keys of Admins and Members. The caller may seal a name for it.
///
/// `candidate` is what [`find_metadata_container`] was answered, which nothing has
/// verified. An earlier run of the change may have asked for it, and somebody may have
/// left since then without the server being at fault. So this asks once more and judges
/// only that answer.
///
/// # Errors
/// Returns [`SyncError::RecipientBehind`] if `verify.directory` is older than what this
/// device or the container knows of it, and another [`SyncError`] if the container
/// cannot be read or is refused.
pub fn current_metadata_container<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    candidate: &CandidateMetadataContainer,
    verify: &MetadataContainerVerifyContext<'_>,
    signers: &mut WriterKeyMap,
) -> Result<
    (
        VerifiedMetadataContainer,
        crate::sync::executor::SignedAccessSideEffects,
    ),
    SyncError,
>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let directory = verify.directory;
    let checkpoints = RecipientCheckpoints::load(storage)?;
    for id in [&directory.admin_group_id, &directory.member_group_id] {
        let group = directory.policies.get(id);
        if group.is_none_or(|group| checkpoints.check_group(group).is_err()) {
            return Err(directory_is_stale(directory));
        }
    }
    let mut container = Cow::Borrowed(candidate);
    if !container.has_current_group_keys(directory)?
        || !container_projection_is_current(
            storage,
            crate::sync::ServedProjectionRef::from_wire(&container.0),
        )?
    {
        let state = container.metadata_container_state(directory)?;
        let id = state.get("containerId").and_then(Value::as_str);
        let fresh = CandidateMetadataContainer(query_single_container_projection(
            storage,
            client,
            held,
            id.unwrap_or_default(),
        )?);
        container = Cow::Owned(fresh);
        if !container.has_current_group_keys(directory)? {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Rollback,
                "the organization's metadata container has a key from before someone left",
            )));
        }
    }
    container.assert_key_is_from_admins(directory)?;
    warm_missing_projection_device_signers(
        storage,
        client,
        ProjectionWireSlice::from_refs(&[&container.0]),
        Some(&directory.administrators),
        signers,
        verify.now_iso,
    )?;
    let policies = &directory.policies;
    let signed_access = accept_container_projection(
        storage,
        crate::sync::ServedProjectionRef::from_wire(&container.0),
        verify.author,
        signers,
        policies,
        verify.now_iso,
    )?;
    Ok((
        VerifiedMetadataContainer(container.into_owned().0),
        signed_access,
    ))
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
            CandidateMetadataContainer(json!({
                "path": [{ "manifestHash": "h2", "state": state(2) }],
                "containerKeks": [{ "containerManifestHistory": [earlier] }],
            }))
        };
        for (hash, epoch, is_taken) in [("h1", 1, true), ("h2", 2, true), ("h2", 1, false)] {
            let answer = answer(json!({ "manifestHash": hash, "state": state(epoch) }));
            let taken = answer.metadata_container_state(&directory).is_ok();
            assert_eq!(taken, is_taken, "{hash} {epoch}");
        }
    }
}
