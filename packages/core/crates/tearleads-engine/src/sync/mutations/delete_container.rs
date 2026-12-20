//! Remote container deletion (`DELETE /containers/{id}`), subtree purge
//! (`purgeContainer`), and Trash emptying (`emptyTrash`).

use std::collections::BTreeMap;
use std::sync::Arc;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use super::super::SyncError;
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::executor_doc_purge::{submit_and_commit_document_purge, sync_document_links};
use super::super::executor_trust::fetch_and_verify_document_projection;
use super::super::http::SyncHttpClient;
use super::super::projections_citations::HeldProjectionCitations;
use super::super::purge_placement::{
    DocumentPurgeOutcome, ExpectedPurgePlacement, PlacementLinks, settle_document_reported_gone,
};
use super::super::purge_run::{PurgeRun, ShownDocument};
pub use super::delete_container_local::{
    DeleteContainerOutcome, PurgeContainerOutcome, collect_subtree_containers_leaf_first,
    delete_local_only_container, ensure_container_locally_empty, is_trash_container,
    purge_container_tree_local, purge_local_document_rows, selection_for_remote_purge,
};
pub use super::delete_container_remote::delete_container_on_server;
use super::delete_container_remote::{delete_folder_in_its_place, false_if_out_of_reach};
use super::delete_container_unlink::{next_unlink, show_where_still_linked, take_out_of};
use super::wire_types::{
    is_already_deleted_container_error, is_already_purged_or_missing_doc_error, keeps_one_item,
};

enum DocPurgeDisposition {
    /// Deleted from the selection, by its signed path.
    Purged,
    /// Purged before, by its proof; that says nothing about the selection.
    AlreadyPurged,
    Unlinked,
    Kept,
    /// The run has too few requests left to go on with it, after it took it out of
    /// this many folders.
    NotReached(usize),
    /// Its rows were gone before its turn was over, so nothing was kept.
    Gone,
}

/// Purges a document that its fetched head `current` has in no folder outside the
/// selection, or takes over the links that it has there.
#[allow(clippy::too_many_arguments)]
fn finish_synced_doc<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    local_id: &str,
    document_id: &str,
    current: &Value,
    shown: &ShownDocument,
    links: &PlacementLinks,
    now_iso: &str,
) -> Result<DocPurgeDisposition, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    if links.outside.is_empty() && !shown.is_elsewhere {
        return match submit_and_commit_document_purge(
            exec,
            storage,
            client,
            rng,
            "documents",
            local_id,
            document_id,
            current,
            &shown.expected,
            now_iso,
        )? {
            DocumentPurgeOutcome::Purged(_) => Ok(DocPurgeDisposition::Purged),
            DocumentPurgeOutcome::Kept => Ok(DocPurgeDisposition::Kept),
        };
    }
    sync_document_links(storage, local_id, document_id, current, now_iso)?;
    Ok(if shown.is_signed_elsewhere_only(links) {
        DocPurgeDisposition::Unlinked
    } else {
        DocPurgeDisposition::Kept
    })
}

/// How often a document's head is read before a document whose links keep
/// changing is left alone.
const MAX_HEAD_READS: usize = 3;

/// Deletes or unlinks one synced document as its verified head allows. Only
/// signed links that are still `expected` are removed, and the document is
/// purged only if it has no others and this device does not show it elsewhere.
/// One that this device takes out while the server answers is kept.
#[allow(clippy::too_many_arguments)]
fn purge_or_unlink_synced_doc<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    run: &PurgeRun,
    local_id: &str,
    document_id: &str,
    max_requests: usize,
    now_iso: &str,
) -> Result<DocPurgeDisposition, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let Some(shown) = run.document_at(storage, client.requests_sent(), local_id)? else {
        return Ok(DocPurgeDisposition::Kept);
    };
    // Several links mean an unlink, which starts from a head this device holds.
    let mut cached = if shown.has_several_links {
        exec.cached_document_projection(storage, document_id)?
    } else {
        None
    };
    let mut unlink_count = 0;
    let mut reads = 0;
    loop {
        let (current, fetched) = match cached.take() {
            Some(known) => (known, false),
            None if reads == MAX_HEAD_READS => return Ok(DocPurgeDisposition::Kept),
            None => {
                reads += 1;
                let fresh = fetch_and_verify_document_projection(
                    exec,
                    storage,
                    client,
                    held,
                    document_id,
                    now_iso,
                )?;
                (fresh, true)
            }
        };
        // Again after every answer, since the user goes on working meanwhile.
        let Some(shown) = run.document_at(storage, client.requests_sent(), local_id)? else {
            return Ok(DocPurgeDisposition::Gone);
        };
        let links = shown.expected.split_links(&current)?;
        if unlink_count > 0 {
            show_where_still_linked(
                storage,
                run,
                local_id,
                document_id,
                &links,
                &current,
                now_iso,
            )?;
            if links.inside.is_empty() && !links.outside.is_empty() {
                return Ok(DocPurgeDisposition::Unlinked);
            }
        }
        if shown.is_taken_out {
            return Ok(DocPurgeDisposition::Kept);
        }
        if (unlink_count > 0 || reads > 1) && !has_room(client.requests_sent(), max_requests) {
            return Ok(DocPurgeDisposition::NotReached(unlink_count));
        }
        if let Some(folder) = next_unlink(&shown, &current)? {
            exec.insert_verified_doc_projection(document_id.to_owned(), current);
            let outcome = match take_out_of(
                exec,
                storage,
                client,
                crypto,
                rng,
                held,
                run,
                local_id,
                document_id,
                &folder,
                now_iso,
            ) {
                // The folder is gone, so the head that names it must be old.
                Err(ref err) if is_already_deleted_container_error(err) => {
                    exec.remove_verified_doc_projection(document_id);
                    if fetched {
                        return Ok(DocPurgeDisposition::Kept);
                    }
                    continue;
                }
                outcome => outcome?,
            };
            if outcome.mutated {
                unlink_count += 1;
                cached = exec.cached_document_projection(storage, document_id)?;
            }
            continue;
        }
        if !fetched {
            continue;
        }
        return finish_synced_doc(
            exec,
            storage,
            client,
            rng,
            local_id,
            document_id,
            &current,
            &shown,
            &links,
            now_iso,
        );
    }
}

/// Deletes or unlinks one synced document. Keeps it if it changed meanwhile, if it
/// is out of reach, or if the server only claims that it is gone.
#[allow(clippy::too_many_arguments)]
fn purge_synced_doc<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    run: &PurgeRun,
    local_id: &str,
    document_id: &str,
    max_requests: usize,
    now_iso: &str,
) -> Result<DocPurgeDisposition, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let result = match purge_or_unlink_synced_doc(
        exec,
        storage,
        client,
        crypto,
        rng,
        held,
        run,
        local_id,
        document_id,
        max_requests,
        now_iso,
    ) {
        Err(ref err) if is_already_purged_or_missing_doc_error(err) => {
            settle_document_reported_gone(
                exec,
                storage,
                client,
                held,
                local_id,
                document_id,
                now_iso,
            )
            .map(|is_proven| {
                if is_proven {
                    DocPurgeDisposition::AlreadyPurged
                } else {
                    DocPurgeDisposition::Kept
                }
            })
        }
        result => result,
    };
    match result {
        Err(ref err) if keeps_one_item(err) => Ok(DocPurgeDisposition::Kept),
        result => result,
    }
}

/// Deletes one document that was never sent, if the folder it is in is still in
/// the selection. Reads each folder once, into `signed_places`.
#[allow(clippy::too_many_arguments)]
fn purge_unsent_doc<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    run: &PurgeRun,
    place_now: &Arc<ExpectedPurgePlacement>,
    local_id: &str,
    shown: &ShownDocument,
    signed_places: &mut BTreeMap<String, bool>,
    now_iso: &str,
) -> Result<DocPurgeDisposition, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let folder = shown.folder.clone().unwrap_or_default();
    let in_place = if let Some(known) = signed_places.get(&folder) {
        *known
    } else {
        let was_sent = run.was_sent_at(storage, client.requests_sent(), &folder)?;
        let holds = shown
            .expected
            .holds_folder(exec, storage, client, held, &folder, was_sent, now_iso);
        let known = false_if_out_of_reach(holds)?;
        let _ = signed_places.insert(folder.clone(), known);
        known
    };
    // Again after that answer: it can have been moved or sent meanwhile.
    let Some(now) = run.document_at(storage, client.requests_sent(), local_id)? else {
        return Ok(DocPurgeDisposition::Gone);
    };
    if !in_place || now.is_taken_out || now.document_id.is_some() {
        return Ok(DocPurgeDisposition::Kept);
    }
    // Also if it is kept below: a workflow that starts over asks for the same again.
    let _ = signed_places.insert(run.selection().root_id.clone(), true);
    if !PurgeRun::is_unsent_in(storage, local_id, &folder, place_now)? {
        return Ok(DocPurgeDisposition::Kept);
    }
    purge_local_document_rows(storage, local_id)?;
    Ok(DocPurgeDisposition::Purged)
}

/// The requests that one step stays below: a folder, a document, or one of the
/// folders that a document is taken out of.
const ITEM_REQUESTS: usize = 8;

/// Whether a run can take one more step. A workflow that runs out of requests
/// fails and undoes its local changes.
const fn has_room(requests_sent: usize, max_requests: usize) -> bool {
    requests_sent + ITEM_REQUESTS <= max_requests
}

/// How long a run begins new steps. Its caller waits 30 seconds for it, and the
/// step that is under way by then still has to end.
const RUN_MS: u64 = 15_000;

/// How many requests a run sends at most. It starts over after each answer and
/// prepares again what it did before, so several short runs take less time than
/// a long one.
const RUN_REQUESTS: usize = 24;

/// The requests that a run may send if it has had `answered` answers in
/// `elapsed_ms`. Once its time is up, no step begins after the last answer. What
/// was decided before that answer stays as it was when the run starts over.
#[must_use]
pub const fn purge_request_limit(answered: usize, elapsed_ms: u64) -> usize {
    let last = answered + ITEM_REQUESTS - 1;
    if elapsed_ms < RUN_MS || RUN_REQUESTS < last {
        RUN_REQUESTS
    } else {
        last
    }
}

/// Purges the documents and folders of `selection` against the live API
/// (`unlink` for multi-linked docs, `POST /documents/{id}/purge` for
/// subtree-only docs, then leaf-first `DELETE /containers/{id}`).
///
/// Local rows only say what the user selected. A document or folder that has
/// been moved out since, here or on another device, or to where the user may not
/// go, is kept and counted, and the rest is still deleted. One whose rows are gone
/// was settled meanwhile and counts as nothing.
///
/// A run that comes near `max_requests` hands back what it has not reached.
/// What it kept is not in there, so every run gets further and the last one ends.
/// Its selection comes from [`selection_for_remote_purge`] or from an earlier run.
///
/// # Errors
/// Returns [`SyncError`] on invalid target, HTTP refusal, crypto failure, or SQLite error.
#[allow(clippy::too_many_arguments)]
pub fn purge_container_tree_remote<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    run: &PurgeRun,
    max_requests: usize,
    now_iso: &str,
) -> Result<PurgeContainerOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let selection = run.selection();
    let root_id = &selection.root_id;
    let now = Arc::new(run.place_now(storage)?);
    let mut documents_left = Vec::new();
    let mut unlink_count = 0;
    let mut purged_document_count = 0_usize;
    let mut unlinked_document_count = 0_usize;
    let mut kept_document_count = 0_usize;
    // Whether these folders are in the selection by their signed paths. What is
    // purged through the selection shows that the selected folder is.
    let mut signed_places = BTreeMap::new();
    for local_id in &selection.documents {
        if !has_room(client.requests_sent(), max_requests) {
            documents_left.push(local_id.clone());
            continue;
        }
        let Some(shown) = run.document_at(storage, client.requests_sent(), local_id)? else {
            continue;
        };
        // It may have been sent since the user confirmed, so its row decides.
        let disposition = match &shown.document_id {
            _ if shown.is_taken_out => DocPurgeDisposition::Kept,
            None => purge_unsent_doc(
                exec,
                storage,
                client,
                held,
                run,
                &now,
                local_id,
                &shown,
                &mut signed_places,
                now_iso,
            )?,
            Some(document_id) => purge_synced_doc(
                exec,
                storage,
                client,
                crypto,
                rng,
                held,
                run,
                local_id,
                document_id,
                max_requests,
                now_iso,
            )?,
        };
        match disposition {
            DocPurgeDisposition::Purged => {
                let _ = signed_places.insert(root_id.clone(), true);
                purged_document_count += 1;
            }
            DocPurgeDisposition::AlreadyPurged => purged_document_count += 1,
            DocPurgeDisposition::Unlinked => unlinked_document_count += 1,
            DocPurgeDisposition::Kept => kept_document_count += 1,
            DocPurgeDisposition::Gone => {}
            DocPurgeDisposition::NotReached(unlinks) => {
                documents_left.push(local_id.clone());
                unlink_count += unlinks;
            }
        }
    }

    let mut folders_left = Vec::new();
    let mut deleted_container_ids = Vec::new();
    let mut kept_container_ids = Vec::new();
    for folder in &selection.folders {
        if !has_room(client.requests_sent(), max_requests) {
            folders_left.push(folder.clone());
            continue;
        }
        match delete_folder_in_its_place(
            exec,
            storage,
            client,
            held,
            run,
            &now,
            folder,
            &mut signed_places,
            now_iso,
        )? {
            Some(true) => deleted_container_ids.push(folder.clone()),
            Some(false) => kept_container_ids.push(folder.clone()),
            None => {}
        }
    }

    Ok(PurgeContainerOutcome {
        root_container_id: root_id.clone(),
        purged_document_count,
        unlinked_document_count,
        kept_document_count,
        kept_container_ids,
        deleted_container_ids,
        not_reached: selection.left_with(documents_left, folders_left, unlink_count),
    })
}
