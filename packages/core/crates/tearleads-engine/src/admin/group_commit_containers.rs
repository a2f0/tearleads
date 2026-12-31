//! The containers a group commit has to rewrite: which grants they come from,
//! and every group policy and key their new key wraps are built with.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::{StringMap, StringSet};

use super::group_commit::{GroupCommitChange, GroupCommitInput};
use super::group_commit_directory::add_directory_groups;
use super::policy_mutations::{
    OrganizationAuthorityDescriptor, PrincipalGrantEntry, PrincipalProjectionEntry,
    SignedPrincipalPolicyOutput,
};
use super::policy_snapshot::{
    CachedPolicy, NextGroupPolicy, build_group_policy_ref, file_group_keys,
    parse_projection_entries,
};
use super::wire::req_obj;
use crate::sync::SyncError;
use crate::sync::mutations::{CallerUnwrapKeys, GroupPrincipalPolicyRef};
use crate::sync::projections::deletion::GroupsNow;
use crate::sync::recipient_checkpoints::extract_member_identities;

/// The Members enrolment that a commit carries beside its group.
#[derive(Debug, Clone)]
pub struct MemberEnrolment {
    /// The Members group ID.
    pub group_id: String,
    /// The containers Members can open.
    pub grants: Vec<PrincipalGrantEntry>,
    /// Whether enrolling the user rotated the Members key.
    pub key_rotated: bool,
    /// Members as it stands before the commit.
    pub before_commit: GroupPrincipalPolicyRef,
}

/// How a commit changes the containers its groups can open.
#[derive(Debug, Clone)]
pub struct GrantedContainers {
    /// The grants whose containers change, including a revoked one.
    pub grants: Vec<PrincipalGrantEntry>,
    /// Whether the group key was rotated.
    pub key_rotated: bool,
    /// The container the group loses access to.
    pub revoked_container_id: Option<String>,
    /// The containers that the commit leaves out if they were deleted: those that a
    /// group could open before it, except the one it is about.
    pub may_be_deleted: StringSet,
    /// The committed group as it stands before the commit. The server applies the
    /// enrolment first, so its containers still name this head.
    pub group_before_commit: GroupPrincipalPolicyRef,
    /// The Members enrolment, if the commit has one.
    pub member: Option<MemberEnrolment>,
    /// Every group in the directory as it stands after the commit.
    pub group_policies: StringMap<GroupPrincipalPolicyRef>,
    /// Every group in the directory as it stands before the commit.
    groups_before_commit: StringMap<GroupPrincipalPolicyRef>,
    /// The ID of the Members group.
    members_id: String,
    /// The caller's keys together with each group key they open.
    pub caller_keys: CallerUnwrapKeys,
}

/// A group's current policy beside the one that replaces it.
pub(super) struct GroupSuccessor {
    pub(super) current: CachedPolicy,
    pub(super) next: SignedPrincipalPolicyOutput,
}

impl GrantedContainers {
    /// What decides whether the group gives up the grant of a deleted container, or `None`
    /// if it keeps its key: it can do so only with a new one.
    #[must_use]
    pub fn groups_now(&self) -> Option<GroupsNow<'_>> {
        self.key_rotated.then_some(GroupsNow {
            policies: &self.groups_before_commit,
            members_id: &self.members_id,
        })
    }

    /// Whether the first change that the commit makes to the folder gives it a new key.
    /// The enrolment is applied first. Taking a folder away from the group always changes
    /// the group's key.
    #[must_use]
    pub fn rotates(&self, container_id: &str) -> bool {
        let lists = |grants: &[PrincipalGrantEntry]| {
            grants
                .iter()
                .any(|grant| grant.container_id == container_id)
        };
        match &self.member {
            Some(member) if lists(&member.grants) => member.key_rotated,
            _ => self.key_rotated && lists(&self.grants),
        }
    }
}

impl GroupSuccessor {
    pub(super) fn key_rotated(&self) -> bool {
        self.next.head.key_epoch != self.current.snapshot.head.key_epoch
    }

    pub(super) fn next_projection(&self) -> Result<Vec<PrincipalProjectionEntry>, SyncError> {
        parse_projection_entries(
            req_obj(&self.next.request_json, "next_policy")?,
            "projection",
        )
    }

    fn next_policy_ref(&self) -> Result<GroupPrincipalPolicyRef, SyncError> {
        let member_user_ids: Vec<String> = self
            .next_projection()?
            .into_iter()
            .map(|m| m.user_id)
            .collect();
        let encapsulation_public_key = self
            .next
            .request_json
            .pointer("/state/encapsulationPublicKey")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("next group policy is missing its public key"))?;
        Ok(build_group_policy_ref(
            &self.current.summary,
            Some(NextGroupPolicy {
                head: &self.next.head,
                encapsulation_public_key,
                member_user_ids: &member_user_ids,
                member_identities: extract_member_identities(
                    self.next.request_json.get("projection"),
                ),
            }),
        ))
    }
}

/// Describes the containers a commit has to rewrite, or `None` when neither the
/// group nor an enrolment grants any.
pub(super) fn granted_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &GroupCommitInput<'_>,
    descriptor: &OrganizationAuthorityDescriptor,
    change: &GroupCommitChange,
    group: &GroupSuccessor,
    enrolled: Option<&GroupSuccessor>,
) -> Result<Option<GrantedContainers>, SyncError> {
    let mut grants = group.current.snapshot.grants.clone();
    if let GroupCommitChange::SetGrant(grant) = change {
        grants.retain(|g| g.container_id != grant.container_id);
        grants.push(grant.clone());
    }
    // A deleted container that is back still names the group, whose policy has given up the
    // grant. If it does not name the group either, the change stops once it was read.
    if let GroupCommitChange::RevokeGrant { container_id } = change
        && !grants.iter().any(|g| g.container_id == *container_id)
    {
        grants.push(PrincipalGrantEntry {
            container_id: container_id.clone(),
            access_level: "read".to_owned(),
        });
    }
    if grants.is_empty() && enrolled.is_none_or(|m| m.current.snapshot.grants.is_empty()) {
        return Ok(None);
    }
    let current = std::iter::once(group).chain(enrolled);
    let granted = current.flat_map(|successor| &successor.current.snapshot.grants);
    let mut may_be_deleted = StringSet::from_iter(granted.map(|grant| grant.container_id.clone()));
    if let GroupCommitChange::SetGrant(PrincipalGrantEntry { container_id, .. })
    | GroupCommitChange::RevokeGrant { container_id } = change
    {
        let _ = may_be_deleted.remove(container_id);
    }
    let mut group_policies = StringMap::new();
    let mut caller_keys = input.caller_keys.clone();
    for successor in std::iter::once(group).chain(enrolled) {
        let policy = successor.next_policy_ref()?;
        file_group_keys(&successor.current.snapshot, &policy, &mut caller_keys);
        let _ = group_policies.insert(policy.principal_id.clone(), policy);
    }
    add_directory_groups(storage, descriptor, &mut group_policies, &mut caller_keys)?;
    let mut groups_before_commit = group_policies.clone();
    for successor in std::iter::once(group).chain(enrolled) {
        let policy = build_group_policy_ref(&successor.current.summary, None);
        let _ = groups_before_commit.insert(policy.principal_id.clone(), policy);
    }
    Ok(Some(GrantedContainers {
        groups_before_commit,
        members_id: descriptor.member_group_id.clone(),
        grants,
        key_rotated: group.key_rotated(),
        revoked_container_id: match change {
            GroupCommitChange::RevokeGrant { container_id } => Some(container_id.clone()),
            _ => None,
        },
        may_be_deleted,
        group_before_commit: build_group_policy_ref(&group.current.summary, None),
        member: enrolled.map(|members| MemberEnrolment {
            group_id: members.next.head.principal_id.clone(),
            grants: members.current.snapshot.grants.clone(),
            key_rotated: members.key_rotated(),
            before_commit: build_group_policy_ref(&members.current.summary, None),
        }),
        group_policies,
        caller_keys,
    }))
}
