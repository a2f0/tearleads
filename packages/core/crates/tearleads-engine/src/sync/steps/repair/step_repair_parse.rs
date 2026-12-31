//! Explicit wire-JSON parsing boundary for verified container projections,
//! staged carried-rekey chunk payloads, and cited group policy heads in
//! `sync/steps/repair/`.

use serde_json::Value;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::mutations::stale_levels::{container_id, path_states};
use crate::sync::runner::executor::projection_org_id;
use crate::sync::trust::named_identity::named_devices;
use crate::sync::trust::principal_sync::ExpectedPrincipalHead;

/// Borrowed view over a verified container writer projection (or path prefix)
/// consumed by ancestor KEK repair and recipient refresh helpers.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct VerifiedContainerProjectionRef<'a>(&'a Value);

impl<'a> VerifiedContainerProjectionRef<'a> {
    /// Wraps an already-verified container projection JSON object.
    #[must_use]
    pub(in crate::sync) const fn from_verified(projection: &'a Value) -> Self {
        Self(projection)
    }

    /// Returns the underlying projection JSON for downstream verification or planning helpers.
    #[must_use]
    pub(in crate::sync) const fn as_value(self) -> &'a Value {
        self.0
    }

    /// Resolves the projection's organization ID (`organizationId` or leaf `state.organizationId`).
    #[must_use]
    pub(in crate::sync) fn organization_id(self) -> Option<&'a str> {
        projection_org_id(self.0)
    }

    /// Returns the top-level `organizationId` field when present as a string.
    #[must_use]
    pub(in crate::sync) fn top_organization_id(self) -> Option<&'a str> {
        self.0.get("organizationId").and_then(Value::as_str)
    }

    /// Extracts the required signed `organizationId` from the leaf `path` state.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if the leaf signed state or `organizationId` is missing.
    pub(in crate::sync) fn stale_leaf_org_id(self) -> Result<&'a str, SyncError> {
        let leaf_state = self
            .0
            .get("path")
            .and_then(Value::as_array)
            .and_then(|path| path.last()?.get("state"))
            .ok_or_else(|| {
                SyncError::protocol("stale container projection missing signed state")
            })?;
        req_field(leaf_state, "organizationId", "stale container state")
    }

    /// Yields direct-grant subject IDs matching `subject_type` on the leaf container state.
    pub(in crate::sync) fn direct_grant_ids(
        self,
        subject_type: &'static str,
    ) -> impl Iterator<Item = &'a str> {
        leaf_direct_grants(self.0)
            .iter()
            .filter_map(move |grant| grant_subject_id(grant, subject_type))
    }

    /// Returns the device head hash named for `user_id` on this projection, if any.
    #[must_use]
    pub(in crate::sync) fn named_devices_for(self, user_id: &str) -> Option<&'a str> {
        named_devices(self.0, user_id)
    }

    /// Yields container IDs along the verified projection path from root to leaf.
    pub(in crate::sync) fn container_ids(self) -> impl Iterator<Item = &'a str> {
        path_states(self.0).filter_map(container_id)
    }

    /// Returns whether `author` holds a direct `write` or `admin` user grant on any
    /// path bundle strictly below `stale_level_id`. Group grants are excluded.
    #[must_use]
    pub(in crate::sync) fn has_direct_write_grant_below(
        self,
        stale_level_id: &str,
        author: &str,
    ) -> bool {
        let Some(path) = self.0.get("path").and_then(Value::as_array) else {
            return false;
        };
        let Some(pos) = path.iter().position(|bundle| {
            bundle.pointer("/state/containerId").and_then(Value::as_str) == Some(stale_level_id)
        }) else {
            return false;
        };
        path.get(pos + 1..)
            .is_some_and(|below| below.iter().any(|b| bundle_grants_direct_write(b, author)))
    }

    /// Visits each synthetic `{ "path": prefix }` projection strictly below `level_id`.
    pub(in crate::sync) fn for_each_prefix_below(
        self,
        level_id: &str,
        mut visit: impl FnMut(VerifiedContainerProjectionRef<'_>),
    ) {
        let levels = self
            .0
            .get("path")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        let is_level = |state: &Value| container_id(state) == Some(level_id);
        let pos = path_states(self.0).position(is_level);
        for depth in pos.map_or(levels.len(), |at| at + 2)..=levels.len() {
            let path = levels.get(..depth).unwrap_or(levels);
            let folder = crate::json_obj! { "path": path };
            visit(VerifiedContainerProjectionRef::from_verified(&folder));
        }
    }
}

#[inline(never)]
fn leaf_direct_grants(projection: &Value) -> &[Value] {
    projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|path| path.last())
        .and_then(|bundle| bundle.pointer("/state/directGrants"))
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

#[inline(never)]
fn grant_subject_id<'a>(grant: &'a Value, subject_type: &str) -> Option<&'a str> {
    (grant.get("subjectType").and_then(Value::as_str) == Some(subject_type))
        .then(|| grant.get("subjectId").and_then(Value::as_str))?
}

#[inline(never)]
fn bundle_grants_direct_write(bundle: &Value, author: &str) -> bool {
    bundle
        .pointer("/state/directGrants")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|grant| {
            let field = |name| grant.get(name).and_then(Value::as_str);
            matches!(field("accessLevel"), Some("write" | "admin"))
                && field("subjectType") == Some("user")
                && field("subjectId") == Some(author)
        })
}

/// Borrowed wire JSON body for a carried-rekey stage chunk upload request.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(super) struct StageChunkBodyWire<'a>(pub(super) &'a Value);

/// Parses a cited `"group"` [`ExpectedPrincipalHead`] from a wire JSON object.
#[must_use]
pub(in crate::sync) fn parse_group_head(head: &Value) -> Option<ExpectedPrincipalHead> {
    let text = |name| head.get(name).and_then(Value::as_str).map(str::to_owned);
    let number = |name| head.get(name).and_then(Value::as_u64);
    Some(ExpectedPrincipalHead {
        principal_type: text("principalType").filter(|kind| kind == "group")?,
        principal_id: text("principalId")?,
        version: number("version")?,
        key_epoch: number("keyEpoch")?,
        key_fingerprint: text("keyFingerprint")?,
        state_hash: text("stateHash")?,
    })
}

#[cfg(test)]
#[path = "step_repair_parse_tests.rs"]
mod tests;
