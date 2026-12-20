//! The organization directory a group commit builds on, read from the cache.

use std::collections::BTreeSet;

use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;

use super::group_commit::GroupCommitInput;
use super::policy_mutations::{
    OrganizationAuthorityDescriptor, PrincipalHeadRef, parse_organization_authority_descriptor,
};
use super::policy_snapshot::{
    CachedPolicy, build_group_policy_ref, file_group_keys, load_cached_policy,
};
use crate::sync::SyncError;
use crate::sync::mutations::{CallerUnwrapKeys, GroupPrincipalPolicyRef};

/// The policies a commit builds on.
pub(super) struct Directory {
    pub(super) organization: CachedPolicy,
    pub(super) descriptor: OrganizationAuthorityDescriptor,
    pub(super) admins: CachedPolicy,
}

fn load_descriptor<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    state_hash: &str,
) -> Result<(CachedPolicy, OrganizationAuthorityDescriptor), SyncError> {
    let organization = load_cached_policy(storage, "organization", organization_id, state_hash)?;
    let descriptor =
        parse_organization_authority_descriptor(&organization.snapshot.payload_ciphertext)?;
    if descriptor.organization_id != organization_id {
        return Err(SyncError::protocol(
            "organization directory names another organization",
        ));
    }
    Ok((organization, descriptor))
}

/// The groups in an organization's directory, to verify containers against.
#[derive(Debug)]
pub struct DirectoryGroups {
    /// The organization.
    pub organization_id: String,
    /// The group of those who administer it.
    pub admin_group_id: String,
    /// The group of everyone in it.
    pub member_group_id: String,
    /// Each group's policy, by its ID.
    pub policies: StringMap<GroupPrincipalPolicyRef>,
    /// Everyone who is in the Admins group or once was.
    pub administrators: BTreeSet<String>,
    /// The containers that the Admins group's policy lists.
    pub admins_containers: BTreeSet<String>,
}

/// Reads every group in an organization's directory. The keys that
/// `caller_keys` open are filed beside them, to open containers.
///
/// # Errors
/// Returns [`SyncError`] if the organization's policy is not cached under
/// `state_hash`, or one of its groups is not cached as the directory names it.
pub fn directory_group_policies<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    state_hash: &str,
    caller_keys: &mut CallerUnwrapKeys,
) -> Result<DirectoryGroups, SyncError> {
    let (_, descriptor) = load_descriptor(storage, organization_id, state_hash)?;
    let mut policies = StringMap::new();
    add_directory_groups(storage, &descriptor, &mut policies, caller_keys)?;
    let mut administrators = BTreeSet::new();
    if let Some(admins) = policies.get(&descriptor.admin_group_id) {
        administrators.extend(admins.member_user_ids.iter().cloned());
        for head in &admins.historical_heads {
            administrators.extend(head.member_user_ids.iter().cloned());
        }
    }
    let admins = load_directory_group(storage, &descriptor, &descriptor.admin_group_id)?;
    let listed = admins.snapshot.grants.into_iter();
    Ok(DirectoryGroups {
        organization_id: descriptor.organization_id,
        admin_group_id: descriptor.admin_group_id,
        member_group_id: descriptor.member_group_id,
        policies,
        administrators,
        admins_containers: tearleads_core::canonical::collect_btree_set(
            listed.map(|grant| grant.container_id),
        ),
    })
}

/// Adds the groups that `policies` lacks, and files the keys they open.
pub(super) fn add_directory_groups<S: StoragePort + ?Sized>(
    storage: &mut S,
    descriptor: &OrganizationAuthorityDescriptor,
    policies: &mut StringMap<GroupPrincipalPolicyRef>,
    caller_keys: &mut CallerUnwrapKeys,
) -> Result<(), SyncError> {
    for head in &descriptor.group_heads {
        if policies.contains_key(&head.principal_id) {
            continue;
        }
        let group = load_directory_group(storage, descriptor, &head.principal_id)?;
        let policy = build_group_policy_ref(&group.summary, None);
        file_group_keys(&group.snapshot, &policy, caller_keys);
        let _ = policies.insert(head.principal_id.clone(), policy);
    }
    Ok(())
}

impl Directory {
    pub(super) fn load<S: StoragePort + ?Sized>(
        storage: &mut S,
        input: &GroupCommitInput<'_>,
    ) -> Result<Self, SyncError> {
        let (organization, descriptor) = load_descriptor(
            storage,
            input.organization_id,
            input.organization_state_hash,
        )?;
        let admins = load_directory_group(storage, &descriptor, &descriptor.admin_group_id)?;
        Ok(Self {
            organization,
            descriptor,
            admins,
        })
    }

    /// The head that authorizes a signer who is no admin of the group itself.
    /// Admins has none: only its own admins can change it.
    pub(super) fn external_authority(&self, group_id: &str) -> Option<&PrincipalHeadRef> {
        (group_id != self.descriptor.admin_group_id).then_some(&self.admins.snapshot.head)
    }
}

pub(super) fn load_directory_group<S: StoragePort + ?Sized>(
    storage: &mut S,
    descriptor: &OrganizationAuthorityDescriptor,
    group_id: &str,
) -> Result<CachedPolicy, SyncError> {
    let head = descriptor
        .group_heads
        .iter()
        .find(|h| h.principal_id == group_id)
        .ok_or_else(|| {
            SyncError::Protocol(format!(
                "group {group_id} is not in the organization directory"
            ))
        })?;
    let policy = load_cached_policy(storage, "group", group_id, &head.state_hash)?;
    if policy.snapshot.head != *head {
        return Err(SyncError::Protocol(format!(
            "the organization directory's entry for group {group_id} does not match its policy"
        )));
    }
    Ok(policy)
}
