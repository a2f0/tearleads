//! Which access a user has along a verified container path.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::container_access::{
    access_level_rank, confirm_container_signed_access, normalize_effective_access_level,
};
use tearleads_client::repos::listed_places::SignedDirectAccess;
use tearleads_client::repos::org_ops::read_org_sync_pause_state;
use tearleads_client::repos::watermarks::get_document_lane_revalidation;
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::container::grants::{ContainerPath, container_path_access};
use tearleads_core::keying::enums::ContainerAccessLevel;
use tearleads_core::keying::principal::policy::PrincipalPolicyDirectory;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode, read_artifacts};

use crate::sync::crawl::refused_moves;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::runner::executor_authz::{
    build_optional_policies, extract_verified_container_path_json,
};
use crate::sync::runner::executor_types::SignedAccessSideEffects;
use crate::sync::{SyncError, artifact_from_json, artifact_undefined};

/// Resolves the caller's verified effective access level along `ctr_proj` via
/// `tearleads-core`'s canonical `container_path_access` resolver (identical to
/// `@tearleads/crypto` / TS SDK), checking both direct user grants and
/// referenced group principal policies and requiring at least `write`.
pub(in crate::sync) fn resolve_verified_container_write_access_level(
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
pub(in crate::sync) fn container_path_allows_write(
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
pub(in crate::sync) fn container_path_allows_admin(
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

pub(in crate::sync) struct SignedPathAccess {
    pub(in crate::sync) container_id: String,
    pub(in crate::sync) effective: &'static str,
    pub(in crate::sync) direct: SignedDirectAccess,
}

fn policy_covers_cited_group_head(
    policy: &GroupPrincipalPolicyRef,
    cited_version: u64,
    cited_state_hash: &str,
) -> bool {
    policy.version > cited_version
        || (policy.version == cited_version && policy.state_hash == cited_state_hash)
        || policy
            .historical_heads
            .iter()
            .any(|head| head.version == cited_version && head.state_hash == cited_state_hash)
}

fn node_has_unloaded_granted_group(
    bundle: &Value,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> bool {
    let Some(state) = bundle.get("state") else {
        return false;
    };
    let cited_heads = state
        .get("referencedPrincipalHeads")
        .and_then(Value::as_array);
    state
        .get("directGrants")
        .and_then(Value::as_array)
        .is_some_and(|grants| {
            grants.iter().any(|grant| {
                if grant.get("subjectType").and_then(Value::as_str) != Some("group") {
                    return false;
                }
                let Some(gid) = grant.get("subjectId").and_then(Value::as_str) else {
                    return false;
                };
                let Some(policy) = group_policies.get(gid) else {
                    return true;
                };
                cited_heads.into_iter().flatten().any(|head| {
                    head.get("principalType").and_then(Value::as_str) == Some("group")
                        && head.get("principalId").and_then(Value::as_str) == Some(gid)
                        && match (
                            head.get("version").and_then(Value::as_u64),
                            head.get("stateHash").and_then(Value::as_str),
                        ) {
                            (Some(version), Some(state_hash)) => {
                                !policy_covers_cited_group_head(policy, version, state_hash)
                            }
                            _ => false,
                        }
                })
            })
        })
}

fn path_verified_by_signatures(
    path: &[Value],
    only_folders: Option<&crate::sync::mutations::projection_signers::Signatures>,
) -> bool {
    let Some(sigs) = only_folders else {
        return true;
    };
    path.iter().all(|bundle| {
        bundle
            .get("manifestHash")
            .and_then(Value::as_str)
            .is_some_and(|mh| sigs.contains_folder(mh))
    })
}

#[inline(never)]
pub(in crate::sync) fn container_path_effective_levels(
    path: &[Value],
    user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<Vec<SignedPathAccess>, SyncError> {
    if path.is_empty() || user_id.is_empty() {
        return Ok(Vec::new());
    }
    if path
        .iter()
        .any(|bundle| node_has_unloaded_granted_group(bundle, group_policies))
    {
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

pub(in crate::sync) fn resolve_signed_access_revision<S: StoragePort + ?Sized>(
    tx: &mut S,
    path: &[Value],
    container_ids: &[&str],
    explicit: Option<&str>,
    now_iso: &str,
) -> Result<String, RepoError> {
    if let Some(rev) = explicit.filter(|s| !s.is_empty()) {
        return Ok(rev.to_owned());
    }
    let leaf_tag = path
        .last()
        .and_then(|b| b.get("manifestHash"))
        .and_then(Value::as_str)
        .and_then(|h| h.get(..16))
        .unwrap_or("path");
    let base = format!("signed-access:{leaf_tag}:{now_iso}");
    let mut candidate = base.clone();
    let mut seq = 1_u32;
    loop {
        let mut collides = false;
        for cid in container_ids {
            if get_document_lane_revalidation(tx, cid)?.is_some_and(|row| row.revision == candidate)
            {
                collides = true;
                break;
            }
        }
        if !collides {
            return Ok(candidate);
        }
        seq = seq.saturating_add(1);
        candidate = format!("{base}#{seq}");
    }
}

/// Computes and persists the caller's verified `effective_access_level` along
/// every accessible node of a verified signed container `path`, waking any
/// parked refused folder moves whose verified access was restored.
pub(in crate::sync) fn confirm_signed_container_path_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[Value],
    caller_user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    revalidation_revision: Option<&str>,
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
    let cids: Vec<&str> = levels
        .iter()
        .map(|entry| entry.container_id.as_str())
        .collect();
    let effects = run_in_savepoint(storage, "confirm_signed_path_access", |tx| {
        let rev = resolve_signed_access_revision(tx, path, &cids, revalidation_revision, now_iso)?;
        let paused_org_ids = read_org_sync_pause_state(tx)?.paused;
        let waiting = refused_moves::list_moves_without_access(tx, &paused_org_ids)?;
        let access = confirm_container_signed_access(tx, &refs, &paused_org_ids, &rev, now_iso)?;
        let woken_folder_moves = !access.updated_container_ids.is_empty()
            && refused_moves::wake_for_restored_access(tx, &waiting, &paused_org_ids, now_iso)?;
        Ok(SignedAccessSideEffects {
            access_changed: access.any_changed(),
            woken_folder_moves,
            roster_profile_admin_promoted_ids: access.roster_profile_admin_promoted_ids,
        })
    })?;
    Ok(effects)
}

/// Persists verified caller access levels for all readable signed container
/// paths in a verified container or document writer projection.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn confirm_signed_projection_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    caller_user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    only_folders: Option<&crate::sync::mutations::projection_signers::Signatures>,
    revalidation_revision: Option<&str>,
    now_iso: &str,
) -> Result<SignedAccessSideEffects, SyncError> {
    let mut effects = SignedAccessSideEffects::default();
    if caller_user_id.is_empty() {
        return Ok(effects);
    }
    if projection.get("documentManifest").is_some() {
        if let Some(paths) = projection
            .get("authorizingContainerPaths")
            .and_then(Value::as_array)
        {
            for entry in paths {
                if let Some(path) = entry.get("path").and_then(Value::as_array)
                    && path_verified_by_signatures(path, only_folders)
                {
                    effects.merge(confirm_signed_container_path_access(
                        storage,
                        path,
                        caller_user_id,
                        group_policies,
                        revalidation_revision,
                        now_iso,
                    )?);
                }
            }
        }
    } else if let Some(path) = projection.get("path").and_then(Value::as_array)
        && path_verified_by_signatures(path, only_folders)
    {
        effects.merge(confirm_signed_container_path_access(
            storage,
            path,
            caller_user_id,
            group_policies,
            revalidation_revision,
            now_iso,
        )?);
    }
    Ok(effects)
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
