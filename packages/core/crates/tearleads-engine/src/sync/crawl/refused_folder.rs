//! Whether a folder that failed its check is a security incident, or only cannot be checked
//! without a group that could not be read.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::get_principal_policy_checkpoint;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::sync::runner::executor_principal_signers::collect_projection_group_refs;
use crate::sync::steps::policy::step_projection_checkpoints::keying_incident_code;
use crate::sync::trust::group_owners::check_stored_group_owners;

/// Why a rotation cannot accept `folder`. A signer who has access only through a
/// group that this look could not read looks like one without access. That is no
/// incident if the folder, or one above it in its path, grants write or admin
/// access to such a group. It stays an incident if any group referenced on the
/// projection fails ownership verification or belongs to another organization.
///
/// The folder failed its check, so the server may have made up the grants. That
/// decides only whether an incident is recorded: the folder is refused either
/// way, and the group keeps its key.
pub(crate) fn explain_refused_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    err: SyncError,
    folder: &Value,
    organization_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    unread_groups: &StringSet,
) -> SyncError {
    if keying_incident_code(&err) != Some("unauthorized") {
        return err;
    }
    if check_stored_group_owners(storage, folder, group_policies).is_err() {
        return err;
    }
    let mut group_refs = Vec::new();
    collect_projection_group_refs(folder, &mut group_refs);
    if group_refs
        .iter()
        .any(|target| target.organization_id != organization_id)
    {
        return err;
    }
    for group_id in direct_group_grants(folder).filter_map(|grant| grant.get("subjectId")?.as_str())
    {
        let Ok(known) = get_principal_policy_checkpoint(storage, "group", group_id) else {
            return err;
        };
        if known.is_some_and(|known| known.organization_id != organization_id) {
            return err;
        }
    }
    let unread = named_groups(folder).find(|group_id| unread_groups.contains(group_id));
    match unread {
        Some(group_id) => SyncError::Protocol(format!(
            "a folder cannot be checked without the group {group_id}, which could not be read: {err}"
        )),
        None => err,
    }
}

/// Every group grant on `folder` or on a folder above it.
fn direct_group_grants(folder: &Value) -> impl Iterator<Item = &Value> {
    let path = folder.get("path").and_then(Value::as_array);
    path.into_iter()
        .flatten()
        .filter_map(|above| above.pointer("/state/directGrants")?.as_array())
        .flatten()
        .filter(|grant| grant.get("subjectType").and_then(Value::as_str) == Some("group"))
}

/// The groups that have write or admin access to `folder` or to a folder above
/// it. A path or grants that cannot be read name none.
fn named_groups(folder: &Value) -> impl Iterator<Item = &str> {
    direct_group_grants(folder)
        .filter(|grant| {
            matches!(
                grant.get("accessLevel").and_then(Value::as_str),
                Some("write" | "admin")
            )
        })
        .filter_map(|grant| grant.get("subjectId")?.as_str())
}
