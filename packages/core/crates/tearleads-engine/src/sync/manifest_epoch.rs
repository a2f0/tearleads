//! The number in `documents.access_epoch`.

use serde_json::Value;

use super::SyncError;

/// Epoch of a document's access manifest, which is the one that a listing
/// names and that decides whether a listing is older than the local row.
///
/// The document's content key has an epoch of its own, which a key renewal
/// raises under an unchanged manifest. This type keeps the two apart: only a
/// manifest yields one, and what stores a verified head asks for one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ManifestEpoch(i64);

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
            .filter(|epoch| *epoch >= 1)
            .map(Self)
            .ok_or_else(|| SyncError::protocol("documentManifest state missing positive epoch"))
    }

    /// The plain number, for a database row.
    pub(crate) const fn get(self) -> i64 {
        self.0
    }
}
