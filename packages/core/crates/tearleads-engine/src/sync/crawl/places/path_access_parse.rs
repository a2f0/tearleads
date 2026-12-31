//! Wire-boundary parsers and verified container-path slice wrappers consumed by
//! `container_path_access` and `container_roles`.

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::runner::executor_authz::extract_verified_container_path_json;
use crate::sync::runner::parse::VerifiedPathProjectionRef;
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;

/// Zero-cost borrowed view over an already-verified or locally acknowledged
/// container or document projection whose signed paths may be persisted as
/// verified caller access levels.
///
/// Precondition: callers must only construct this wrapper from a projection
/// that has passed cryptographic signature verification (or from a locally
/// acknowledged write projection). Never wrap unverified wire responses.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct VerifiedAccessProjectionRef<'a>(&'a Value);

impl<'a> VerifiedAccessProjectionRef<'a> {
    /// Attests that `projection` is a verified or locally acknowledged
    /// container or document projection safe for signed-access persistence.
    #[must_use]
    pub(in crate::sync) const fn from_verified(projection: &'a Value) -> Self {
        Self(projection)
    }

    /// Returns the `idx`-th readable signed container path carried by verified
    /// `self` if it satisfies `only_folders`.
    #[inline(never)]
    #[must_use]
    pub(in crate::sync) fn verified_path_at(
        self,
        idx: usize,
        only_folders: Option<&Signatures>,
    ) -> Option<VerifiedContainerPathSlice<'a>> {
        let path = if self.0.get("documentManifest").is_some() {
            let entry = array_field(self.0, "authorizingContainerPaths")?.get(idx)?;
            array_field(entry, "path")?
        } else if idx == 0 {
            array_field(self.0, "path")?
        } else {
            return None;
        };
        path_verified_by_signatures(path, only_folders)
            .then_some(VerifiedContainerPathSlice::from_verified(path))
    }

    /// Returns the number of candidate container paths carried by `self`
    /// (`authorizingContainerPaths.len()` for document projections, or `1`/`0`
    /// for container projections).
    #[must_use]
    pub(in crate::sync) fn path_count(self) -> usize {
        if self.0.get("documentManifest").is_some() {
            array_field(self.0, "authorizingContainerPaths").map_or(0, <[Value]>::len)
        } else {
            usize::from(array_field(self.0, "path").is_some())
        }
    }
}

fn array_field<'a>(value: &'a Value, field: &str) -> Option<&'a [Value]> {
    value
        .get(field)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
}

/// Zero-cost borrowed slice over a verified container path (`[root, ..., leaf]`)
/// whose bundles or canonical path entries are checked for access level.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct VerifiedContainerPathSlice<'a>(&'a [Value]);

impl<'a> VerifiedContainerPathSlice<'a> {
    /// Wraps a verified container path slice (either manifest bundles or
    /// canonical `{ manifestHash, state, principals }` path entries).
    #[must_use]
    pub(in crate::sync) const fn from_verified(path: &'a [Value]) -> Self {
        Self(path)
    }

    /// Returns the underlying slice of JSON path items.
    #[must_use]
    pub(in crate::sync) const fn as_slice(self) -> &'a [Value] {
        self.0
    }

    /// Returns `true` when the path slice contains no entries.
    #[must_use]
    pub(in crate::sync) const fn is_empty(self) -> bool {
        self.0.is_empty()
    }

    /// Clones canonical path entries into a JSON array for `tearleads-core`
    /// `container_path_access` evaluation.
    #[must_use]
    pub(in crate::sync) fn to_path_array_json(self) -> VerifiedPathArrayJson {
        VerifiedPathArrayJson(Value::Array(self.0.to_vec()))
    }

    /// Extracts canonical `{ manifestHash, state, principals }` path entries
    /// from raw verified container manifest bundles.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if any bundle lacks `manifestHash` or `state`.
    pub(in crate::sync) fn extract_path_array_json(
        self,
    ) -> Result<VerifiedPathArrayJson, SyncError> {
        let wrapped = crate::json_obj! { "path": self.0 };
        extract_verified_container_path_json(VerifiedPathProjectionRef::from_verified(&wrapped))
            .map(VerifiedPathArrayJson)
    }

    /// Returns `true` iff every bundle on the path carries a string `manifestHash`.
    #[must_use]
    pub(in crate::sync) fn all_bundles_have_manifest_hash(self) -> bool {
        self.0
            .iter()
            .all(|bundle| bundle.get("manifestHash").and_then(Value::as_str).is_some())
    }

    /// Returns `true` if any node on the path grants access to a group whose
    /// cited policy head is absent or stale relative to `group_policies`.
    #[must_use]
    pub(in crate::sync) fn has_unloaded_granted_group(
        self,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
    ) -> bool {
        self.0
            .iter()
            .any(|bundle| node_has_unloaded_granted_group(bundle, group_policies))
    }

    /// Extracts the non-empty `state.containerId` of the bundle at `idx`.
    #[must_use]
    pub(in crate::sync) fn container_id_at(self, idx: usize) -> Option<&'a str> {
        self.0
            .get(idx)?
            .get("state")?
            .get("containerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    }
}

/// Owned canonical JSON array (`[{ manifestHash, state, principals }]`) ready
/// for `tearleads-core`'s `ContainerPath::read`.
#[derive(Debug)]
pub(in crate::sync) struct VerifiedPathArrayJson(Value);

impl VerifiedPathArrayJson {
    /// Extracts the canonical path JSON array from a verified container projection.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if the projection lacks a valid path.
    pub(in crate::sync) fn from_projection(
        projection: VerifiedContainerProjectionRef<'_>,
    ) -> Result<Self, SyncError> {
        extract_verified_container_path_json(VerifiedPathProjectionRef::from_verified(
            projection.as_value(),
        ))
        .map(Self)
    }

    #[must_use]
    pub(in crate::sync) const fn as_value(&self) -> &Value {
        &self.0
    }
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
    build_path_evidence_with_membership(path, required_org_id, &member_by_group)
}

#[inline(never)]
fn build_path_evidence_with_membership(
    path: &[Value],
    required_org_id: Option<&str>,
    member_by_group: &StringMap<bool>,
) -> Result<Vec<Value>, SyncError> {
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
        let mut principals = Vec::new();
        if let Some(heads) = array_field(state, "referencedPrincipalHeads") {
            for h in heads {
                if let (Some(ptype), Some(pid)) = (
                    h.get("principalType").and_then(Value::as_str),
                    h.get("principalId").and_then(Value::as_str),
                ) {
                    let is_mem = member_by_group.get(pid).copied().unwrap_or(false);
                    principals.push(crate::json_arr![ptype, pid, is_mem]);
                }
            }
        }
        path_evidence.push(crate::json_obj! {
            "manifestHash": mh,
            "state": state,
            "principals": principals,
        });
    }
    Ok(path_evidence)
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
    let cited_heads = array_field(state, "referencedPrincipalHeads").unwrap_or(&[]);
    array_field(state, "directGrants").is_some_and(|grants| {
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
            cited_heads.iter().any(|head| {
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

fn path_verified_by_signatures(path: &[Value], only_folders: Option<&Signatures>) -> bool {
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

#[cfg(test)]
#[path = "path_access_parse_tests.rs"]
mod tests;
