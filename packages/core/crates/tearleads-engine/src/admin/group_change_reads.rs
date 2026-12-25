//! The signed policies that a change of a group builds on, as the server has them now.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};

use super::http::AdminHttpClient;
use super::org_leave::OrganizationLeaveMembersHead;
use super::personal_org_rotation_trust::{ResolvedRotationTrust, load_org_and_descriptor};
use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_directory::GroupRole;
use super::policy_snapshot::parse_snapshot_from_summary;
use super::shared_org_rotation_policies::{LoadedOrganization, load_group, load_organization};
use crate::sync::SyncError;
use crate::sync::principal_sync::PrincipalPolicySignerKey;

/// If a run has sent more requests than this for groups, another one makes the change, which
/// needs some as well.
const FEW_REQUESTS: usize = 12;

/// An organization whose policies this device has just verified.
#[derive(Debug, Clone)]
pub struct OrganizationNow {
    /// The organization.
    pub organization_id: String,
    /// The state of the organization's policy, which the change names.
    pub state_hash: String,
    /// Everyone in Admins. Each change signs a new policy of the organization, whose key is
    /// wrapped for them.
    pub admins: StringSet,
}

/// An organization and one of its groups, whose policies this device has just verified.
#[derive(Debug)]
pub struct GroupNow {
    /// The organization.
    pub organization: OrganizationNow,
    /// What the organization's policy says the group is.
    pub role: GroupRole,
    /// The group's policy.
    pub summary: VerifiedPrincipalHistorySummary,
    /// Everyone in Members. Whoever joins another group first has to be one of them.
    pub people: StringSet,
    /// The access that the group's policy gives it, by folder.
    pub grants: StringMap<String>,
}

/// Whoever has signed a policy is read by what the signed lists name of them.
pub(super) fn by_signed_lists() -> ResolvedRotationTrust {
    let mut trust = ResolvedRotationTrust::new();
    trust.is_shared = true;
    trust
}

/// As [`by_signed_lists`], but this device is not read, since it holds the key `own` that it
/// signs with.
fn by_signed_lists_and(own: &PrincipalPolicySignerKey) -> ResolvedRotationTrust {
    let mut trust = by_signed_lists();
    trust.policy_signers.push(own.clone());
    trust
}

fn epoch_ms<H, K>(client: &AdminHttpClient<'_, H, K>) -> i64
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    i64::try_from(client.now_ms()).unwrap_or(i64::MAX)
}

fn now(organization: LoadedOrganization) -> OrganizationNow {
    OrganizationNow {
        organization_id: organization.summary.head.principal_id,
        state_hash: organization.summary.head.state_hash,
        admins: StringSet::from_iter(organization.admins.member_user_ids),
    }
}

/// Reads and verifies the policies of an organization and of all its groups. A group that
/// has not changed since it was read costs no request.
///
/// Returns `None` if it takes another run: begins with no other group once the run has sent
/// `stop_at` requests. The groups that were read are in the cache, so that run gets further.
fn load_all<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    own: &PrincipalPolicySignerKey,
    stop_at: usize,
    now_iso: &str,
) -> Result<Option<(LoadedOrganization, Vec<VerifiedPrincipalHistorySummary>)>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let (trust, now_ms) = (by_signed_lists_and(own), epoch_ms(client));
    let loaded = load_organization(storage, client, &trust, organization_id, now_iso, now_ms)
        .map_err(|refused| refused.error)?;
    let mut groups = Vec::with_capacity(loaded.descriptor.group_heads.len());
    let sent = client.as_sync_client().requests_sent();
    for head in &loaded.descriptor.group_heads {
        if client.as_sync_client().requests_sent() >= stop_at {
            return Ok(None);
        }
        let id = &head.principal_id;
        groups.push(load_group(
            storage, client, &trust, &loaded, id, now_iso, now_ms,
        )?);
    }
    let has_read_many = client.as_sync_client().requests_sent() - sent > FEW_REQUESTS;
    Ok((!has_read_many).then_some((loaded, groups)))
}

/// Reads and verifies what a new group builds on: the policies of the organization and of
/// all its groups, as the name of the new one has to differ from theirs. Returns `None` like
/// [`read_group_now`].
///
/// # Errors
/// Returns the error of a read.
pub fn read_directory_with_groups<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    own: &PrincipalPolicySignerKey,
    stop_at: usize,
    now_iso: &str,
) -> Result<Option<OrganizationNow>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let loaded = load_all(storage, client, organization_id, own, stop_at, now_iso)?;
    Ok(loaded.map(|(loaded, _)| now(loaded)))
}

/// Reads and verifies the policies of an organization and of all its groups, as any of them
/// may have a folder that the change rewrites.
/// [`author_group_commit`](super::group_commit::author_group_commit) finds them in the cache
/// afterwards.
///
/// Returns `None` if it takes another run: begins with no other group once the run has sent
/// `stop_at` requests. The groups that were read are in the cache, so that run gets further.
///
/// # Errors
/// Returns the error of a read, or [`SyncError::Protocol`] if the organization has no such
/// group.
pub fn read_group_now<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    (organization_id, group_id): (&str, &str),
    own: &PrincipalPolicySignerKey,
    stop_at: usize,
    now_iso: &str,
) -> Result<Option<GroupNow>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let read = load_all(storage, client, organization_id, own, stop_at, now_iso)?;
    let Some((loaded, groups)) = read else {
        return Ok(None);
    };
    let mut in_group = None;
    let mut people = StringSet::new();
    for group in groups {
        let id = &group.head.principal_id;
        if *id == loaded.descriptor.member_group_id {
            people = StringSet::from_iter(group.member_user_ids.iter().cloned());
        }
        if id == group_id {
            in_group = Some(group);
        }
    }
    let summary = in_group.ok_or_else(|| {
        SyncError::Protocol(format!(
            "group {group_id} is not in the organization directory"
        ))
    })?;
    let grants = parse_snapshot_from_summary(&summary)?.grants.into_iter();
    Ok(Some(GroupNow {
        role: GroupRole::in_directory(&loaded.descriptor, group_id),
        organization: now(loaded),
        grants: grants
            .map(|it| (it.container_id, it.access_level))
            .collect(),
        summary,
        people,
    }))
}

/// Reads and verifies what the deletion of a group builds on: the policies of the
/// organization and of Admins. Only the directory changes, so nobody else gets a key, and no
/// folder is rewritten. Returns `None` if the organization has no such group, or not any more.
///
/// # Errors
/// Returns the error of a read.
pub fn read_directory_of<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    (organization_id, group_id): (&str, &str),
    own: &PrincipalPolicySignerKey,
    now_iso: &str,
) -> Result<Option<OrganizationNow>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let now_ms = epoch_ms(client);
    let trust = by_signed_lists_and(own);
    let loaded = load_organization(storage, client, &trust, organization_id, now_iso, now_ms)
        .map_err(|refused| refused.error)?;
    let mut heads = loaded.descriptor.group_heads.iter();
    Ok(heads
        .any(|head| head.principal_id == group_id)
        .then(|| now(loaded)))
}

/// Reads and verifies the policy of an organization, and returns the state of its Members
/// that the policy names. Whoever asks to leave signs for that state.
///
/// # Errors
/// Returns the error of the read, or [`SyncError::Protocol`] if the policy names no state of
/// Members.
pub fn read_members_head<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    now_iso: &str,
) -> Result<OrganizationLeaveMembersHead, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let now_ms = epoch_ms(client);
    let trust = by_signed_lists();
    let (_, directory) =
        load_org_and_descriptor(storage, client, &trust, organization_id, now_iso, now_ms)?;
    let mut heads = directory.group_heads.into_iter();
    let members = heads.find(|head| head.principal_id == directory.member_group_id);
    let members = members.ok_or_else(|| {
        SyncError::protocol("the organization's policy names no state of its Members")
    })?;
    Ok(OrganizationLeaveMembersHead {
        principal_id: members.principal_id,
        version: members.version,
        key_epoch: members.key_epoch,
        state_hash: members.state_hash,
        key_fingerprint: members.key_fingerprint,
    })
}
