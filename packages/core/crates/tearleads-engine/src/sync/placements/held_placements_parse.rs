//! Explicit wire-JSON boundary for verified document heads and local
//! `knownHolds` annotations (`sync/placements/`).

use serde_json::Value;
use tearleads_client::repos::tombstone_holds::ContainerDocumentTombstoneHold;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::manifest_epoch::ManifestEpoch;

/// Where a verified head has the holds that it answers. Only this device fills it: the
/// decoder drops what a server sends under this name.
pub(in crate::sync) const KNOWN_HOLDS: &str = "knownHolds";

/// Notes in a verified `head` which of `known` it answers. The others are about other
/// documents of the same query.
pub(crate) fn note_known_holds(head: &mut Value, known: &[ContainerDocumentTombstoneHold]) {
    let id = head.get("documentId").and_then(Value::as_str);
    let of_note = known.iter().filter(|hold| Some(&*hold.document_id) == id);
    let of_note = Vec::from_iter(of_note.map(as_noted));
    if of_note.is_empty() {
        return;
    }
    if let Some(head) = head.as_object_mut()
        && let Value::Array(noted) = head
            .entry(KNOWN_HOLDS)
            .or_insert_with(|| Value::Array(Vec::new()))
    {
        noted.extend(of_note);
    }
}

/// Everything about a hold but its document, which the head names itself.
pub(super) fn as_noted(hold: &ContainerDocumentTombstoneHold) -> Value {
    Value::Array(vec![
        Value::from(&*hold.container_id),
        Value::from(&*hold.tombstoned_at),
        Value::from(hold.attempts),
        Value::from(hold.hidden),
        Value::from(&*hold.updated_at),
    ])
}

/// Borrowed view of a verified document head annotated with local [`KNOWN_HOLDS`].
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct KnownHoldsHead<'a>(&'a Value);

#[cfg(test)]
impl<'a> KnownHoldsHead<'a> {
    /// Wraps an already-verified document head JSON value for hold-answer checks.
    #[must_use]
    pub(super) const fn from_verified(head: &'a Value) -> Self {
        Self(head)
    }
}

impl KnownHoldsHead<'_> {
    /// Whether the verified head answers `hold`. A tombstone that is not noted,
    /// or has changed since, is one that the head knew nothing about.
    #[must_use]
    pub(super) fn may_answer(self, hold: &ContainerDocumentTombstoneHold) -> bool {
        let noted = self.0.get(KNOWN_HOLDS).and_then(Value::as_array);
        hold.is_claim() || noted.is_some_and(|noted| noted.contains(&as_noted(hold)))
    }
}

/// Borrowed view of a verified document writer projection used to settle local
/// placement holds, build write authorizations, and update document access metadata.
///
/// Callers must pass only projections obtained from the executor's cryptographic
/// verification path.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct VerifiedDocumentHeadRef<'a>(&'a Value);

impl<'a> VerifiedDocumentHeadRef<'a> {
    /// Wraps an already-verified document writer projection JSON value.
    #[must_use]
    pub const fn from_verified(projection: &'a Value) -> Self {
        Self(projection)
    }

    /// Returns the underlying verified projection JSON for downstream storage/checkpoint helpers.
    #[must_use]
    pub(crate) const fn as_projection(self) -> &'a Value {
        self.0
    }

    /// Returns this verified projection as a [`crate::sync::mutations::DocumentProjectionWire`].
    #[must_use]
    pub(in crate::sync) const fn as_wire(
        self,
    ) -> crate::sync::mutations::DocumentProjectionWire<'a> {
        crate::sync::mutations::DocumentProjectionWire::from_wire(self.0)
    }

    /// Views this verified document head for local [`KNOWN_HOLDS`] checks.
    #[must_use]
    pub(super) const fn known_holds(self) -> KnownHoldsHead<'a> {
        KnownHoldsHead(self.0)
    }

    /// Returns the verified `documentManifest.manifestHash`.
    pub(super) fn manifest_hash(self) -> Result<&'a str, SyncError> {
        let manifest = self
            .0
            .get("documentManifest")
            .ok_or_else(|| SyncError::protocol("document projection missing documentManifest"))?;
        req_field(manifest, "manifestHash", "documentManifest")
    }

    /// Parses the verified [`ManifestEpoch`] from this document projection.
    pub(super) fn manifest_epoch(self) -> Result<ManifestEpoch, SyncError> {
        ManifestEpoch::of_projection(self.0)
    }

    /// Returns `documentManifest.state.epoch` if present as an integer.
    #[must_use]
    pub(super) fn epoch(self) -> Option<i64> {
        self.0
            .pointer("/documentManifest/state/epoch")
            .and_then(Value::as_i64)
    }

    fn linked_containers(self) -> &'a [Value] {
        self.0
            .pointer("/documentManifest/state/linkedContainerIds")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice)
    }

    /// Returns `true` if `documentManifest.state.linkedContainerIds` is non-empty.
    #[must_use]
    pub(super) fn has_linked_containers(self) -> bool {
        !self.linked_containers().is_empty()
    }

    /// Returns `true` if `container_id` appears in `documentManifest.state.linkedContainerIds`.
    #[must_use]
    pub(super) fn links_container(self, container_id: &str) -> bool {
        self.linked_containers()
            .iter()
            .any(|folder| folder.as_str() == Some(container_id))
    }
}

#[cfg(test)]
#[path = "held_placements_parse_tests.rs"]
mod tests;
