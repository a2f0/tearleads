//! Whether whoever deleted a folder is still an admin there.
//!
//! A valid proof shows that the signer was one in the states that it names. They may have
//! lost access since and have chosen an earlier date. The folder is left out of a group's
//! key change in any case, or nobody could be removed from the group any more. But the
//! group's grant is dropped only if nothing that this device can find out speaks against
//! the signer: with the grant, a folder that comes back would be renewed and reported.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::KeyingVerificationCode;

use super::deletion::{DeletedFolder, GroupsNow, refusal};
use crate::sync::SyncError;
use crate::sync::crawl::container_path_access::{
    VerifiedContainerPathSlice, container_path_allows_admin,
};
use crate::sync::deletions::purge_parse::{ParsedDeletionProof, VerifiedCurrentFolder};
use crate::sync::deletions::purge_path::compare_path;
use crate::sync::deletions::purge_wire::CanonicalContainerHead;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::http::SyncHttpClient;
use crate::sync::ids::OrganizationId;
use crate::sync::mutations::is_forbidden_error;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_http::run_step_machine_blocking;
use crate::sync::steps::policy::step_projection::{FetchVerifiedProjectionStep, ProjectionTarget};
use crate::sync::steps::policy::step_projection_signers::record_projection_incident;

/// Runtime ports bundle for [`signer_is_still_admin`].
pub(super) struct DeletionStandingPorts<
    'a,
    'c,
    S: ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: ?Sized,
    R: ?Sized,
> {
    pub(super) exec: &'a mut DefaultSyncLaneExecutor,
    pub(super) storage: &'a mut S,
    pub(super) client: &'a mut SyncHttpClient<'c, H, K>,
    pub(super) crypto: &'a C,
    pub(super) rng: &'a mut R,
    pub(super) held: &'a mut HeldProjectionCitations,
}

/// Target folder, parsed deletion proof, and current group directory for [`signer_is_still_admin`].
pub(super) struct DeletionStandingTarget<'a> {
    pub(super) folder: &'a DeletedFolder,
    pub(super) proof: &'a ParsedDeletionProof,
    pub(super) groups_now: GroupsNow<'a>,
    pub(super) now_iso: &'a str,
}

/// Whether the signer of the verified `target.proof` is an admin through its path as it is now.
///
/// They have to be in the organization as well: nobody can take a person off a folder that
/// is gone, so its last state still lists one who has left since. If this device has
/// verified a later state of a folder above the deleted one, reads the lowest of these
/// once. If that does not settle it, the answer is no.
///
/// # Errors
/// Returns [`SyncError::Keying`] if that folder is not valid, or if its history leads to
/// another state than the one in `target.proof`, both of which are recorded as a security
/// incident, or another [`SyncError`] if the server cannot be asked or wants a second
/// factor first.
pub(super) fn signer_is_still_admin<S, H, K, C, R>(
    ports: &mut DeletionStandingPorts<'_, '_, S, H, K, C, R>,
    target: &DeletionStandingTarget<'_>,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let Some(signer) = target.proof.signer_user_id.as_deref() else {
        return Ok(false);
    };
    let members = target.groups_now.policies.get(target.groups_now.members_id);
    if !members.is_some_and(|group| group.member_user_ids.iter().any(|id| id == signer)) {
        return Ok(false);
    }
    let path = target.proof.path.as_slice();
    let standing = match compare_path(
        ports.storage,
        path,
        OrganizationId::new(&target.folder.organization_id),
    ) {
        Ok(standing) => standing,
        // This device has not verified the root, so it knows none of the folders.
        Err(SyncError::MissingPurgeProof) => {
            return Ok(!knows_a_folder_of(ports.storage, path)?
                && allows_now(path, signer, target.groups_now)?);
        }
        Err(err) => return Err(err),
    };
    let Some(later) = standing.later_folder() else {
        return allows_now(path, signer, target.groups_now);
    };
    let mut step = FetchVerifiedProjectionStep::container(later.as_str());
    let mut warmed_users = StringSet::new();
    let mut lane_ports = crate::sync::transport::lane_ports::SyncLanePorts::new(
        ports.storage,
        ports.client,
        ports.crypto,
        ports.rng,
        ports.held,
    );
    let read = run_step_machine_blocking(ports.exec, &mut lane_ports, target.now_iso, |d, i| {
        step.step(d, i, &mut warmed_users)
    });
    let current = match read {
        Ok(current) => VerifiedCurrentFolder::from_verified_projection(&current, None)?,
        Err(err) if is_forbidden_error(&err) => return Ok(false),
        // A second factor is missing, or somebody has forged something.
        Err(err)
            if err.is_http_status(403)
                || matches!(
                    err,
                    SyncError::Keying(_)
                        | SyncError::TransparencyProofRefused(_)
                        | SyncError::TransparencySecurityViolation(_)
                ) =>
        {
            return Err(err);
        }
        Err(err) if err.is_temporary() => return Err(err),
        // It was deleted as well, or the server does not show all of it. Nobody could be
        // removed from the group if that stopped the change.
        Err(_) => return Ok(false),
    };
    match standing.check_older_ancestry(&current) {
        Ok(()) => {}
        // A verified folder comes with its whole history, so this does not happen.
        Err(SyncError::MissingPurgeProof) => return Ok(false),
        Err(SyncError::Keying(_)) => {
            let err = refusal(
                KeyingVerificationCode::Equivocation,
                "this device has verified another state of a folder on its path",
            );
            let proj_target = ProjectionTarget::DeletedContainer(target.folder.clone());
            record_projection_incident(
                ports.storage,
                &proj_target,
                ports.client.api_origin(),
                &err,
                target.now_iso,
            );
            return Err(err);
        }
        Err(err) => return Err(err),
    }
    let Some(path_now) = standing.brought_up_to(&current.heads) else {
        return Ok(false);
    };
    allows_now(&path_now, signer, target.groups_now)
}

/// Whether this device has verified any state of a folder on `path`.
fn knows_a_folder_of<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[CanonicalContainerHead],
) -> Result<bool, SyncError> {
    for head in path {
        if get_access_manifest_checkpoint(
            storage,
            "container",
            head.organization_id.as_str(),
            head.container_id.as_str(),
        )?
        .is_some()
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether `path` lets `signer` administer its last folder, with every group on it in its
/// state in `groups_now`. A group that is not in there gives nobody access.
fn allows_now(
    path: &[CanonicalContainerHead],
    signer: &str,
    groups_now: GroupsNow<'_>,
) -> Result<bool, SyncError> {
    let mut entries: Vec<Value> = path.iter().map(|head| head.entry().clone()).collect();
    for state in entries.iter_mut().filter_map(|it| it.get_mut("state")) {
        let heads = state.get_mut("referencedPrincipalHeads");
        if let Some(heads) = heads.and_then(Value::as_array_mut) {
            heads.retain_mut(|head| {
                let id = head.get("principalId").and_then(Value::as_str);
                let Some(group) = id.and_then(|id| groups_now.policies.get(id)) else {
                    return false;
                };
                *head = group.referenced_principal_head_json();
                true
            });
        }
    }
    container_path_allows_admin(
        VerifiedContainerPathSlice::from_verified(&entries),
        signer,
        groups_now.policies,
    )
}

#[cfg(test)]
#[path = "deletion_standing_tests.rs"]
mod tests;
