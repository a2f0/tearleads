//! Which access a user has along a verified container path.

use serde_json::Value;
use tearleads_client::repos::container_access::{
    access_level_rank, normalize_effective_access_level,
};
use tearleads_client::repos::listed_places::SignedDirectAccess;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::container::grants::{ContainerPath, container_path_access};
use tearleads_core::keying::enums::ContainerAccessLevel;
use tearleads_core::keying::principal::policy::PrincipalPolicyDirectory;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode, read_artifacts};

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

/// Builds canonical `{ manifestHash, state, principals }` path evidence using
/// `user_id`'s current membership in `group_policies` (keyed by `principal_id`).
pub(in crate::sync) fn build_current_group_path_evidence<'a>(
    path: &[Value],
    user_id: &str,
    required_org_id: Option<&str>,
    group_policies: impl IntoIterator<Item = &'a GroupPrincipalPolicyRef>,
) -> Result<Vec<Value>, SyncError> {
    let mut member_by_group: StringMap<bool> = StringMap::new();
    for pol in group_policies {
        let is_member = pol.member_user_ids.iter().any(|u| u == user_id);
        let _ = member_by_group.insert(pol.principal_id.clone(), is_member);
    }
    let mut path_evidence = Vec::with_capacity(path.len());
    for bundle in path {
        let state = bundle
            .get("state")
            .ok_or_else(|| SyncError::protocol("path bundle missing state"))?;
        let mh = bundle
            .get("manifestHash")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("path bundle missing manifestHash"))?;
        if let Some(org_id) = required_org_id
            && state.get("organizationId").and_then(Value::as_str) != Some(org_id)
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::ObjectMismatch,
                "Container author organization differs from the verified path",
            )));
        }
        let principals: Vec<Value> = state
            .get("referencedPrincipalHeads")
            .and_then(Value::as_array)
            .map(|heads| {
                heads
                    .iter()
                    .filter_map(|h| {
                        let ptype = h.get("principalType")?.as_str()?;
                        let pid = h.get("principalId")?.as_str()?;
                        let is_mem = member_by_group.get(pid).copied().unwrap_or(false);
                        Some(crate::json_arr![ptype, pid, is_mem])
                    })
                    .collect()
            })
            .unwrap_or_default();
        path_evidence.push(crate::json_obj! {
            "manifestHash": mh,
            "state": state,
            "principals": principals,
        });
    }
    Ok(path_evidence)
}

pub(super) struct SignedPathAccess {
    pub(super) container_id: String,
    pub(super) effective: &'static str,
    pub(super) direct: SignedDirectAccess,
}

#[inline(never)]
pub(super) fn container_path_effective_levels(
    path: &[Value],
    user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<Vec<SignedPathAccess>, SyncError> {
    if path.is_empty() || user_id.is_empty() {
        return Ok(Vec::new());
    }
    let path_evidence =
        build_current_group_path_evidence(path, user_id, None, group_policies.values())?;
    let ids: Vec<Option<String>> = path
        .iter()
        .map(|bundle| {
            bundle
                .pointer("/state/containerId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .collect();
    let path_art = artifact_from_json(&Value::Array(path_evidence))?;
    let user_art = artifact_from_json(&Value::String(user_id.to_owned()))?;
    let per_entry = read_artifacts(
        [(Some(&path_art), "path"), (Some(&user_art), "user_id")],
        |[path, user]| {
            let path = ContainerPath::read(path)?;
            let access =
                container_path_access(path.entries(), user, Some("container"), None, None)?;
            let mut out = Vec::with_capacity(access.container_levels.len());
            for entry_level in access.container_levels {
                let parsed =
                    entry_level.and_then(|lvl| lvl.as_string()?.well_formed().map(str::to_owned));
                out.push(parsed);
            }
            Ok(out)
        },
    )??;
    let mut running: Option<&'static str> = None;
    let mut resolved = Vec::with_capacity(ids.len());
    for (id_opt, entry_level) in ids.into_iter().zip(per_entry) {
        let direct = entry_level.as_deref().map(normalize_effective_access_level);
        if let Some(level) = direct
            && running.is_none_or(|cur| access_level_rank(level) > access_level_rank(cur))
        {
            running = Some(level);
        }
        if let (Some(container_id), Some(effective)) = (id_opt, running) {
            resolved.push(SignedPathAccess {
                container_id,
                effective,
                direct: SignedDirectAccess::from_option(direct),
            });
        }
    }
    Ok(resolved)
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
