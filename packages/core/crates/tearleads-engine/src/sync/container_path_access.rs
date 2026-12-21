//! Which access a user has along a verified container path.

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::container::grants::{ContainerPath, container_path_access};
use tearleads_core::keying::enums::ContainerAccessLevel;
use tearleads_core::keying::principal::policy::PrincipalPolicyDirectory;
use tearleads_core::keying::read_artifacts;

use super::executor_authz::{build_optional_policies, extract_verified_container_path_json};
use super::mutations::author::GroupPrincipalPolicyRef;
use super::{SyncError, artifact_from_json, artifact_undefined};

/// Resolves the caller's verified effective access level along `ctr_proj` via
/// `tearleads-core`'s canonical `container_path_access` resolver (identical to
/// `@tearleads/crypto` / TS SDK), checking both direct user grants and
/// referenced group principal policies and requiring at least `write`.
pub(super) fn resolve_verified_container_write_access_level(
    ctr_proj: &Value,
    user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<&'static str, SyncError> {
    let path = extract_verified_container_path_json(ctr_proj)?;
    let write = Some(ContainerAccessLevel::Write);
    let level = container_path_level(&path, user_id, Some("container"), write, group_policies)
        .map_err(|e| SyncError::Crypto(format!("container path write access refused: {e}")))?;
    match level.as_deref() {
        Some("admin") => Ok("admin"),
        Some("write") => Ok("write"),
        other => Err(SyncError::Crypto(format!(
            "verified container path resolved unexpected write access level: {other:?}"
        ))),
    }
}

/// Whether `path`, root first, lets `user_id` write. Group membership is read
/// at the group states that the path references, so a later change of a group
/// or of a grant does not count.
///
/// # Errors
/// Returns [`SyncError::Keying`] if the path or a policy it needs is unsound.
pub(super) fn container_path_allows_write(
    path: &[Value],
    user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<bool, SyncError> {
    let path = Value::Array(path.to_vec());
    let level = container_path_level(&path, user_id, None, None, group_policies)?;
    Ok(matches!(level.as_deref(), Some("admin" | "write")))
}

/// [`container_path_allows_write`] for what only an admin may do.
///
/// # Errors
/// Returns [`SyncError::Keying`] if the path or a policy it needs is unsound.
pub(super) fn container_path_allows_admin(
    path: &[Value],
    user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<bool, SyncError> {
    let path = extract_verified_container_path_json(&crate::json_obj! { "path": path })?;
    let label = Some("container");
    let level = container_path_level(&path, user_id, label, None, group_policies)?;
    Ok(level.as_deref() == Some("admin"))
}

#[inline(never)]
fn container_path_level(
    path: &Value,
    user_id: &str,
    label: Option<&str>,
    minimum: Option<ContainerAccessLevel>,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<Option<String>, SyncError> {
    let path_art = artifact_from_json(path)?;
    let user_art = artifact_from_json(&Value::String(user_id.to_owned()))?;
    let policies_art = match build_optional_policies(group_policies) {
        Some(policies) => artifact_from_json(&policies)?,
        None => artifact_undefined(),
    };
    let level = read_artifacts(
        [
            (Some(&path_art), "path"),
            (Some(&user_art), "user_id"),
            (Some(&policies_art), "principal_policies"),
        ],
        |[path, user, policies]| {
            let path = ContainerPath::read(path)?;
            let policies = PrincipalPolicyDirectory::read(policies)?;
            let access =
                container_path_access(path.entries(), user, label, minimum, policies.as_ref())?;
            Ok(access
                .level
                .and_then(|level| level.as_string()?.well_formed().map(str::to_owned)))
        },
    )??;
    Ok(level)
}
