//! Explicit wire-JSON parsing and synthesis boundary for container mutation
//! workflows (`sync/mutations/workflows*.rs`).

use serde_json::Value;

use crate::sync::SyncError;
use crate::sync::mutations::projection_verify::ContainerProjectionWire;

fn direct_grants_json(projection: &Value) -> Option<&Value> {
    projection
        .get("path")
        .and_then(Value::as_array)?
        .last()?
        .pointer("/state/directGrants")
}

impl<'a> ContainerProjectionWire<'a> {
    /// Returns `true` when the leaf state's raw `directGrants` field matches
    /// `other`'s leaf state identically.
    #[must_use]
    pub(in crate::sync::mutations) fn same_direct_grants(self, other: Self) -> bool {
        direct_grants_json(self.as_raw()) == direct_grants_json(other.as_raw())
    }

    /// Parses `(path.len(), containerId)` from a recite candidate projection.
    #[inline(never)]
    pub(in crate::sync::mutations) fn path_depth_and_id(
        self,
    ) -> Result<(usize, &'a str), SyncError> {
        let depth = self
            .as_raw()
            .get("path")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| {
                SyncError::protocol("recite candidate projection missing non-empty path")
            })?
            .len();
        let cid = self
            .as_raw()
            .get("containerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SyncError::protocol("recite candidate projection missing containerId")
            })?;
        Ok((depth, cid))
    }

    /// Returns `true` when any container on this projection's `path` matches `pred`.
    pub(in crate::sync::mutations) fn path_contains_any(
        self,
        mut pred: impl FnMut(&str) -> bool,
    ) -> bool {
        self.as_raw()
            .get("path")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|bundle| bundle.pointer("/state/containerId").and_then(Value::as_str))
            .any(&mut pred)
    }
}

/// Owned, completed container access-manifest bundle loaded from local SQLite
/// checkpoints for pinned descendant recitation.
pub(in crate::sync::mutations) struct PinnedManifestBundle(Value);

impl PinnedManifestBundle {
    #[must_use]
    pub(in crate::sync::mutations) const fn from_complete_bundle(raw: Value) -> Self {
        Self(raw)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn container_id(&self) -> Option<&str> {
        bundle_state_str(&self.0, "containerId")
    }

    #[must_use]
    pub(in crate::sync::mutations) fn parent_container_id(&self) -> Option<&str> {
        bundle_state_str(&self.0, "parentContainerId")
    }
}

fn bundle_state_str<'a>(bundle: &'a Value, field: &str) -> Option<&'a str> {
    bundle.get("state")?.get(field)?.as_str()
}

fn leaf_already_cites_ancestors(path_bundles: &[PinnedManifestBundle]) -> bool {
    let (Some((leaf, ancestors)), Some(parent)) = (
        path_bundles.split_last(),
        path_bundles
            .len()
            .checked_sub(2)
            .and_then(|i| path_bundles.get(i)),
    ) else {
        return false;
    };
    if leaf.parent_container_id() != parent.container_id() {
        return false;
    }
    let Some(deps) = leaf
        .0
        .pointer("/event/event/dependencyManifestHashes")
        .and_then(Value::as_array)
    else {
        return false;
    };
    ancestors.iter().all(|anc| {
        anc.0
            .get("manifestHash")
            .and_then(Value::as_str)
            .is_some_and(|mh| deps.iter().any(|d| d.as_str() == Some(mh)))
    })
}

/// Builds a synthetic `ContainerWriterProjection` JSON object for re-citing a
/// locally pinned descendant when its leaf does not already cite every ancestor
/// manifest hash along `path_bundles`.
#[inline(never)]
#[must_use]
pub(in crate::sync::mutations) fn build_synth_recite_projection(
    organization_id: &str,
    container_id: &str,
    path_bundles: Vec<PinnedManifestBundle>,
) -> Option<Value> {
    if leaf_already_cites_ancestors(&path_bundles) {
        return None;
    }
    let container_keks: Vec<Value> = path_bundles
        .iter()
        .filter_map(|b| {
            let id = bundle_state_str(&b.0, "containerKeyEpochId").filter(|s| !s.is_empty())?;
            Some(crate::json_obj! { "containerKeyEpoch": 1, "containerKeyEpochId": id })
        })
        .collect();
    if container_keks.len() != path_bundles.len() {
        return None;
    }
    let path: Vec<Value> = path_bundles.into_iter().map(|b| b.0).collect();
    Some(crate::json_obj! {
        "containerId": container_id,
        "organizationId": organization_id,
        "path": path,
        "containerKeks": container_keks,
    })
}
