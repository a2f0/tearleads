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

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, list_tombstone_holds_of_document,
};

#[cfg(test)]
use super::parse::{KNOWN_HOLDS, as_noted, note_known_holds};
use super::parse::{KnownHoldsHead, VerifiedDocumentHeadRef};
use crate::sync::crawl::containers_types::iso_timestamp_is_strictly_newer;
use crate::sync::steps::policy::step_projection::ProjectionTarget;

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

/// Whether the verified `head` of a document answers `hold`. A tombstone that is not
/// noted, or has changed since, is one that the head knew nothing about.
pub(super) fn may_answer(head: KnownHoldsHead<'_>, hold: &ContainerDocumentTombstoneHold) -> bool {
    head.may_answer(hold)
}

/// Whether a listing has hidden the document since its `head` in memory was asked for.
/// A sync that goes by that head, for example because the user opens the note, would
/// leave the hold as it is.
pub(in crate::sync) fn is_hidden_since<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    head: VerifiedDocumentHeadRef<'_>,
) -> Result<bool, RepoError> {
    let holds = list_tombstone_holds_of_document(storage, document_id)?;
    let known = head.known_holds();
    Ok(holds
        .iter()
        .any(|hold| hold.hidden && !may_answer(known, hold)))
}

#[cfg(test)]
#[path = "held_placements_known_tests.rs"]
mod tests;
