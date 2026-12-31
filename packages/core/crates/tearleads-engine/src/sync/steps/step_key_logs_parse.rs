//! Explicit wire-JSON parsing boundary for verified container KEK path
//! projections consumed by [`super::step_key_logs::HydrateContainerKeksStep`].

use serde_json::Value;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::proj::projections_logs_parse::ContainerKekLogEpochWire;
use crate::sync::projections::parse_container_kek_log_epochs;

/// Borrowed slice of raw container KEK log epoch JSON entries ready for typed parsing.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(super) struct RawKekLogEpochs<'a>(&'a [Value]);

impl<'a> RawKekLogEpochs<'a> {
    /// Wraps a borrowed slice of wire KEK log epoch entries.
    #[must_use]
    pub(super) const fn from_slice(entries: &'a [Value]) -> Self {
        Self(entries)
    }

    /// Parses the borrowed KEK log entries into typed [`ContainerKekLogEpochWire`] values.
    pub(super) fn parse_container_kek_epochs(
        self,
    ) -> Result<Vec<ContainerKekLogEpochWire>, SyncError> {
        parse_container_kek_log_epochs(self.0)
    }
}

/// Parsed leaf KEK level metadata extracted from a verified container path.
pub(super) struct LeafKekLevelMeta<'a> {
    pub(super) container_id: &'a str,
    pub(super) epoch_id: &'a str,
    pub(super) epoch: u32,
    pub(super) keyring: Option<&'a Value>,
}

/// Borrowed view over a verified container path projection inside
/// `authorizingContainerPaths`.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(super) struct VerifiedContainerPathRef<'a>(&'a Value);

impl<'a> VerifiedContainerPathRef<'a> {
    /// Wraps an already-verified container path projection JSON object.
    #[must_use]
    pub(super) const fn from_verified(path_proj: &'a Value) -> Self {
        Self(path_proj)
    }

    fn container_keks(self) -> Option<&'a [Value]> {
        self.0
            .get("containerKeks")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
    }

    /// Returns the underlying projection JSON for KEK path unwrapping.
    #[must_use]
    pub(super) const fn as_value(self) -> &'a Value {
        self.0
    }

    /// Returns the optional `(containerId, containerKeyEpoch)` hint on the leaf KEK level.
    #[must_use]
    pub(super) fn leaf_hint(self) -> (Option<&'a str>, Option<u32>) {
        let leaf = self.container_keks().and_then(|arr| arr.last());
        let cid = leaf
            .and_then(|k| k.get("containerId"))
            .and_then(Value::as_str);
        let epoch = leaf
            .and_then(|k| k.get("containerKeyEpoch"))
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok());
        (cid, epoch)
    }

    /// Parses the required leaf KEK level metadata (`containerId`, `containerKeyEpochId`,
    /// positive `u32` `containerKeyEpoch`, and optional `keyring`).
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `containerKeks` is missing/empty or
    /// any required leaf field is missing or out of range.
    pub(super) fn parse_leaf_kek_meta(self) -> Result<LeafKekLevelMeta<'a>, SyncError> {
        let keks = self
            .container_keks()
            .filter(|a| !a.is_empty())
            .ok_or_else(|| SyncError::protocol("container projection missing containerKeks"))?;
        let leaf = keks
            .last()
            .ok_or_else(|| SyncError::protocol("container projection missing leaf KEK"))?;
        let container_id = req_field(leaf, "containerId", "leaf containerKek")?;
        let epoch_id = req_field(leaf, "containerKeyEpochId", "leaf containerKek")?;
        let epoch = u32::try_from(
            leaf.get("containerKeyEpoch")
                .and_then(Value::as_u64)
                .filter(|&e| e >= 1)
                .ok_or_else(|| {
                    SyncError::protocol("leaf containerKek missing containerKeyEpoch")
                })?,
        )
        .map_err(|_| SyncError::protocol("containerKeyEpoch exceeds u32"))?;
        Ok(LeafKekLevelMeta {
            container_id,
            epoch_id,
            epoch,
            keyring: leaf.get("keyring"),
        })
    }

    /// Visits every ancestor KEK level above the leaf that carries string
    /// `(containerId, containerKeyEpochId)` fields.
    pub(super) fn for_each_ancestor_kek(self, mut visit: impl FnMut(&'a str, &'a str)) {
        let Some(keks) = self.container_keks() else {
            return;
        };
        for anc in keks.iter().take(keks.len().saturating_sub(1)) {
            if let (Some(cid), Some(ep_id)) = (
                anc.get("containerId").and_then(Value::as_str),
                anc.get("containerKeyEpochId").and_then(Value::as_str),
            ) {
                visit(cid, ep_id);
            }
        }
    }
}

#[cfg(test)]
#[path = "step_key_logs_parse_tests.rs"]
mod tests;
