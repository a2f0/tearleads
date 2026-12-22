//! Which holds a verified head may answer.
//!
//! A tombstone asks where a note is, and only a head that was asked for after it is
//! an answer. One that was in memory or on its way may be older, and says nothing
//! about it, although it is verified. So each query of heads notes the holds that
//! there are, and they stay with the head until it is stored.
//!
//! A claim is different. It is about the head that its row names, and is only stored
//! if this device has verified that one. Any head that is current answers it.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, list_tombstone_holds_of_document,
};
use tearleads_core::canonical::StringMap;

use crate::sync::containers_types::iso_timestamp_is_strictly_newer;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::step_projection::ProjectionTarget;

/// By document, the holds that were there when its newest verified head was asked for.
/// Only that one or a newer one is ever stored.
pub(in crate::sync) type KnownHolds = StringMap<Vec<ContainerDocumentTombstoneHold>>;

/// The holds of a document that its head answers which is asked for at `now_iso`.
///
/// A workflow that replays its requests runs again with the time of its start. The
/// tombstones that a listing has brought since then are newer than its first request.
pub(in crate::sync) fn list_known_holds<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    now_iso: &str,
) -> Result<Vec<ContainerDocumentTombstoneHold>, RepoError> {
    let mut holds = list_tombstone_holds_of_document(storage, document_id)?;
    holds.retain(|hold| {
        hold.is_claim() || !iso_timestamp_is_strictly_newer(&hold.updated_at, now_iso)
    });
    Ok(holds)
}

/// The same for all documents that a query asks for. A folder has no holds.
pub(in crate::sync) fn list_holds_known_to<S: StoragePort + ?Sized>(
    storage: &mut S,
    query: &ProjectionTarget,
    now_iso: &str,
) -> Result<Vec<ContainerDocumentTombstoneHold>, RepoError> {
    let (first, along) = match query {
        ProjectionTarget::Document(id) => (id, &[][..]),
        ProjectionTarget::DocumentBatch {
            primary_id,
            extra_ids,
        } => (primary_id, extra_ids.as_slice()),
        ProjectionTarget::Container(_)
        | ProjectionTarget::ContainerBatch { .. }
        | ProjectionTarget::ContainerMetadata { .. } => return Ok(Vec::new()),
    };
    let mut known = Vec::new();
    for id in std::iter::once(first).chain(along) {
        known.extend(list_known_holds(storage, id, now_iso)?);
    }
    Ok(known)
}

impl DefaultSyncLaneExecutor {
    /// Keeps which of `known` the verified `head` answers, until it is stored or
    /// forgotten. What an older one answered no longer counts.
    pub(in crate::sync) fn keep_known_holds(
        &mut self,
        known: &[ContainerDocumentTombstoneHold],
        head: &Value,
    ) {
        let Some(id) = head.get("documentId").and_then(Value::as_str) else {
            return;
        };
        let of_note = known.iter().filter(|hold| hold.document_id == id);
        let of_note = Vec::from_iter(of_note.cloned());
        let kept = &mut self.projection_cache_state.known_holds;
        let _ = if of_note.is_empty() {
            kept.remove(id)
        } else {
            kept.insert(id.to_owned(), of_note)
        };
    }

    /// Forgets what the head of `document_id` answers, unless one is still in memory
    /// for its next sync.
    pub(in crate::sync) fn forget_known_holds(&mut self, document_id: &str) {
        if !self.has_prefetched_doc_projection(document_id) {
            let _ = self.take_known_holds(document_id);
        }
    }

    /// Whether a listing has hidden the document since the head in memory was asked for.
    /// A sync that goes by that head, for example because the user opens the note, would
    /// leave the hold as it is.
    pub(in crate::sync) fn is_hidden_since_head<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        document_id: &str,
    ) -> Result<bool, RepoError> {
        let known = self.projection_cache_state.known_holds.get(document_id);
        let holds = list_tombstone_holds_of_document(storage, document_id)?;
        Ok(holds.iter().any(|hold| {
            hold.hidden && !hold.is_claim() && !known.is_some_and(|known| known.contains(hold))
        }))
    }

    /// The holds that the verified head of a document answers, once. If nothing is known
    /// here, it was in memory before them.
    pub(in crate::sync) fn take_known_holds(
        &mut self,
        document_id: &str,
    ) -> Vec<ContainerDocumentTombstoneHold> {
        let kept = &mut self.projection_cache_state.known_holds;
        kept.remove(document_id).unwrap_or_default()
    }
}

#[cfg(test)]
#[path = "held_placements_known_tests.rs"]
mod tests;
