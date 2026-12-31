//! Explicit wire-JSON parsing boundary for [`super::ManifestEpoch`].

use serde_json::Value;

use super::ManifestEpoch;
use crate::sync::SyncError;

impl ManifestEpoch {
    /// The epoch of the access manifest in a document's verified projection.
    pub(crate) fn of_projection(projection: &Value) -> Result<Self, SyncError> {
        projection
            .pointer("/documentManifest/state")
            .ok_or_else(|| SyncError::protocol("documentManifest missing state"))
            .and_then(Self::of_state)
    }

    /// The epoch in the `state` of a document's access manifest.
    pub(crate) fn of_state(state: &Value) -> Result<Self, SyncError> {
        state
            .get("epoch")
            .and_then(Value::as_i64)
            .and_then(Self::from_positive)
            .ok_or_else(|| SyncError::protocol("documentManifest state missing positive epoch"))
    }
}

#[cfg(test)]
#[path = "manifest_epoch_parse_tests.rs"]
mod tests;
