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
    request_container_metadata_revalidation, settle_container_metadata_revalidation,
};
use tearleads_client::repos::document_discovery::{
    DocumentListingRevalidation, find_document_listing_revalidation,
    request_document_listing_revalidations, settle_document_listing_revalidation,
};
use tearleads_client::repos::documents::{DocumentRecord, get_document};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_client::repos::listed_places::{find_listed_access, find_listed_place};
use tearleads_client::repos::verdicts::get_document_sync_progress;

use crate::editing::CONTAINER_METADATA_APP_KIND;
use crate::sync::crawl::containers::container_roles::ListedContainer;
use crate::sync::crawl::containers_apply::frontier_covers_through_version;
use crate::sync::crawl::containers_wire::ContainerDocumentSummaryWire;
use crate::sync::runner::executor_doc_adopt::ListedDocument;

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

/// Whether a listing advertised fewer updates than `record` previously synced
/// (for example after a point-in-time database restore dropped recent updates).
fn has_regressed_update_count<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    record: &DocumentRecord,
    document_id: &str,
    update_count: i64,
) -> Result<bool, RepoError> {
    if record.restored_from_backup {
        return Ok(false);
    }
    let progress = get_document_sync_progress(storage, app_kind, &record.local_id)?;
    let writable = matches!(record.effective_access_level.as_str(), "write" | "admin");
    Ok(progress.is_some_and(|prog| {
        prog.document_id == document_id
            && ((writable && prog.reconcile_lost_ops)
                || prog.through_update_count.is_some_and(|c| c > update_count))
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
    if !state_changed
        && !has_regressed_update_count(tx, app_kind, record, document_id, update_count)?
        && has_read_updates(tx, app_kind, record, document_id, update_count)?
    {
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
pub(in crate::sync) fn owe_listed_document_read<S: StoragePort + ?Sized>(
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
pub(in crate::sync) fn owe_first_document_read<S: StoragePort + ?Sized>(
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

/// Reports whether a listed folder's metadata has to sync, and stores what it
/// owes. The name comes with the signed head, so a folder that was listed
/// outside its signed place owes a read of it.
pub(in crate::sync) fn owe_listed_metadata_read<S: StoragePort + ?Sized>(
    tx: &mut S,
    listed: &ListedContainer<'_>,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let item = &listed.item;
    let (document_id, count) = (&item.metadata_document_id, item.metadata_update_count);
    let owe = |tx: &mut S| {
        request_container_metadata_revalidation(
            tx,
            &ContainerMetadataRevalidation {
                document_id: document_id.clone(),
                advertised_update_count: count,
                revision: count.to_string(),
                requested_at: now_iso.to_owned(),
            },
        )
    };
    if listed.is_elsewhere || listed.is_access_unproven {
        owe(tx)?;
        return Ok(true);
    }
    let Some(record) = get_document(tx, CONTAINER_METADATA_APP_KIND, &item.id)? else {
        return Ok(true);
    };
    owe_read_if_behind(
        tx,
        CONTAINER_METADATA_APP_KIND,
        &record,
        document_id,
        count,
        false,
        owe,
    )
}

/// Pays the debt of a document whose sync has just completed, if the stored
/// updates reach the advertised count and `projection`, the verified head that
/// the sync used, is the advertised one or a later one. A replica that lags the
/// listing can answer without either; the debt then waits for a later read. So
/// does that of a folder whose signed head does not confirm the listed place.
pub(in crate::sync) fn settle_listed_document_read<S: StoragePort + ?Sized>(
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
            && find_listed_place(storage, local_id)?.is_none()
            && find_listed_access(storage, local_id)?.is_none()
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

#[cfg(test)]
#[path = "listing_reads_tests.rs"]
mod tests;
