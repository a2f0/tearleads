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
use crate::sync::crawl::container_path_access::container_path_allows_admin;
use crate::sync::deletions::purge_path::{compare_path, path_of};
use crate::sync::deletions::purge_standing::identity_of;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::is_forbidden_error;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_http::run_step_machine_blocking;
use crate::sync::steps::policy::step_projection::{FetchVerifiedProjectionStep, ProjectionTarget};
use crate::sync::steps::policy::step_projection_signers::record_projection_incident;

/// Whether the signer of the verified `proof` is an admin through its path as it is now.
///
/// They have to be in the organization as well: nobody can take a person off a folder that
/// is gone, so its last state still lists one who has left since. If this device has
/// verified a later state of a folder above the deleted one, reads the lowest of these
/// once. If that does not settle it, the answer is no.
///
/// # Errors
/// Returns [`SyncError::Keying`] if that folder is not valid, or if its history leads to
/// another state than the one in `proof`, both of which are recorded as a security
/// incident, or another [`SyncError`] if the server cannot be asked or wants a second
/// factor first.
#[allow(clippy::too_many_arguments)]
pub(super) fn signer_is_still_admin<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    folder: &DeletedFolder,
    proof: &Value,
    groups_now: GroupsNow<'_>,
    now_iso: &str,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let signer = proof.pointer("/deletion/event/event/signerUserId");
    let Some(signer) = signer.and_then(Value::as_str) else {
        return Ok(false);
    };
    let members = groups_now.policies.get(groups_now.members_id);
    if !members.is_some_and(|group| group.member_user_ids.iter().any(|id| id == signer)) {
        return Ok(false);
    }
    let path = path_of(proof);
    let standing = match compare_path(storage, path, &folder.organization_id) {
        Ok(standing) => standing,
        // This device has not verified the root, so it knows none of the folders.
        Err(SyncError::MissingPurgeProof) => {
            return Ok(!knows_a_folder_of(storage, path)? && allows_now(path, signer, groups_now)?);
        }
        Err(err) => return Err(err),
    };
    let Some(later) = standing.later_folder() else {
        return allows_now(path, signer, groups_now);
    };
    let mut step = FetchVerifiedProjectionStep::container(later);
    let mut warmed_users = StringSet::new();
    let read = run_step_machine_blocking(
        exec,
        storage,
        client,
        crypto,
        rng,
        held,
        now_iso,
        |deps, incoming| step.step(deps, incoming, &mut warmed_users),
    );
    let current = match read {
        Ok(current) => current,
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
            let target = ProjectionTarget::DeletedContainer(folder.clone());
            record_projection_incident(storage, &target, client.api_origin(), &err, now_iso);
            return Err(err);
        }
        Err(err) => return Err(err),
    }
    let Some(path_now) = standing.brought_up_to(path_of(&current)) else {
        return Ok(false);
    };
    allows_now(&path_now, signer, groups_now)
}

/// Whether this device has verified any state of a folder on `path`.
fn knows_a_folder_of<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[Value],
) -> Result<bool, SyncError> {
    for state in path {
        let (id, organization_id, _, _) = identity_of(state, "containerId")?;
        if get_access_manifest_checkpoint(storage, "container", organization_id, id)?.is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether `path` lets `signer` administer its last folder, with every group on it in its
/// state in `groups_now`. A group that is not in there gives nobody access.
fn allows_now(path: &[Value], signer: &str, groups_now: GroupsNow<'_>) -> Result<bool, SyncError> {
    let mut path = path.to_vec();
    for state in path.iter_mut().filter_map(|it| it.get_mut("state")) {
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
    container_path_allows_admin(&path, signer, groups_now.policies)
}

#[cfg(test)]
#[path = "deletion_standing_tests.rs"]
mod tests;
