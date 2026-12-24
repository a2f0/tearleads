//! The signed policies that a change of a group builds on, as the server has them now.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::StringSet;

use super::http::AdminHttpClient;
use super::personal_org_rotation_trust::ResolvedRotationTrust;
use super::policy_snapshot::parse_snapshot_from_summary;
use super::shared_org_rotation_policies::{load_group, load_organization};
use crate::sync::SyncError;

/// An organization and one of its groups, whose policies this device has just verified.
#[derive(Debug)]
pub struct OrganizationNow {
    /// The state of the organization's policy, which the change names.
    pub state_hash: String,
    /// Everyone in the group and in Admins, whom the change may wrap new keys for.
    pub people: StringSet,
    /// The folders that the group's policy lists.
    pub folders: StringSet,
}

/// Reads and verifies the policies of an organization and of all its groups, as any of them
/// may have a folder that the change rewrites.
/// [`author_group_commit`](super::group_commit::author_group_commit) finds them in the cache
/// afterwards. A group that has not changed since it was read costs no request.
///
/// # Errors
/// Returns the error of a read, or [`SyncError::Protocol`] if the organization has no such
/// group.
pub fn read_organization_now<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    group_id: &str,
    now_iso: &str,
) -> Result<OrganizationNow, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let now_ms = i64::try_from(client.now_ms()).unwrap_or(i64::MAX);
    // Whoever has signed a policy is read by what the signed lists name of them.
    let mut trust = ResolvedRotationTrust::new();
    trust.is_shared = true;
    let organization = load_organization(storage, client, &trust, organization_id, now_iso, now_ms)
        .map_err(|refused| refused.error)?;
    let mut people = StringSet::from_iter(organization.admins.member_user_ids.iter().cloned());
    let mut folders = None;
    for head in &organization.descriptor.group_heads {
        let id = &head.principal_id;
        let group = load_group(storage, client, &trust, &organization, id, now_iso, now_ms)?;
        if id == group_id {
            people.extend(group.member_user_ids.iter().cloned());
            let grants = parse_snapshot_from_summary(&group)?.grants.into_iter();
            folders = Some(StringSet::from_iter(grants.map(|grant| grant.container_id)));
        }
    }
    Ok(OrganizationNow {
        state_hash: organization.summary.head.state_hash,
        people,
        folders: folders.ok_or_else(|| {
            SyncError::Protocol(format!(
                "group {group_id} is not in the organization directory"
            ))
        })?,
    })
}
