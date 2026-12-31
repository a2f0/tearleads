//! Which access a user has along a verified container path.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::container_access::{
    access_level_rank, confirm_container_signed_access, normalize_effective_access_level,
};
use tearleads_client::repos::listed_places::SignedDirectAccess;
use tearleads_client::repos::org_ops::read_org_sync_pause_state;
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::container::grants::{ContainerPath, container_path_access};
use tearleads_core::keying::enums::ContainerAccessLevel;
use tearleads_core::keying::principal::policy::PrincipalPolicyDirectory;
use tearleads_core::keying::read_artifacts;

use crate::sync::crawl::places::path_access_parse::VerifiedPathArrayJson;
pub(in crate::sync) use crate::sync::crawl::places::path_access_parse::{
    VerifiedAccessProjectionRef, VerifiedContainerPathSlice, build_current_group_path_evidence,
};
use crate::sync::crawl::refused_moves;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::runner::executor_authz::build_optional_policies;
use crate::sync::runner::executor_types::SignedAccessSideEffects;
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;
use crate::sync::{SyncError, artifact_from_json, artifact_undefined};

/// Resolves the caller's verified effective access level along `ctr_proj` via
/// `tearleads-core`'s canonical `container_path_access` resolver (identical to
/// `@tearleads/crypto` / TS SDK), checking both direct user grants and
/// referenced group principal policies and requiring at least `write`.
#[inline(never)]
pub(in crate::sync) fn resolve_verified_container_write_access_level(
    ctr_proj: VerifiedContainerProjectionRef<'_>,
    user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<&'static str, SyncError> {
    let path = VerifiedPathArrayJson::from_projection(ctr_proj)?;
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
pub(in crate::sync) fn container_path_allows_write(
    path: VerifiedContainerPathSlice<'_>,
    user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<bool, SyncError> {
    let path = path.to_path_array_json();
    let level = container_path_level(&path, user_id, None, None, group_policies)?;
    Ok(matches!(level.as_deref(), Some("admin" | "write")))
}

/// [`container_path_allows_write`] for what only an admin may do.
///
/// # Errors
/// Returns [`SyncError::Keying`] if the path or a policy it needs is unsound.
pub(in crate::sync) fn container_path_allows_admin(
    path: VerifiedContainerPathSlice<'_>,
    user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<bool, SyncError> {
    let path = path.extract_path_array_json()?;
    let label = Some("container");
    let level = container_path_level(&path, user_id, label, None, group_policies)?;
    Ok(level.as_deref() == Some("admin"))
}

pub(in crate::sync) struct SignedPathAccess {
    pub(in crate::sync) container_id: String,
    pub(in crate::sync) effective: &'static str,
    pub(in crate::sync) direct: SignedDirectAccess,
}

#[inline(never)]
pub(in crate::sync) fn container_path_effective_levels(
    path: VerifiedContainerPathSlice<'_>,
    user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<Vec<SignedPathAccess>, SyncError> {
    if path.is_empty() || user_id.is_empty() || path.has_unloaded_granted_group(group_policies) {
        return Ok(Vec::new());
    }
    let path_evidence =
        build_current_group_path_evidence(path.as_slice(), user_id, None, group_policies.values())?;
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
    let mut resolved = Vec::with_capacity(per_entry.len());
    for (idx, entry_level) in per_entry.into_iter().enumerate() {
        let direct = entry_level.as_deref().map(normalize_effective_access_level);
        if let Some(level) = direct
            && running.is_none_or(|cur| access_level_rank(level) > access_level_rank(cur))
        {
            running = Some(level);
        }
        if let (Some(container_id), Some(effective)) = (path.container_id_at(idx), running) {
            resolved.push(SignedPathAccess {
                container_id: container_id.to_owned(),
                effective,
                direct: SignedDirectAccess::from_option(direct),
            });
        }
    }
    Ok(resolved)
}

/// Computes and persists the caller's verified `effective_access_level` along
/// every accessible node of a verified signed container `path`, waking any
/// parked refused folder moves whose verified access was restored.
#[inline(never)]
pub(in crate::sync) fn confirm_signed_container_path_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: VerifiedContainerPathSlice<'_>,
    caller_user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<SignedAccessSideEffects, SyncError> {
    let levels = container_path_effective_levels(path, caller_user_id, group_policies)?;
    if levels.is_empty() {
        return Ok(SignedAccessSideEffects::default());
    }
    let refs: Vec<(&str, &str, SignedDirectAccess)> = levels
        .iter()
        .map(|entry| (entry.container_id.as_str(), entry.effective, entry.direct))
        .collect();
    let effects = run_in_savepoint(storage, "confirm_signed_path_access", |tx| {
        let paused_org_ids = read_org_sync_pause_state(tx)?.paused;
        let waiting = refused_moves::list_moves_without_access(tx, &paused_org_ids)?;
        let access = confirm_container_signed_access(tx, &refs, &paused_org_ids, now_iso)?;
        let woken_folder_moves = !access.updated_container_ids.is_empty()
            && refused_moves::wake_for_restored_access(tx, &waiting, &paused_org_ids, now_iso)?;
        Ok(SignedAccessSideEffects {
            access_changed: access.any_changed(),
            woken_folder_moves,
        })
    })?;
    Ok(effects)
}

/// Persists verified caller access levels for all readable signed container
/// paths in an already-verified (or locally acknowledged) container or document
/// writer projection.
#[inline(never)]
pub(in crate::sync) fn confirm_signed_projection_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: VerifiedAccessProjectionRef<'_>,
    caller_user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    only_folders: Option<&crate::sync::mutations::projection_signers::Signatures>,
    now_iso: &str,
) -> Result<SignedAccessSideEffects, SyncError> {
    let mut effects = SignedAccessSideEffects::default();
    if caller_user_id.is_empty() {
        return Ok(effects);
    }
    for idx in 0..projection.path_count() {
        if let Some(path) = projection.verified_path_at(idx, only_folders) {
            effects.merge(confirm_signed_container_path_access(
                storage,
                path,
                caller_user_id,
                group_policies,
                now_iso,
            )?);
        }
    }
    Ok(effects)
}

#[inline(never)]
fn container_path_level(
    path: &VerifiedPathArrayJson,
    user_id: &str,
    label: Option<&str>,
    minimum: Option<ContainerAccessLevel>,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<Option<String>, SyncError> {
    let path_art = artifact_from_json(path.as_value())?;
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
