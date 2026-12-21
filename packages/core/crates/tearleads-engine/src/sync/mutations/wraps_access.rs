//! Container author access verification (`assertContainerAuthorAccess` parity)
//! and signed-lineage historical epoch collection.

use serde_json::Value;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::container::grants::{ContainerPath, container_path_access};
use tearleads_core::keying::enums::ContainerAccessLevel;
use tearleads_core::keying::{
    JsString, JsValue, KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode, read_artifacts,
};

use super::super::{SyncError, artifact_from_json};
use super::author::GroupPrincipalPolicyRef;

fn build_author_path_evidence(
    projection: &Value,
    author_user_id: &str,
    author_organization_id: &str,
    group_policies: &[GroupPrincipalPolicyRef],
) -> Result<Vec<Value>, SyncError> {
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .ok_or_else(|| SyncError::protocol("projection missing non-empty path"))?;
    let mut member_by_group: tearleads_core::canonical::StringMap<bool> =
        tearleads_core::canonical::StringMap::new();
    for pol in group_policies {
        let is_member = pol.member_user_ids.iter().any(|u| u == author_user_id);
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
        if state.get("organizationId").and_then(Value::as_str) != Some(author_organization_id) {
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

/// Verifies that `author_user_id` holds at least `minimum_access` (`Write` or
/// `Admin`) on the verified container path in `projection`, returning the
/// resolved [`ContainerAccessLevel`].
///
/// # Errors
/// Returns [`SyncError::Keying`] (`ObjectMismatch`) on cross-org paths,
/// [`SyncError::ContainerAuthorAccess`] when access is insufficient, or
/// [`SyncError::Protocol`] if the projection is malformed.
pub fn resolve_author_access_on_projection(
    projection: &Value,
    author_user_id: &str,
    author_organization_id: &str,
    minimum_access: ContainerAccessLevel,
    group_policies: &[GroupPrincipalPolicyRef],
) -> Result<ContainerAccessLevel, SyncError> {
    let path_evidence = build_author_path_evidence(
        projection,
        author_user_id,
        author_organization_id,
        group_policies,
    )?;
    let path_art = artifact_from_json(&Value::Array(path_evidence))?;
    let user_art = artifact_from_json(&Value::String(author_user_id.to_owned()))?;
    let res = read_artifacts(
        [(Some(&path_art), "path"), (Some(&user_art), "userId")],
        |[path_v, user_v]| {
            let parsed = ContainerPath::read(path_v)?;
            let access = container_path_access(
                parsed.entries(),
                user_v,
                Some("container mutation"),
                Some(minimum_access),
                None,
            )?;
            let resolved = match access
                .level
                .and_then(JsValue::as_string)
                .and_then(JsString::well_formed)
            {
                Some("admin") => ContainerAccessLevel::Admin,
                Some("write") => ContainerAccessLevel::Write,
                Some("read") => ContainerAccessLevel::Read,
                _ => minimum_access,
            };
            Ok::<_, KeyingRefusal>(resolved)
        },
    )?;
    match res {
        Ok(level) => Ok(level),
        Err(refusal)
            if matches!(
                refusal.kind,
                KeyingRefusalKind::Verification(KeyingVerificationCode::Unauthorized)
            ) =>
        {
            Err(SyncError::ContainerAuthorAccess(refusal.message))
        }
        Err(refusal) => Err(SyncError::Keying(refusal)),
    }
}

/// Verifies that `author_user_id` holds at least `minimum_access` (`Write` or
/// `Admin`) on the verified container path in `projection`, matching
/// `assertContainerAuthorAccess` (`authorAccess.ts`) via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError::Keying`] (`ObjectMismatch`) on cross-org paths,
/// [`SyncError::ContainerAuthorAccess`] when access is insufficient, or
/// [`SyncError::Protocol`] if the projection is malformed.
pub fn assert_author_access_on_projection(
    projection: &Value,
    author_user_id: &str,
    author_organization_id: &str,
    minimum_access: ContainerAccessLevel,
    group_policies: &[GroupPrincipalPolicyRef],
) -> Result<(), SyncError> {
    let _ = resolve_author_access_on_projection(
        projection,
        author_user_id,
        author_organization_id,
        minimum_access,
        group_policies,
    )?;
    Ok(())
}

/// Collects all distinct historical `containerKeyEpochId` values named by
/// `containerManifestHistory` across `projection` for `target_container_id`,
/// excluding `current_epoch_id`.
#[must_use]
pub fn collect_signed_history_epoch_ids(
    projection: &Value,
    target_container_id: &str,
    current_epoch_id: &str,
) -> StringSet {
    let mut ids = StringSet::new();
    if let Some(keks) = projection.get("containerKeks").and_then(Value::as_array) {
        for kek in keks {
            if let Some(hist) = kek
                .get("containerManifestHistory")
                .and_then(Value::as_array)
            {
                for bundle in hist {
                    let st = bundle.get("state");
                    if st
                        .and_then(|s| s.get("containerId"))
                        .and_then(Value::as_str)
                        == Some(target_container_id)
                        && let Some(ep_id) = st
                            .and_then(|s| s.get("containerKeyEpochId"))
                            .and_then(Value::as_str)
                        && ep_id != current_epoch_id
                    {
                        let _ = ids.insert(ep_id.to_owned());
                    }
                }
            }
        }
    }
    ids
}
