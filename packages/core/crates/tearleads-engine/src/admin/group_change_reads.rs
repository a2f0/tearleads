//! The signed policies that a change of a group builds on, as the server has them now.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::StringSet;

use super::http::AdminHttpClient;
use super::personal_org_rotation_trust::ResolvedRotationTrust;
use super::policy_snapshot::parse_snapshot_from_summary;
use super::shared_org_rotation_policies::{LoadedOrganization, load_group, load_organization};
use crate::sync::SyncError;

/// If a run has sent more requests than this for groups, another one makes the change, which
/// needs some as well.
const FEW_REQUESTS: usize = 12;

/// An organization whose policies this device has just verified.
#[derive(Debug)]
pub struct OrganizationNow {
    /// The state of the organization's policy, which the change names.
    pub state_hash: String,
    /// Everyone whom the change may wrap new keys for.
    pub people: StringSet,
}

/// An organization and one of its groups, whose policies this device has just verified.
#[derive(Debug)]
pub struct GroupNow {
    /// The organization. Its people are everyone in the group and in Admins.
    pub organization: OrganizationNow,
    /// The folders that the group's policy lists.
    pub folders: StringSet,
}

/// Whoever has signed a policy is read by what the signed lists name of them.
fn by_signed_lists() -> ResolvedRotationTrust {
    let mut trust = ResolvedRotationTrust::new();
    trust.is_shared = true;
    trust
}

fn epoch_ms<H, K>(client: &AdminHttpClient<'_, H, K>) -> i64
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    i64::try_from(client.now_ms()).unwrap_or(i64::MAX)
}

fn with_admins(organization: LoadedOrganization) -> OrganizationNow {
    OrganizationNow {
        state_hash: organization.summary.head.state_hash,
        people: StringSet::from_iter(organization.admins.member_user_ids),
    }
}

/// Reads and verifies the policies of an organization and of all its groups, as any of them
/// may have a folder that the change rewrites.
/// [`author_group_commit`](super::group_commit::author_group_commit) finds them in the cache
/// afterwards. A group that has not changed since it was read costs no request.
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
    organization_id: &str,
    group_id: &str,
    stop_at: usize,
    now_iso: &str,
) -> Result<Option<GroupNow>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let (trust, now_ms) = (by_signed_lists(), epoch_ms(client));
    let loaded = load_organization(storage, client, &trust, organization_id, now_iso, now_ms)
        .map_err(|refused| refused.error)?;
    let mut in_group = None;
    let sent = client.as_sync_client().requests_sent();
    for head in &loaded.descriptor.group_heads {
        if client.as_sync_client().requests_sent() >= stop_at {
            return Ok(None);
        }
        let id = &head.principal_id;
        let group = load_group(storage, client, &trust, &loaded, id, now_iso, now_ms)?;
        if id == group_id {
            in_group = Some(group);
        }
    }
    if client.as_sync_client().requests_sent() - sent > FEW_REQUESTS {
        return Ok(None);
    }
    let group = in_group.ok_or_else(|| {
        SyncError::Protocol(format!(
            "group {group_id} is not in the organization directory"
        ))
    })?;
    let grants = parse_snapshot_from_summary(&group)?.grants.into_iter();
    let mut organization = with_admins(loaded);
    organization.people.extend(group.member_user_ids);
    Ok(Some(GroupNow {
        organization,
        folders: StringSet::from_iter(grants.map(|grant| grant.container_id)),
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
    organization_id: &str,
    group_id: &str,
    now_iso: &str,
) -> Result<Option<OrganizationNow>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let now_ms = epoch_ms(client);
    let trust = by_signed_lists();
    let loaded = load_organization(storage, client, &trust, organization_id, now_iso, now_ms)
        .map_err(|refused| refused.error)?;
    let mut heads = loaded.descriptor.group_heads.iter();
    Ok(heads
        .any(|head| head.principal_id == group_id)
        .then(|| with_admins(loaded)))
}
