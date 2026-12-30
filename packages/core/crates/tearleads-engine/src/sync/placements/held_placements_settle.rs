//! What a verified head decides about the places of a note.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_access::recompute_documents_effective_access_for_server_ids;
use tearleads_client::repos::document_discovery::find_document_listing_revalidation;
use tearleads_client::repos::document_runtime::{IntentLinkOperation, list_intent_link_targets};
use tearleads_client::repos::documents::{
    DocumentRecord, find_document_by_server_id, get_document,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, delete_tombstone_hold, delete_tombstone_holds_of_document,
    list_tombstone_holds_of_document,
};
use tearleads_core::canonical::StringSet;

use super::evidence::{PlacementEvent, PlacementEvidence, next_placement_evidence};
use super::known::{list_known_holds, may_answer};
use super::listing::has_refused_move;
use super::places::{
    evidence_of, is_in_recovery, show_in_a_shown_folder, store_evidence, wait_for_next_read_ms,
};
use crate::editing::CONTAINER_METADATA_APP_KIND;
use crate::editing::cancelled_moves::is_cancelled;
use crate::editing::document_relink_intent::is_replayable_placement_intent;
use crate::sync::SyncError;
use crate::sync::documents::document_link_set_helpers::persist_link_set_local_ack;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::manifest_epoch::ManifestEpoch;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::remote_reset::run_sync_savepoint;
use crate::sync::runner::executor_doc_purge::sync_document_access_metadata;
use crate::sync::step_projection_checkpoints::{
    advance_document_manifest_checkpoint, document_manifest_is_current,
    document_projection_is_current,
};

/// Whether a move made on this device waits for the server, so that neither a
/// listing nor a head moves the note.
pub(super) fn waits_for_own_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<bool, RepoError> {
    let intent = get_local_intent(storage, LocalIntentLane::DocumentPlacement, document_id)?;
    Ok(intent
        .is_some_and(|intent| is_replayable_placement_intent(&intent) || is_cancelled(&intent)))
}

/// Shows the note in the folders of `chosen`, which the user has moved it to. It stays
/// hidden in others. The tombstones stay as well: if the server refuses the move, only a
/// head that is asked for after it says where the note is. The move answers a claim.
pub(crate) fn make_way_for_own_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    chosen: &StringSet,
    now_iso: &str,
) -> Result<(), RepoError> {
    for hold in list_tombstone_holds_of_document(storage, document_id)? {
        let is_chosen = chosen.contains(&hold.container_id);
        let evidence = evidence_of(Some(&hold));
        let next = next_placement_evidence(evidence, PlacementEvent::MovedByUser { is_chosen });
        if next != evidence {
            store_evidence(storage, &hold, next, now_iso)?;
        }
    }
    Ok(())
}

/// Does the same for a move that waits already, for a hold that came after it.
pub(super) fn make_way_for_waiting_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    let intent = get_local_intent(storage, LocalIntentLane::DocumentPlacement, document_id)?;
    let ids = Vec::from_iter(intent.map(|intent| intent.id));
    let targets = list_intent_link_targets(storage, &ids)?;
    let targets = targets.into_sorted_vec().into_iter();
    let targets = targets.flat_map(|(_, targets)| targets);
    let chosen = targets.filter(|target| target.operation == IntentLinkOperation::Link);
    let chosen = StringSet::from_iter(chosen.map(|target| target.container_id));
    make_way_for_own_move(storage, document_id, &chosen, now_iso)
}

/// Whether the user has deleted the document since its head was asked for. Its holds
/// then go as well, and the head has nothing to say.
pub(in crate::sync) fn forget_deleted_note<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> Result<bool, RepoError> {
    let is_here = get_document(storage, app_kind, local_id)?.is_some()
        || find_document_by_server_id(storage, app_kind, document_id)?.is_some();
    if !is_here {
        delete_tombstone_holds_of_document(storage, document_id)?;
    }
    Ok(!is_here)
}

/// Stores the epoch, hash, folders and access level that the verified head of a
/// document gives, and decides the holds on its places that were there when that head
/// was asked for.
///
/// Another operation may have verified a newer head since this one was read. Then
/// this one changes nothing, or it would undo what the newer one stored. Returns
/// whether it has decided where the document is.
pub(crate) fn settle_document_by_verified_head<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    projection: &Value,
    now_iso: &str,
) -> Result<bool, SyncError> {
    run_sync_savepoint(storage, "settle_verified_head", |tx| {
        if forget_deleted_note(tx, app_kind, local_id, document_id)?
            || !document_manifest_is_current(tx, projection)?
        {
            return Ok(false);
        }
        sync_document_access_metadata(tx, app_kind, local_id, document_id, projection, now_iso)?;
        if app_kind == CONTAINER_METADATA_APP_KIND {
            return Ok(true);
        }
        Ok(decide_places_by_head(
            tx,
            local_id,
            document_id,
            projection,
            now_iso,
        )?)
    })
}

/// Decides the holds on the places of a note whose links have just been set to those
/// of its verified `head`, and shows the note where that leaves it. A move made on
/// this device decides instead. Returns whether the head has decided.
///
/// A tombstone that was not there when the head was asked for waits for another.
pub(in crate::sync) fn decide_places_by_head<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    document_id: &str,
    head: &Value,
    now_iso: &str,
) -> Result<bool, RepoError> {
    if waits_for_own_move(tx, document_id)? {
        return Ok(false);
    }
    let folders = head
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    if !folders.is_empty() {
        for hold in list_tombstone_holds_of_document(tx, document_id)? {
            if may_answer(head, &hold) {
                decide_hold(tx, &hold, folders, now_iso)?;
            }
        }
    }
    let _ = recompute_documents_effective_access_for_server_ids(tx, &[document_id])?;
    show_in_a_shown_folder(tx, local_id, document_id, now_iso)?;
    Ok(true)
}

fn decide_hold<S: StoragePort + ?Sized>(
    tx: &mut S,
    hold: &ContainerDocumentTombstoneHold,
    folders: &[Value],
    now_iso: &str,
) -> Result<(), RepoError> {
    let is_named = folders
        .iter()
        .any(|folder| folder.as_str() == Some(hold.container_id.as_str()));
    let evidence = evidence_of(Some(hold));
    let event = if is_named {
        PlacementEvent::HeadNamesFolder
    } else {
        PlacementEvent::HeadOmitsFolder
    };
    // Every edit reads the head. That must not use up the reads of a note that is
    // shown already.
    let is_early = matches!(evidence, PlacementEvidence::Disputed { .. })
        && wait_for_next_read_ms(hold, now_iso) != Some(0);
    if is_named && is_early {
        return Ok(());
    }
    store_evidence(tx, hold, next_placement_evidence(evidence, event), now_iso)
}

/// Counts a refused read against the holds that it was made for. One that a listing
/// or another read has changed since keeps its state.
pub(super) fn count_refused_read<S: StoragePort + ?Sized>(
    storage: &mut S,
    asked: &[ContainerDocumentTombstoneHold],
    now_iso: &str,
) -> Result<(), SyncError> {
    run_sync_savepoint(storage, "refused_head", |tx| {
        for hold in asked {
            if list_tombstone_holds_of_document(tx, &hold.document_id)?.contains(hold) {
                let evidence = evidence_of(Some(hold));
                let next = next_placement_evidence(evidence, PlacementEvent::HeadRefused);
                store_evidence(tx, hold, next, now_iso)?;
            }
        }
        Ok(())
    })
}

/// Stores a change of a document's folders that this device signed and the server
/// has accepted.
///
/// The checkpoint moves together with the folders. The next listing then names a
/// head that this device has verified, and an older head cannot take the change
/// back. The folders on the way are compared when they are read, so an older state
/// of one cannot refuse what the server has accepted.
///
/// # Errors
/// Returns [`SyncError`] if `projection`, the head after the change, does not
/// follow the verified one, or if storage fails.
pub(in crate::sync) fn store_own_link_set<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    document_id: &str,
    linked_ids: &[String],
    projection: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    let manifest = projection
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("document projection missing documentManifest"))?;
    let manifest_hash = req_field(manifest, "manifestHash", "documentManifest")?;
    let epoch = ManifestEpoch::of_projection(projection)?;
    run_sync_savepoint(storage, "own_link_set", |tx| {
        if !document_manifest_is_current(tx, projection)? {
            return Ok(());
        }
        persist_link_set_local_ack(
            tx,
            app_kind,
            document_id,
            linked_ids,
            manifest_hash,
            epoch,
            now_iso,
        )?;
        advance_document_manifest_checkpoint(
            tx,
            projection,
            Some(&Signatures::of_no_folder()),
            false,
            now_iso,
        )?;
        // A tombstone from after the start of the change can be about a later one.
        let known = list_known_holds(tx, document_id, now_iso)?;
        for hold in &known {
            delete_tombstone_hold(tx, document_id, &hold.container_id)?;
        }
        // One that is shown somewhere may be there for the rest of a move.
        if !known.is_empty()
            && let Some(doc) = find_document_by_server_id(tx, app_kind, document_id)?
            && is_in_recovery(tx, &doc.local_id)?
        {
            show_in_a_shown_folder(tx, &doc.local_id, document_id, now_iso)?;
        }
        Ok(())
    })
}

/// The head in memory for the next sync of its document. That sync is also the read
/// that a listing has asked for, which a head from before the listing is not.
pub(in crate::sync) fn cached_head_for_sync<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    document_id: &str,
) -> Result<Option<Value>, SyncError> {
    let Some(head) = exec.verified_doc_projections.get(document_id) else {
        return Ok(None);
    };
    let is_current = is_held_head_current(storage, exec.default_app_kind(), document_id, head)?;
    Ok(is_current.then(|| head.clone()))
}

/// Whether `head`, a verified projection in memory, is still the newest that this
/// device has heard of. It has verified none newer of the document or of a container
/// it is in, and no listing has asked for one.
pub(in crate::sync) fn is_held_head_current<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    document_id: &str,
    head: &Value,
) -> Result<bool, SyncError> {
    if !document_projection_is_current(storage, head)? {
        return Ok(false);
    }
    let Some(doc) = find_document_by_server_id(storage, app_kind, document_id)? else {
        return Ok(true);
    };
    let epoch = head
        .pointer("/documentManifest/state/epoch")
        .and_then(Value::as_i64);
    Ok(!owes_newer_head(storage, &doc, epoch)?)
}

/// Whether `doc` owes a read that a head in memory of `held_epoch` cannot pay: a
/// listing has named a newer one, or has said that the note is not where a refused
/// move still shows it. The row of the note says nothing of either.
pub(in crate::sync) fn owes_newer_head<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &DocumentRecord,
    held_epoch: Option<i64>,
) -> Result<bool, RepoError> {
    let Some(document_id) = doc.document_id.as_deref() else {
        return Ok(false);
    };
    match find_document_listing_revalidation(storage, &doc.local_id, document_id)? {
        Some(owed) if Some(owed.advertised_access_epoch) > held_epoch => Ok(true),
        Some(_) => has_refused_move(storage, document_id),
        None => Ok(false),
    }
}
