//! The containers a group commit has to rewrite: which grants they come from,
//! and every group policy and key their new key wraps are built with.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;

use super::group_commit::{GroupCommitChange, GroupCommitInput, load_directory_group};
use super::policy_mutations::{
    CurrentPrincipalPolicySnapshot, OrganizationAuthorityDescriptor, PrincipalGrantEntry,
    PrincipalProjectionEntry, SignedPrincipalPolicyOutput,
};
use super::policy_snapshot::{
    CachedPolicy, NextGroupPolicy, build_group_policy_ref, parse_projection_entries,
    unwrap_group_secret_into_caller_keys,
};
use crate::sync::SyncError;
use crate::sync::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use crate::sync::mutations::{CallerUnwrapKeys, GroupPrincipalPolicyRef};

/// The Members enrolment that a commit carries beside its group.
#[derive(Debug, Clone)]
pub struct MemberEnrolment {
    /// The Members group ID.
    pub group_id: String,
    /// The containers Members can open.
    pub grants: Vec<PrincipalGrantEntry>,
    /// Whether enrolling the user rotated the Members key.
    pub key_rotated: bool,
    /// The committed group as it stands before the commit. The server applies
    /// the enrolment first, so its containers still name this head.
    pub group_before_commit: GroupPrincipalPolicyRef,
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
    /// The Members enrolment, if the commit has one.
    pub member: Option<MemberEnrolment>,
    /// Every group in the directory as it stands after the commit.
    pub group_policies: StringMap<GroupPrincipalPolicyRef>,
    /// The caller's keys together with each group key they open.
    pub caller_keys: CallerUnwrapKeys,
}

/// A group's current policy beside the one that replaces it.
pub(super) struct GroupSuccessor {
    pub(super) current: CachedPolicy,
    pub(super) next: SignedPrincipalPolicyOutput,
}

impl GroupSuccessor {
    fn key_rotated(&self) -> bool {
        self.next.head.key_epoch != self.current.snapshot.head.key_epoch
    }

    pub(super) fn next_projection(&self) -> Result<Vec<PrincipalProjectionEntry>, SyncError> {
        parse_projection_entries(self.next.request_json.get("projection"))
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
    if grants.is_empty() && enrolled.is_none_or(|m| m.current.snapshot.grants.is_empty()) {
        return Ok(None);
    }
    let mut group_policies = StringMap::new();
    let mut caller_keys = input.caller_keys.clone();
    for successor in std::iter::once(group).chain(enrolled) {
        let policy = successor.next_policy_ref()?;
        open_group_key(&successor.current.snapshot, &policy, &mut caller_keys);
        let _ = group_policies.insert(policy.principal_id.clone(), policy);
    }
    for head in &descriptor.group_heads {
        if group_policies.contains_key(&head.principal_id) {
            continue;
        }
        let group = load_directory_group(storage, descriptor, &head.principal_id)?;
        let policy = build_group_policy_ref(&group.summary, None);
        open_group_key(&group.snapshot, &policy, &mut caller_keys);
        let _ = group_policies.insert(head.principal_id.clone(), policy);
    }
    Ok(Some(GrantedContainers {
        grants,
        key_rotated: group.key_rotated(),
        revoked_container_id: match change {
            GroupCommitChange::RevokeGrant { container_id } => Some(container_id.clone()),
            _ => None,
        },
        member: enrolled.map(|members| MemberEnrolment {
            group_id: members.next.head.principal_id.clone(),
            grants: members.current.snapshot.grants.clone(),
            key_rotated: members.key_rotated(),
            group_before_commit: build_group_policy_ref(&group.current.summary, None),
        }),
        group_policies,
        caller_keys,
    }))
}

/// Opens the group's key if the caller can, and files it under every state in
/// `policy` that has it: the next one when the commit keeps the key, and the
/// earlier ones that an older key wrap may name.
fn open_group_key(
    current: &CurrentPrincipalPolicySnapshot,
    policy: &GroupPrincipalPolicyRef,
    caller_keys: &mut CallerUnwrapKeys,
) {
    unwrap_group_secret_into_caller_keys(current, caller_keys);
    let head = &current.head;
    let keys = &mut caller_keys.group_secret_keys_by_epoch_id;
    let epoch_id = |key_epoch, state_hash: &str| {
        derive_principal_recipient_key_epoch_id("group", &head.principal_id, key_epoch, state_hash)
    };
    let Some(secret) = keys
        .get(&epoch_id(head.key_epoch, &head.state_hash))
        .cloned()
    else {
        return;
    };
    let next = (
        policy.key_epoch,
        &policy.key_fingerprint,
        &policy.state_hash,
    );
    let earlier = policy
        .historical_heads
        .iter()
        .map(|h| (h.key_epoch, &h.key_fingerprint, &h.state_hash));
    for (key_epoch, key_fingerprint, state_hash) in std::iter::once(next).chain(earlier) {
        if key_epoch == head.key_epoch && *key_fingerprint == head.key_fingerprint {
            let _ = keys.insert(epoch_id(key_epoch, state_hash), secret.clone());
        }
    }
}
