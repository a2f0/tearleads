//! Authors one change to an organization group as the complete set of policies
//! it commits: the group's next policy, the Members enrolment an added user may
//! need, and the organization directory that records the new heads.
//!
//! Every current policy is read from the local cache, where `loadPolicyHistory`
//! put it after verifying its history, and is named by a state hash: the
//! organization's by the caller, and the groups' by the organization's signed
//! directory. Nothing here reaches the network.

use serde_json::{Map, Value};
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;

pub use super::group_commit_containers::{GrantedContainers, MemberEnrolment};
use super::group_commit_containers::{GroupSuccessor, granted_containers};
use super::policy_journal::AuthoredPrincipalMutation;
use super::policy_mutations::{
    AddGroupMemberInput, CurrentPrincipalPolicySnapshot, GroupPolicyUpdateContext,
    InitialGroupPolicyInput, MemberEncryptionTarget, OrgDirectorySuccessorInput,
    OrganizationAuthorityDescriptor, PrincipalGrantEntry, PrincipalHeadRef,
    PrincipalProjectionEntry, PrincipalSigner, RemoveGroupMemberInput,
    build_add_group_member_policy, build_initial_group_policy,
    build_organization_directory_successor_policy, build_remove_group_member_policy,
    build_revoke_group_container_grant_policy, build_set_group_container_grant_policy,
    parse_organization_authority_descriptor,
};
use super::policy_snapshot::{CachedPolicy, load_cached_policy};
use crate::sync::mutations::{CallerUnwrapKeys, UserEncryptionTarget};
use crate::sync::{SyncError, hex_lower};

/// What a commit changes about its group.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GroupCommitChange {
    /// Creates the group, empty and with its metadata already encrypted.
    Create {
        /// The group's `encryptedPayload.ciphertext`.
        payload_ciphertext: String,
    },
    /// Removes the group from the organization's directory.
    Delete,
    /// Adds a user, and enrolls them in Members if they are not there yet.
    AddUser {
        /// The added user's ID.
        user_id: String,
        /// The added user's 64-hex identity-link commitment.
        identity_bundle_fingerprint: String,
    },
    /// Removes a user and rotates the group key.
    RemoveUser {
        /// The removed user's ID.
        user_id: String,
    },
    /// Adds a container grant or changes its access level.
    SetGrant(PrincipalGrantEntry),
    /// Removes a container grant and rotates the group key.
    RevokeGrant {
        /// The container the group loses access to.
        container_id: String,
    },
}

/// Everything [`author_group_commit`] needs besides the cached policies.
#[derive(Debug, Clone, Copy)]
pub struct GroupCommitInput<'a> {
    /// The organization that owns the group.
    pub organization_id: &'a str,
    /// The state hash of the organization policy to build on.
    pub organization_state_hash: &'a str,
    /// The group that changes.
    pub group_id: &'a str,
    /// The change itself.
    pub change: &'a GroupCommitChange,
    /// Verified encryption targets of every user a key is wrapped for.
    pub user_targets: &'a StringMap<UserEncryptionTarget>,
    /// The signer's own secret keys, to open the keys they already hold.
    pub caller_keys: &'a CallerUnwrapKeys,
    /// Canonical ISO-8601 timestamp of every policy in the commit.
    pub signed_at: &'a str,
}

/// A signed commit, ready for the journal.
#[derive(Debug, Clone)]
pub struct AuthoredGroupCommit {
    /// The mutation to journal and submit.
    pub mutation: AuthoredPrincipalMutation,
    /// The group's new head, or `None` once it is deleted.
    pub group_head: Option<PrincipalHeadRef>,
    /// Set when the commit has to rewrite containers as well.
    pub containers: Option<GrantedContainers>,
}

/// The policies a commit builds on.
struct Directory {
    organization: CachedPolicy,
    descriptor: OrganizationAuthorityDescriptor,
    admins: CachedPolicy,
}

impl Directory {
    fn load<S: StoragePort + ?Sized>(
        storage: &mut S,
        input: &GroupCommitInput<'_>,
    ) -> Result<Self, SyncError> {
        let organization = load_cached_policy(
            storage,
            "organization",
            input.organization_id,
            input.organization_state_hash,
        )?;
        let descriptor =
            parse_organization_authority_descriptor(&organization.snapshot.payload_ciphertext)?;
        if descriptor.organization_id != input.organization_id {
            return Err(SyncError::protocol(
                "organization directory names another organization",
            ));
        }
        let admins = load_directory_group(storage, &descriptor, &descriptor.admin_group_id)?;
        Ok(Self {
            organization,
            descriptor,
            admins,
        })
    }

    /// The head that authorizes a signer who is no admin of the group itself.
    /// Admins has none: only its own admins can change it.
    fn external_authority(&self, group_id: &str) -> Option<&PrincipalHeadRef> {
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

fn member_targets(
    input: &GroupCommitInput<'_>,
    projection: &[PrincipalProjectionEntry],
) -> Result<Vec<MemberEncryptionTarget>, SyncError> {
    projection
        .iter()
        .map(|m| member_target(input, &m.user_id))
        .collect()
}

fn member_target(
    input: &GroupCommitInput<'_>,
    user_id: &str,
) -> Result<MemberEncryptionTarget, SyncError> {
    let target = input.user_targets.get(user_id).ok_or_else(|| {
        SyncError::Protocol(format!("no verified encryption key for user {user_id}"))
    })?;
    let fingerprint = hex_lower(&sha256_bytes(&target.public_key));
    if target.user_id != user_id || target.key_fingerprint != fingerprint {
        return Err(SyncError::Protocol(format!(
            "the encryption key for user {user_id} does not match its fingerprint or owner"
        )));
    }
    Ok(MemberEncryptionTarget {
        user_id: user_id.to_owned(),
        user_device_state_hash: target.user_device_state_hash.clone(),
        user_key_epoch: u64::from(target.user_key_epoch),
        public_key: target.public_key.clone(),
    })
}

/// The signer's secret key for one of the policy's envelopes, if they hold it.
fn signer_secret_key<'a>(
    input: &GroupCommitInput<'a>,
    policy: &CurrentPrincipalPolicySnapshot,
) -> Option<&'a [u8]> {
    policy.member_envelopes.iter().find_map(|env| {
        input
            .caller_keys
            .user_secret_keys_by_fingerprint
            .get(&env.member_key_fingerprint)
            .map(|sk| sk.as_slice())
    })
}

fn add_user<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &GroupCommitInput<'_>,
    directory: &Directory,
    current: CachedPolicy,
    user: (&str, &str),
) -> Result<GroupSuccessor, SyncError> {
    let (user_id, identity_bundle_fingerprint) = user;
    let policy = &current.snapshot;
    let group_id = policy.head.principal_id.as_str();
    let role = if group_id == directory.descriptor.admin_group_id {
        "admin"
    } else {
        "member"
    };
    let next = build_add_group_member_policy(
        rng,
        signer,
        &AddGroupMemberInput {
            context: update_context(input, directory, policy),
            target_member: &PrincipalProjectionEntry {
                user_id: user_id.to_owned(),
                role: role.to_owned(),
                identity_bundle_fingerprint: identity_bundle_fingerprint.to_owned(),
            },
            target_encryption: &member_target(input, user_id)?,
            current_member_targets: &member_targets(input, &policy.projection)?,
            signer_encryption_secret_key: signer_secret_key(input, policy),
        },
    )?;
    Ok(GroupSuccessor { current, next })
}

fn update_context<'a>(
    input: &GroupCommitInput<'a>,
    directory: &'a Directory,
    current: &'a CurrentPrincipalPolicySnapshot,
) -> GroupPolicyUpdateContext<'a> {
    GroupPolicyUpdateContext {
        current,
        external_authority: directory.external_authority(&current.head.principal_id),
        signed_at: input.signed_at,
        container_mutations: None,
    }
}

/// Signs the directory that records `heads` in place of the groups' old ones.
fn author_directory<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &GroupCommitInput<'_>,
    directory: &Directory,
    admins: &[PrincipalProjectionEntry],
    heads: &[&PrincipalHeadRef],
) -> Result<Value, SyncError> {
    let mut next_descriptor = directory.descriptor.clone();
    next_descriptor.group_heads.retain(|h| {
        h.principal_id != input.group_id
            && heads.iter().all(|next| next.principal_id != h.principal_id)
    });
    next_descriptor
        .group_heads
        .extend(heads.iter().map(|h| (*h).clone()));
    let organization = &directory.organization.snapshot;
    Ok(build_organization_directory_successor_policy(
        rng,
        signer,
        &OrgDirectorySuccessorInput {
            current: organization,
            next_descriptor: &next_descriptor,
            admin_projection: admins,
            admin_targets: &member_targets(input, admins)?,
            signer_encryption_secret_key: signer_secret_key(input, organization),
            signed_at: input.signed_at,
        },
    )?
    .request_json)
}

fn request_of(policies: Vec<(&str, Value)>) -> Value {
    let mut request = Map::new();
    for (name, policy) in policies {
        let _ = request.insert(name.to_owned(), policy);
    }
    Value::Object(request)
}

/// Authors and signs the policies that make `input.change` to a group.
///
/// # Errors
/// Returns [`SyncError`] if a policy is not cached under the hash that names it
/// or no longer matches that hash, if the change does not apply to the group, or
/// if wrapping or signing fails.
pub fn author_group_commit<S, R>(
    storage: &mut S,
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &GroupCommitInput<'_>,
) -> Result<AuthoredGroupCommit, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let directory = Directory::load(storage, input)?;
    let known = directory
        .descriptor
        .group_heads
        .iter()
        .any(|h| h.principal_id == input.group_id);
    let group_id = input.group_id.to_owned();
    match input.change {
        GroupCommitChange::Create { payload_ciphertext } => {
            if known {
                return Err(SyncError::protocol("the group already exists"));
            }
            let created = build_initial_group_policy(
                rng,
                signer,
                &InitialGroupPolicyInput {
                    group_id: input.group_id,
                    payload_ciphertext,
                    initial_projection: &[],
                    initial_member_targets: &[],
                    initial_grants: &[],
                    external_authority: Some(&directory.admins.snapshot.head),
                    signed_at: input.signed_at,
                },
            )?;
            let organization = author_directory(
                rng,
                signer,
                input,
                &directory,
                &directory.admins.snapshot.projection,
                &[&created.head],
            )?;
            let request = request_of(vec![
                ("groupId", Value::String(group_id.clone())),
                ("initialGroupPolicy", created.request_json),
                ("organizationPolicy", organization),
            ]);
            Ok(AuthoredGroupCommit {
                mutation: AuthoredPrincipalMutation::GroupCreate { group_id, request },
                group_head: Some(created.head),
                containers: None,
            })
        }
        GroupCommitChange::Delete => {
            if !known {
                return Err(SyncError::protocol("the group does not exist"));
            }
            let organization = author_directory(
                rng,
                signer,
                input,
                &directory,
                &directory.admins.snapshot.projection,
                &[],
            )?;
            Ok(AuthoredGroupCommit {
                mutation: AuthoredPrincipalMutation::GroupDelete {
                    group_id,
                    request: request_of(vec![("organizationPolicy", organization)]),
                },
                group_head: None,
                containers: None,
            })
        }
        change => author_group_change(storage, rng, signer, input, &directory, change),
    }
}

/// Authors a change to a group that already exists.
fn author_group_change<S, R>(
    storage: &mut S,
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &GroupCommitInput<'_>,
    directory: &Directory,
    change: &GroupCommitChange,
) -> Result<AuthoredGroupCommit, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let descriptor = &directory.descriptor;
    let current = load_directory_group(storage, descriptor, input.group_id)?;
    let mut enrolled = None;
    if let GroupCommitChange::AddUser {
        user_id,
        identity_bundle_fingerprint,
    } = change
        && input.group_id != descriptor.member_group_id
    {
        let members = load_directory_group(storage, descriptor, &descriptor.member_group_id)?;
        if !members.summary.member_user_ids.contains(user_id) {
            let user = (user_id.as_str(), identity_bundle_fingerprint.as_str());
            enrolled = Some(add_user(rng, signer, input, directory, members, user)?);
        }
    }
    let group = author_successor(rng, signer, input, directory, current, change)?;

    let admins = if input.group_id == descriptor.admin_group_id {
        group.next_projection()?
    } else {
        directory.admins.snapshot.projection.clone()
    };
    let mut heads = vec![&group.next.head];
    heads.extend(enrolled.as_ref().map(|members| &members.next.head));
    let organization = author_directory(rng, signer, input, directory, &admins, &heads)?;
    let containers = granted_containers(
        storage,
        input,
        descriptor,
        change,
        &group,
        enrolled.as_ref(),
    )?;

    let mut policies = vec![
        ("groupPolicy", group.next.request_json),
        ("organizationPolicy", organization),
    ];
    policies.extend(enrolled.map(|members| ("memberPolicy", members.next.request_json)));
    Ok(AuthoredGroupCommit {
        mutation: AuthoredPrincipalMutation::Compound {
            group_id: input.group_id.to_owned(),
            request: request_of(policies),
        },
        group_head: Some(group.next.head),
        containers,
    })
}

fn author_successor<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &GroupCommitInput<'_>,
    directory: &Directory,
    current: CachedPolicy,
    change: &GroupCommitChange,
) -> Result<GroupSuccessor, SyncError> {
    let context = update_context(input, directory, &current.snapshot);
    let next = match change {
        GroupCommitChange::AddUser {
            user_id,
            identity_bundle_fingerprint,
        } => {
            let user = (user_id.as_str(), identity_bundle_fingerprint.as_str());
            return add_user(rng, signer, input, directory, current, user);
        }
        GroupCommitChange::RemoveUser { user_id } => {
            let mut remaining = current.snapshot.projection.clone();
            remaining.retain(|m| m.user_id != *user_id);
            build_remove_group_member_policy(
                rng,
                signer,
                &RemoveGroupMemberInput {
                    context,
                    removed_user_id: user_id,
                    remaining_member_targets: &member_targets(input, &remaining)?,
                },
            )?
        }
        GroupCommitChange::SetGrant(grant) => build_set_group_container_grant_policy(
            rng,
            signer,
            &context,
            &grant.container_id,
            &grant.access_level,
        )?,
        GroupCommitChange::RevokeGrant { container_id } => {
            let mut grants = current.snapshot.grants.iter();
            if !grants.any(|g| g.container_id == *container_id) {
                return Err(SyncError::protocol(
                    "the group has no grant to that container",
                ));
            }
            build_revoke_group_container_grant_policy(
                rng,
                signer,
                &context,
                container_id,
                &member_targets(input, &current.snapshot.projection)?,
            )?
        }
        GroupCommitChange::Create { .. } | GroupCommitChange::Delete => {
            return Err(SyncError::protocol("the change has no successor policy"));
        }
    };
    Ok(GroupSuccessor { current, next })
}
