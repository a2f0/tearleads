//! Container author access verification (`assertContainerAuthorAccess` parity)
//! and signed-lineage historical epoch collection.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_core::keying::container::grants::{
    ContainerPath, require_container_path_user_access,
};
use tearleads_core::keying::enums::ContainerAccessLevel;
use tearleads_core::keying::{
    KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode, read_artifacts,
};

use super::super::{SyncError, artifact_from_json};
use super::author::GroupPrincipalPolicyRef;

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
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .ok_or_else(|| SyncError::Protocol("projection missing non-empty path".to_owned()))?;
    let mut member_by_group: BTreeMap<&str, bool> = BTreeMap::new();
    for pol in group_policies {
        let is_member = pol.member_user_ids.iter().any(|u| u == author_user_id);
        let _ = member_by_group.insert(pol.principal_id.as_str(), is_member);
    }

    let mut path_evidence = Vec::with_capacity(path.len());
    for bundle in path {
        let state = bundle
            .get("state")
            .ok_or_else(|| SyncError::Protocol("path bundle missing state".to_owned()))?;
        let mh = bundle
            .get("manifestHash")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::Protocol("path bundle missing manifestHash".to_owned()))?;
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
                        Some(json!([ptype, pid, is_mem]))
                    })
                    .collect()
            })
            .unwrap_or_default();
        path_evidence.push(json!({
            "manifestHash": mh,
            "state": state,
            "principals": principals,
        }));
    }

    let path_art = artifact_from_json(&Value::Array(path_evidence))?;
    let user_art = artifact_from_json(&Value::String(author_user_id.to_owned()))?;
    let res = read_artifacts(
        [(Some(&path_art), "path"), (Some(&user_art), "userId")],
        |[path_v, user_v]| {
            let parsed = ContainerPath::read(path_v)?;
            require_container_path_user_access(
                parsed.entries(),
                "container mutation",
                minimum_access,
                user_v,
                None,
            )
        },
    )?;
    match res {
        Ok(()) => Ok(()),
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

/// Collects all distinct historical `containerKeyEpochId` values named by
/// `containerManifestHistory` across `projection` for `target_container_id`,
/// excluding `current_epoch_id`.
#[must_use]
pub fn collect_signed_history_epoch_ids(
    projection: &Value,
    target_container_id: &str,
    current_epoch_id: &str,
) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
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
