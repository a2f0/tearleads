//! Which holds a verified head may answer.
//!
//! A tombstone asks where a note is, and only a head that was asked for after it is
//! an answer. One that was in memory or on its way may be older, and says nothing
//! about it, although it is verified. So each query of heads notes the holds that
//! there are inside the heads that it brings. Wherever one goes, to a sync that has
//! begun, into the memory or out of it, it knows the same.
//!
//! A claim is different. It is about the head that its row names, and is only stored
//! if this device has verified that one. Any head that is current answers it.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, list_tombstone_holds_of_document,
};

use crate::sync::crawl::containers_types::iso_timestamp_is_strictly_newer;
use crate::sync::steps::policy::step_projection::ProjectionTarget;

/// Where a verified head has the holds that it answers. Only this device fills it: the
/// decoder drops what a server sends under this name.
pub(in crate::sync) const KNOWN_HOLDS: &str = "knownHolds";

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
        | ProjectionTarget::DeletedContainer(_)
        | ProjectionTarget::ContainerBatch { .. }
        | ProjectionTarget::ContainerMetadata { .. } => return Ok(Vec::new()),
    };
    let mut known = Vec::new();
    for id in std::iter::once(first).chain(along) {
        known.extend(list_known_holds(storage, id, now_iso)?);
    }
    Ok(known)
}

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

/// Whether the verified `head` of a document answers `hold`. A tombstone that is not
/// noted, or has changed since, is one that the head knew nothing about.
pub(super) fn may_answer(head: &Value, hold: &ContainerDocumentTombstoneHold) -> bool {
    let noted = head.get(KNOWN_HOLDS).and_then(Value::as_array);
    hold.is_claim() || noted.is_some_and(|noted| noted.contains(&as_noted(hold)))
}

/// Everything about a hold but its document, which the head names itself.
fn as_noted(hold: &ContainerDocumentTombstoneHold) -> Value {
    Value::Array(vec![
        Value::from(&*hold.container_id),
        Value::from(&*hold.tombstoned_at),
        Value::from(hold.attempts),
        Value::from(hold.hidden),
        Value::from(&*hold.updated_at),
    ])
}

/// Whether a listing has hidden the document since its `head` in memory was asked for.
/// A sync that goes by that head, for example because the user opens the note, would
/// leave the hold as it is.
pub(in crate::sync) fn is_hidden_since<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    head: &Value,
) -> Result<bool, RepoError> {
    let holds = list_tombstone_holds_of_document(storage, document_id)?;
    Ok(holds
        .iter()
        .any(|hold| hold.hidden && !may_answer(head, hold)))
}

#[cfg(test)]
#[path = "held_placements_known_tests.rs"]
mod tests;
