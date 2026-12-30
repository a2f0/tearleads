//! What a listing may change about the places of a note.
//!
//! It is unsigned, so it moves no note and gives no right to one. A row that
//! names another head than the verified one makes the note owe a read, and a
//! tombstone hides the note in one folder until that read decides. A row for a
//! folder without a link is read about in the same way, and shows nothing until then.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::list_access_manifest_checkpoints_of_object;
use tearleads_client::repos::documents::{
    DocumentRecord, find_document_by_server_id, get_document_projection,
    list_document_container_links, replace_document_container_links,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, list_tombstone_holds_of_document,
};
use tearleads_core::canonical::StringMap;

use super::evidence::{PlacementEvent as Event, is_listed_head_proven, next_placement_evidence};
use super::places::{evidence_of, show_in_a_shown_folder, store_evidence};
use crate::editing::cancelled_moves::is_cancelled;
use crate::editing::document_relink_intent::{
    ParkedPlacementState, classify_parked_placement_state, is_replayable_placement_intent,
};
use crate::sync::containers_wire::{ContainerDocumentSummaryWire, ContainerDocumentTombstoneWire};
use crate::sync::crawl::containers_types::iso_timestamp_is_strictly_newer;
use crate::sync::crawl::listing_reads::owe_first_document_read;
use crate::sync::runner::executor_doc_adopt::ListedDocument;

/// A move of a note made on this device, as far as it bears on what is listed.
enum OwnMove {
    /// There is none, or it is refused and the note is back in its signed folders.
    None,
    /// It is still to be sent.
    Queued,
    /// The user took it back, and a read of the head will settle it.
    TakenBack,
    /// It is refused, and the note is still shown where the user wanted it.
    Refused(Box<LocalIntentRecord>),
}

fn own_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<OwnMove, RepoError> {
    let intent = get_local_intent(storage, LocalIntentLane::DocumentPlacement, document_id)?;
    Ok(match intent {
        None => OwnMove::None,
        Some(intent) if is_replayable_placement_intent(&intent) => OwnMove::Queued,
        Some(intent) if is_cancelled(&intent) => OwnMove::TakenBack,
        Some(intent)
            if classify_parked_placement_state(&intent) == ParkedPlacementState::Reconciled =>
        {
            OwnMove::None
        }
        Some(intent) => OwnMove::Refused(Box::new(intent)),
    })
}

/// Whether a refused move still shows the note where the user wanted it. The first
/// verified head after the refusal ends that.
pub(super) fn has_refused_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<bool, RepoError> {
    Ok(matches!(
        own_move(storage, document_id)?,
        OwnMove::Refused(_)
    ))
}

/// Whether the rows of `doc` show the head that a listing names. If not, the
/// note owes a read of its head, whatever else the listing says.
pub(in crate::sync) fn shows_listed_head<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &DocumentRecord,
    item: &ContainerDocumentSummaryWire,
) -> Result<bool, RepoError> {
    if has_refused_move(storage, &item.id)? {
        return Ok(false);
    }
    let verified = list_access_manifest_checkpoints_of_object(storage, "document", &item.id)?;
    Ok(is_listed_head_proven(
        &item.current_access_state_hash,
        doc.access_state_hash.as_deref(),
        verified.iter().map(|head| head.manifest_hash.as_str()),
    ))
}

fn is_linked<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    container_id: &str,
) -> Result<bool, RepoError> {
    let linked = list_document_container_links(storage, document_id)?;
    Ok(linked.iter().any(|folder| folder == container_id))
}

/// Takes in that `container_id` lists the note of `listed`, and reports whether
/// the head has to be read for that alone.
///
/// A note that was never read has one link, to the first folder that listed it,
/// so its first read can go out together with others of that folder. A row that is
/// not older than a tombstone shows the note in the folder again.
///
/// A folder that this device lost took its links along, without a head. Now that it
/// is back, the head says which of the listed notes are in it. A tombstone from before
/// that went with the link, even if its row is still here. One that a move of the user
/// has taken the link from still counts.
pub(in crate::sync) fn show_listed_placement<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
    listed: &ListedDocument,
    item: &ContainerDocumentSummaryWire,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let doc = &listed.record;
    let has_no_move = matches!(own_move(tx, &item.id)?, OwnMove::None);
    if doc.snapshot_end_version.is_empty() {
        if has_no_move && list_document_container_links(tx, &item.id)?.is_empty() {
            replace_document_container_links(tx, &item.id, &[container_id], now_iso)?;
        }
        return Ok(false);
    }
    let is_linked = is_linked(tx, &item.id, container_id)?;
    let hold = match hold_in_folder(tx, &item.id, container_id)? {
        Some(hold) if iso_timestamp_is_strictly_newer(&hold.tombstoned_at, &item.updated_at) => {
            return Ok(false);
        }
        Some(hold) if is_linked || hold.is_claim() || !has_no_move => hold,
        None if is_linked => return Ok(false),
        _ => ContainerDocumentTombstoneHold {
            document_id: item.id.clone(),
            container_id: container_id.to_owned(),
            tombstoned_at: String::new(),
            attempts: 0,
            hidden: true,
            updated_at: now_iso.to_owned(),
        },
    };
    // A changed note is read in any case, and a move of this device decides alone.
    if hold.is_claim() && (listed.state_changed || !has_no_move) {
        return Ok(false);
    }
    let next = next_placement_evidence(evidence_of(Some(&hold)), Event::ListedAgain);
    store_evidence(tx, &hold, next, now_iso)?;
    if !hold.is_claim() {
        show_in_a_shown_folder(tx, &doc.local_id, &item.id, now_iso)?;
    }
    Ok(hold.is_claim())
}

fn hold_in_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    container_id: &str,
) -> Result<Option<ContainerDocumentTombstoneHold>, RepoError> {
    let holds = list_tombstone_holds_of_document(storage, document_id)?;
    Ok(holds
        .into_iter()
        .find(|hold| hold.container_id == container_id))
}

/// What the tombstones of one page did.
#[derive(Default)]
pub(in crate::sync) struct ListedTombstones {
    /// Notes with a new hold. Their heads decide it.
    pub(in crate::sync) held: Vec<String>,
    /// Notes with a refused move, which owe a read like a changed row.
    pub(in crate::sync) owed: Vec<String>,
    /// Whether a queued move holds the listing back.
    pub(in crate::sync) skipped_for_placement: bool,
}

/// Hides the notes that a listing says have left a folder. `live_since` holds the
/// notes that the same page lists there, and since when.
pub(in crate::sync) fn hold_listed_tombstones<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    tombstones: &[ContainerDocumentTombstoneWire],
    live_since: &StringMap<&str>,
    now_iso: &str,
) -> Result<ListedTombstones, RepoError> {
    let mut done = ListedTombstones::default();
    for tomb in tombstones {
        // The tombstones are in commit order, and a live row wins at the same instant.
        if live_since
            .get(tomb.document_id.as_str())
            .is_some_and(|&since| !iso_timestamp_is_strictly_newer(&tomb.updated_at, since))
        {
            continue;
        }
        let intent = own_move(tx, &tomb.document_id)?;
        if matches!(intent, OwnMove::Queued) {
            done.skipped_for_placement = true;
            continue;
        }
        let Some(doc) = find_document_by_server_id(tx, app_kind, &tomb.document_id)? else {
            continue;
        };
        let is_held = match intent {
            // The read that settles a move which was taken back shows where the note is.
            OwnMove::Queued | OwnMove::TakenBack => false,
            OwnMove::Refused(intent) if !concerns_move(tx, &intent, tomb)? => false,
            OwnMove::Refused(_) => {
                // The head may be the same: then the note is still where it was.
                // One from memory does not pay this (`owes_newer_head`).
                let (local_id, id) = (&doc.local_id, &tomb.document_id);
                owe_first_document_read(tx, local_id, id, doc.access_epoch, now_iso)?;
                done.owed.push(id.clone());
                hold_meanwhile(tx, tomb, now_iso)?
            }
            OwnMove::None if doc.snapshot_end_version.is_empty() => {
                hold_meanwhile(tx, tomb, now_iso)?
            }
            OwnMove::None => hide_in_folder(tx, &doc, tomb, now_iso)?,
        };
        if is_held {
            done.held.push(tomb.document_id.clone());
        }
    }
    Ok(done)
}

/// Holds the placement that `tomb` names, but does not hide the note there: another
/// read decides that. It may have been asked for already, and be older than `tomb`.
fn hold_meanwhile<S: StoragePort + ?Sized>(
    tx: &mut S,
    tomb: &ContainerDocumentTombstoneWire,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let held = hold_in_folder(tx, &tomb.document_id, &tomb.container_id)?;
    let event = Event::TombstoneListedMeanwhile;
    store_tombstone(tx, held.as_ref(), tomb, event, now_iso)
}

/// Stores what `event` makes of the hold for `tomb`, if that is newer than the one held.
fn store_tombstone<S: StoragePort + ?Sized>(
    tx: &mut S,
    held: Option<&ContainerDocumentTombstoneHold>,
    tomb: &ContainerDocumentTombstoneWire,
    event: Event,
    now_iso: &str,
) -> Result<bool, RepoError> {
    if held
        .is_some_and(|held| !iso_timestamp_is_strictly_newer(&tomb.updated_at, &held.tombstoned_at))
    {
        return Ok(false);
    }
    let next = next_placement_evidence(evidence_of(held), event);
    let row = ContainerDocumentTombstoneHold {
        document_id: tomb.document_id.clone(),
        container_id: tomb.container_id.clone(),
        tombstoned_at: tomb.updated_at.clone(),
        attempts: 0,
        hidden: true,
        updated_at: now_iso.to_owned(),
    };
    store_evidence(tx, &row, next, now_iso)?;
    Ok(true)
}

/// Whether the tombstone is about a folder of the refused move, or one that shows
/// the note now.
fn concerns_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    tomb: &ContainerDocumentTombstoneWire,
) -> Result<bool, RepoError> {
    let folder = tomb.container_id.as_str();
    Ok(intent.target_container_id == folder
        || intent.source_container_id.as_deref() == Some(folder)
        || is_linked(storage, &tomb.document_id, folder)?)
}

/// Holds the placement that `tomb` names, and reports whether its head has to be
/// read now. The link stays.
fn hide_in_folder<S: StoragePort + ?Sized>(
    tx: &mut S,
    doc: &DocumentRecord,
    tomb: &ContainerDocumentTombstoneWire,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let mut held = hold_in_folder(tx, &tomb.document_id, &tomb.container_id)?;
    if let Some(claim) = held.take_if(|held| held.is_claim()) {
        let next = next_placement_evidence(evidence_of(Some(&claim)), Event::TombstoneListed);
        store_evidence(tx, &claim, next, now_iso)?;
    }
    let mut linked = list_document_container_links(tx, &tomb.document_id)?;
    if !linked.contains(&tomb.container_id) {
        let is_main = get_document_projection(tx, &doc.local_id)?
            .is_some_and(|shown| shown.container_id.as_deref() == Some(tomb.container_id.as_str()));
        if !is_main {
            return Ok(false);
        }
        linked.push(tomb.container_id.clone());
        let links = Vec::from_iter(linked.iter().map(String::as_str));
        replace_document_container_links(tx, &tomb.document_id, &links, now_iso)?;
    }
    let is_held = store_tombstone(tx, held.as_ref(), tomb, Event::TombstoneListed, now_iso)?;
    if is_held {
        show_in_a_shown_folder(tx, &doc.local_id, &tomb.document_id, now_iso)?;
    }
    Ok(is_held)
}
