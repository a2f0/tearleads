//! The stored evidence about a placement, and the folder that shows a note first.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::documents::{
    get_document_projection, update_document_projection_container,
};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, delete_tombstone_hold, list_shown_document_container_links,
    list_tombstone_holds_of_document, save_tombstone_hold,
};
use tearleads_core::canonical::StringSet;

use super::evidence::{PlacementEvidence, next_head_read_delay_ms};
use crate::editing::document_relink_intent::first_known_folder;
use crate::sync::crawl::containers_types::parse_iso8601_utc_nanos;

/// What `hold` says about a folder that a note is linked to.
pub(super) const fn evidence_of(
    hold: Option<&ContainerDocumentTombstoneHold>,
) -> PlacementEvidence {
    match hold {
        None => PlacementEvidence::Linked,
        Some(hold) if hold.is_claim() => PlacementEvidence::Claimed {
            attempts: hold.attempts,
        },
        Some(hold) if hold.hidden => PlacementEvidence::Hidden {
            attempts: hold.attempts,
        },
        Some(hold) => PlacementEvidence::Disputed {
            attempts: hold.attempts,
        },
    }
}

/// Stores `evidence` about the placement of `hold`. The caller changes the link.
pub(super) fn store_evidence<S: StoragePort + ?Sized>(
    tx: &mut S,
    hold: &ContainerDocumentTombstoneHold,
    evidence: PlacementEvidence,
    now_iso: &str,
) -> Result<(), RepoError> {
    let (hidden, attempts) = match evidence {
        PlacementEvidence::Linked | PlacementEvidence::Removed => {
            return delete_tombstone_hold(tx, &hold.document_id, &hold.container_id);
        }
        PlacementEvidence::Hidden { attempts } | PlacementEvidence::Claimed { attempts } => {
            (true, attempts)
        }
        PlacementEvidence::Disputed { attempts } => (false, attempts),
    };
    save_tombstone_hold(
        tx,
        &ContainerDocumentTombstoneHold {
            attempts,
            hidden,
            updated_at: now_iso.to_owned(),
            ..hold.clone()
        },
    )
}

/// Milliseconds until the head of a held note is to be read again. `None` if only
/// a new listing or the user asks again.
///
/// A clock that was set back, or a time that cannot be read, delays nothing.
pub(super) fn wait_for_next_read_ms(
    hold: &ContainerDocumentTombstoneHold,
    now_iso: &str,
) -> Option<i64> {
    let delay = next_head_read_delay_ms(evidence_of(Some(hold)))?;
    let elapsed = parse_iso8601_utc_nanos(now_iso)
        .zip(parse_iso8601_utc_nanos(&hold.updated_at))
        .map(|(now, then)| {
            (now.0 - then.0) * 1_000 + (i64::from(now.1) - i64::from(then.1)) / 1_000_000
        })
        .filter(|elapsed| *elapsed >= 0);
    Some(elapsed.map_or(0, |elapsed| (delay - elapsed).max(0)))
}

/// Shows a note first in a folder that shows it at all, if possible in one that this device
/// knows. Without one it is in
/// Recovery, and comes back from there once a folder shows it again.
pub(super) fn show_in_a_shown_folder<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    let Some(note) = get_document_projection(tx, local_id)? else {
        return Ok(());
    };
    let shown = StringSet::from_iter(list_shown_document_container_links(tx, document_id)?);
    let main = note.container_id.filter(|folder| !folder.is_empty());
    let next = first_known_folder(tx, main.as_deref(), None, &shown)?;
    let next = Some(next).filter(|folder| !folder.is_empty());
    if next != main {
        update_document_projection_container(tx, local_id, next.as_deref(), now_iso)?;
    }
    Ok(())
}

/// Whether no folder shows a note.
pub(super) fn is_in_recovery<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<bool, RepoError> {
    let note = get_document_projection(storage, local_id)?;
    Ok(note.is_some_and(|note| note.container_id.is_none_or(|folder| folder.is_empty())))
}

/// Whether the user opens a note that a folder hides, or lists without a link to it,
/// so that its head is read again, whenever it is due.
///
/// # Errors
/// Returns [`RepoError`] if the local database fails.
pub fn asks_when_opened<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<bool, RepoError> {
    let holds = list_tombstone_holds_of_document(storage, document_id)?;
    Ok(holds.iter().any(|hold| hold.hidden))
}
