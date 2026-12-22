//! Reads that a listing owes the notes and folder names it shows as changed
//! (`document_listing_revalidations`, `container_metadata_revalidations`), and
//! that a create owes the note it adopts.
//!
//! A listing's watermark moves on at once, so nothing names the document again
//! if the app closes before its read lands. The debt is therefore stored in the
//! transaction that moves the watermark, and only a completed read pays it.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_reconcile::{
    ContainerMetadataRevalidation, find_container_metadata_revalidation,
    list_container_metadata_revalidations, request_container_metadata_revalidation,
    settle_container_metadata_revalidation,
};
use tearleads_client::repos::containers::{ContainerRecord, get_container};
use tearleads_client::repos::document_discovery::{
    DocumentListingRevalidation, find_document_listing_revalidation,
    request_document_listing_revalidations, settle_document_listing_revalidation,
};
use tearleads_client::repos::documents::{DocumentRecord, get_document};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_client::repos::typed_places::find_signed_parent;
use tearleads_client::repos::verdicts::get_document_sync_progress;
use tearleads_core::canonical::StringSet;

use super::containers::container_roles::{ListedContainer, ListedPlace};
use super::containers_apply::frontier_covers_through_version;
use super::containers_wire::ContainerDocumentSummaryWire;
use super::executor_doc_adopt::ListedDocument;
use crate::editing::CONTAINER_METADATA_APP_KIND;

/// Whether the updates that `record` holds and has judged are at least as many
/// as a listing advertised.
fn has_read_updates<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    record: &DocumentRecord,
    document_id: &str,
    update_count: i64,
) -> Result<bool, RepoError> {
    if update_count == 0 {
        return Ok(true);
    }
    let progress = get_document_sync_progress(storage, app_kind, &record.local_id)?;
    Ok(progress.is_some_and(|prog| {
        prog.document_id == document_id
            && prog.through_update_count.is_some_and(|c| c >= update_count)
            && frontier_covers_through_version(
                &record.snapshot_end_version,
                prog.through_version.as_deref(),
            )
    }))
}

/// Reports whether a listed document has to sync, and calls `owe` to store the
/// debt if the listing shows updates or an access state that `record` has not read.
///
/// A record that never synced owes nothing here: every start asks for it anyway.
fn owe_read_if_behind<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    record: &DocumentRecord,
    document_id: &str,
    update_count: i64,
    state_changed: bool,
    owe: impl FnOnce(&mut S) -> Result<(), RepoError>,
) -> Result<bool, RepoError> {
    if record.snapshot_end_version.is_empty() {
        return Ok(true);
    }
    if !state_changed && has_read_updates(tx, app_kind, record, document_id, update_count)? {
        return Ok(update_count != 0 && has_queued_history_updates(tx, app_kind, &record.local_id)?);
    }
    owe(tx)?;
    Ok(true)
}

/// Reports whether a listed note has to sync, and stores what it owes.
///
/// This does not ask whether the listing is older than the record: a listing
/// that looks old must not move folders or rights, but its watermark moves on
/// all the same, and an unneeded read costs less than a missed edit.
pub(super) fn owe_listed_document_read<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    listed: &ListedDocument,
    item: &ContainerDocumentSummaryWire,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let record = &listed.record;
    owe_read_if_behind(
        tx,
        app_kind,
        record,
        &item.id,
        item.update_count,
        listed.state_changed,
        |tx| {
            request_document_listing_revalidations(
                tx,
                &[DocumentListingRevalidation {
                    local_id: record.local_id.clone(),
                    document_id: item.id.clone(),
                    advertised_update_count: item.update_count,
                    advertised_access_epoch: item.current_access_epoch,
                    // The stored row keeps its revision unless one of the two grew.
                    revision: format!("{}:{}", item.current_access_epoch, item.update_count),
                    requested_at: now_iso.to_owned(),
                }],
            )
        },
    )
}

/// Stores that a note has to be read once. Its create was committed while the
/// answer was lost, so others may have edited it before this device knew.
pub(super) fn owe_first_document_read<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    document_id: &str,
    access_epoch: i64,
    now_iso: &str,
) -> Result<(), RepoError> {
    request_document_listing_revalidations(
        tx,
        &[DocumentListingRevalidation {
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
            advertised_update_count: 0,
            advertised_access_epoch: access_epoch,
            revision: format!("{access_epoch}:0"),
            requested_at: now_iso.to_owned(),
        }],
    )
}

/// The folder and the listed parent that a read of its name has to confirm. They follow the
/// update count in the revision of the debt: `3:<folder id>/<parent id>`, and nothing after
/// the slash for a root. No id of a folder whose signed place is known has a slash.
fn listed_place(owed: &ContainerMetadataRevalidation) -> Option<(&str, &str)> {
    let (_, place) = owed.revision.split_once(':')?;
    place.split_once('/')
}

/// Where an earlier listing showed the folder, if that was not its signed place and is still
/// to be read. Empty for a root.
pub(super) fn find_listed_elsewhere<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    document_id: &str,
) -> Result<Option<String>, RepoError> {
    let owed = find_container_metadata_revalidation(storage, document_id)?;
    let place = owed.as_ref().and_then(listed_place);
    Ok(place
        .filter(|(folder_id, _)| *folder_id == container_id)
        .map(|(_, parent_id)| parent_id.to_owned()))
}

/// Whether `owed` names a place that the newest signed head of its folder does not confirm.
/// It says nothing any more once that folder turned out to have another name document.
fn is_place_unconfirmed<S: StoragePort + ?Sized>(
    storage: &mut S,
    owed: &ContainerMetadataRevalidation,
) -> Result<bool, RepoError> {
    let Some((folder_id, listed)) = listed_place(owed) else {
        return Ok(false);
    };
    let held = get_container(storage, folder_id)?;
    if held.and_then(|held| held.metadata_document_id).as_ref() != Some(&owed.document_id) {
        return Ok(false);
    }
    let signed = find_signed_parent(storage, folder_id)?;
    Ok(signed.is_some_and(|parent| parent.as_deref().unwrap_or_default() != listed))
}

/// Whether a folder still waits for a signed head that confirms where it was listed.
pub(super) fn owes_place_read<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    document_id: &str,
) -> Result<bool, RepoError> {
    match find_container_metadata_revalidation(storage, document_id)? {
        Some(owed) if listed_place(&owed).is_some_and(|(id, _)| id == container_id) => {
            is_place_unconfirmed(storage, &owed)
        }
        _ => Ok(false),
    }
}

/// Leaves out the folders that were listed in another place than their newest signed
/// head puts them, with all that is in them. Somebody can have moved them, and what
/// is deleted for good before that is read cannot be brought back.
pub(super) fn retain_confirmed_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    folders: &mut Vec<ContainerRecord>,
) -> Result<(), RepoError> {
    let owed = list_container_metadata_revalidations(storage)?;
    if !owed.iter().any(|owed| listed_place(owed).is_some()) {
        return Ok(());
    }
    let mut unconfirmed = StringSet::new();
    for folder in folders.iter() {
        if is_in_unconfirmed_place(storage, folder)? {
            unconfirmed.insert(folder.id.clone());
        }
    }
    folders.retain(|folder| !unconfirmed.contains(&folder.id));
    Ok(())
}

fn is_in_unconfirmed_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder: &ContainerRecord,
) -> Result<bool, RepoError> {
    let mut seen = StringSet::new();
    let mut next = Some(folder.clone());
    while let Some(folder) = next {
        if let Some(document_id) = &folder.metadata_document_id
            && owes_place_read(storage, &folder.id, document_id)?
        {
            return Ok(true);
        }
        next = match folder.parent_id {
            Some(parent_id) if seen.insert(folder.id) => get_container(storage, &parent_id)?,
            _ => None,
        };
    }
    Ok(false)
}

/// Reports whether a listed folder's metadata has to sync, and stores what it
/// owes. A listing that no longer shows the folder in another place takes back
/// what an earlier one owed for that, and the read still tells which one is right.
///
/// The place is owed also by a folder whose name was never read: what is in it must not
/// be deleted for good before that.
pub(super) fn owe_listed_metadata_read<S: StoragePort + ?Sized>(
    tx: &mut S,
    accepted: &ListedContainer<'_>,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let (item, place) = (&accepted.item, accepted.place);
    let (document_id, count) = (&item.metadata_document_id, item.metadata_update_count);
    let owe = |tx: &mut S| {
        // Two folders cannot have the same name document, so one of the listings is wrong.
        // It must not take back what the other folder owes.
        if let Some(owed) = find_container_metadata_revalidation(tx, document_id)?
            && listed_place(&owed).is_some_and(|(id, _)| id != item.id)
            && is_place_unconfirmed(tx, &owed)?
        {
            return Ok(());
        }
        let revision = match place {
            ListedPlace::Elsewhere(parent_id) => format!("{count}:{}/{parent_id}", item.id),
            ListedPlace::Accepted | ListedPlace::TakenBack => count.to_string(),
        };
        request_container_metadata_revalidation(
            tx,
            &ContainerMetadataRevalidation {
                document_id: document_id.clone(),
                advertised_update_count: count,
                revision,
                requested_at: now_iso.to_owned(),
            },
        )
    };
    let place_changed = !matches!(place, ListedPlace::Accepted);
    match get_document(tx, CONTAINER_METADATA_APP_KIND, &item.id)? {
        Some(record) if !record.snapshot_end_version.is_empty() => owe_read_if_behind(
            tx,
            CONTAINER_METADATA_APP_KIND,
            &record,
            document_id,
            count,
            place_changed,
            owe,
        ),
        _ => {
            if place_changed {
                owe(tx)?;
            }
            Ok(true)
        }
    }
}

/// Pays the debt of a document whose sync has just completed, if the stored
/// updates reach the advertised count and `projection`, the verified head that
/// the sync used, is the advertised one or a later one. A replica that lags the
/// listing can answer without either; the debt then waits for a later read. So
/// does that of a folder whose signed head does not confirm the listed place.
pub(super) fn settle_listed_document_read<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    projection: &Value,
) -> Result<(), RepoError> {
    let Some(record) = get_document(storage, app_kind, local_id)? else {
        return Ok(());
    };
    if app_kind == CONTAINER_METADATA_APP_KIND {
        if let Some(owed) = find_container_metadata_revalidation(storage, document_id)?
            && !is_place_unconfirmed(storage, &owed)?
            && has_read_updates(
                storage,
                app_kind,
                &record,
                document_id,
                owed.advertised_update_count,
            )?
        {
            let _ = settle_container_metadata_revalidation(storage, document_id, &owed.revision)?;
        }
        return Ok(());
    }
    let Some(owed) = find_document_listing_revalidation(storage, local_id, document_id)? else {
        return Ok(());
    };
    let head_epoch = projection
        .pointer("/documentManifest/state/epoch")
        .and_then(Value::as_i64);
    if head_epoch >= Some(owed.advertised_access_epoch)
        && has_read_updates(
            storage,
            app_kind,
            &record,
            document_id,
            owed.advertised_update_count,
        )?
    {
        let _ = settle_document_listing_revalidation(storage, local_id, &owed.revision)?;
    }
    Ok(())
}
