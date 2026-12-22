//! Whom a group commit may bring into the organization.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::org_read_model::{OrgDirectoryUserStatus, load_org_directory_users};

use super::group_commit::GroupCommitInput;
use super::policy_mutations::PrincipalSigner;
use super::policy_snapshot::CachedPolicy;
use super::roster_vouching::find_projection_member;
use crate::sync::SyncError;

/// Refuses to enrol a user, by ID and identity, in `members`, whose newest state does
/// not have them.
///
/// Another admin may have removed them after this one chose them, or after other
/// members vouched for them. So this device must have proved their identity by itself,
/// and what it has stored of the organization must agree that they are not in it.
/// Whoever was in it before comes back only through Members itself, and not with
/// another group.
pub(super) fn check_enrolment<S: StoragePort + ?Sized>(
    storage: &mut S,
    signer: &PrincipalSigner<'_>,
    input: &GroupCommitInput<'_>,
    members: &CachedPolicy,
    (user_id, identity_bundle_fingerprint): (&str, &str),
) -> Result<(), SyncError> {
    let directory = load_org_directory_users(storage, input.organization_id)?;
    let listed = directory.iter().find(|user| user.user_id == user_id);
    let is_meant = match listed.map(|user| user.status) {
        Some(OrgDirectoryUserStatus::Active) => false,
        Some(OrgDirectoryUserStatus::Disabled) => {
            input.group_id == members.snapshot.head.principal_id
        }
        // The signed history knows of a member who came and went unnoticed.
        None => !members.summary.entries.iter().any(|state| {
            let projection = state.get("projection");
            projection.is_some_and(|it| find_projection_member(it, user_id).is_some())
        }),
    };
    let checkpoints = &signer.checkpoints;
    if is_meant && checkpoints.has_proved(user_id, identity_bundle_fingerprint) {
        return Ok(());
    }
    Err(SyncError::MembersChanged)
}
