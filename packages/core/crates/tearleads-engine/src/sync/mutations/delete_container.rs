//! Remote container deletion (`DELETE /containers/{id}`), subtree purge
//! (`purgeContainer`), and Trash emptying (`emptyTrash`).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::container_hierarchy::repoint_unlinked_doc_primary;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::get_document_projection;

use super::super::SyncError;
use super::super::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::executor_doc_purge::{submit_and_commit_document_purge, sync_document_links};
use super::super::executor_trust::fetch_and_verify_document_projection;
use super::super::http::SyncHttpClient;
use super::super::projections_citations::HeldProjectionCitations;
use super::super::purge_placement::{
    DocumentPurgeOutcome, ExpectedPurgePlacement, settle_document_reported_gone,
};
use super::super::purge_selection::{PurgeSelection, ShownPlace};
use super::super::validate_path_segment;
pub use super::delete_container_local::{
    DeleteContainerOutcome, PurgeContainerOutcome, collect_subtree_containers_leaf_first,
    delete_local_only_container, ensure_container_locally_empty, is_trash_container,
    purge_container_tree_local, purge_local_document_rows, selection_for_remote_purge,
};
use super::delete_container_local::{local_container_content, teardown_container_local};
use super::wire_types::{
    is_already_deleted_container_error, is_already_purged_or_missing_doc_error,
};

/// Deletes a container on the server (`DELETE /containers/{id}`) and tears down
/// local projections + records `TombstoneReason::Deleted`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP refusal (other than 404 `container_not_found`) or SQLite error.
pub fn delete_container_on_server<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    container_id: &str,
    required_ancestor_id: Option<&str>,
    now_iso: &str,
) -> Result<DeleteContainerOutcome, SyncError> {
    validate_path_segment(container_id, "containerId")?;
    let _ = ensure_container_locally_empty(storage, container_id)?;
    let path = match required_ancestor_id.filter(|s| !s.is_empty()) {
        Some(anc) => {
            validate_path_segment(anc, "requiredAncestorId")?;
            format!("/containers/{container_id}?requiredAncestorId={anc}")
        }
        None => format!("/containers/{container_id}"),
    };
    let deleted_at = match client.delete_json(&path, true) {
        Ok(resp) => resp
            .get("deletedAt")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(now_iso)
            .to_owned(),
        Err(ref err) if is_already_deleted_container_error(err) => now_iso.to_owned(),
        Err(err) => return Err(err),
    };
    teardown_container_local(storage, container_id, Some(&deleted_at))?;
    Ok(DeleteContainerOutcome {
        container_id: container_id.to_owned(),
        local_only: false,
        deleted_at: Some(deleted_at),
    })
}

enum DocPurgeDisposition {
    /// Deleted from the selection, by its signed path.
    Purged,
    /// Purged before, by its proof; that says nothing about the selection.
    AlreadyPurged,
    Unlinked,
    Kept,
}

/// How often a document's head is read before a document whose links keep
/// changing is left alone.
const MAX_HEAD_READS: usize = 3;

/// The folder that `head` allows a document to be taken out of next, if any.
/// Its last folder is left for a purge. None is taken if this device showed the
/// document elsewhere and the head says that it would not survive.
fn next_unlink(
    expected: &ExpectedPurgePlacement,
    head: &Value,
    shown_elsewhere: bool,
) -> Result<Option<String>, SyncError> {
    let links = expected.split_links(head)?;
    let survives = !links.outside.is_empty();
    Ok(if survives || !shown_elsewhere {
        links.inside.into_iter().nth(usize::from(!survives))
    } else {
        None
    })
}

/// Deletes or unlinks one synced document as its verified head allows. Only
/// signed links that are still `expected` are removed, and the document is
/// purged only if it has no others and this device did not show it elsewhere.
#[allow(clippy::too_many_arguments)]
fn purge_or_unlink_synced_doc<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    local_id: &str,
    document_id: &str,
    shown: ShownPlace,
    expected: &ExpectedPurgePlacement,
    now_iso: &str,
) -> Result<DocPurgeDisposition, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let shown_elsewhere = shown.elsewhere;
    // Several links mean an unlink, which starts from a head this device holds.
    let mut cached = if shown.linked {
        exec.cached_document_projection(storage, document_id)?
    } else {
        None
    };
    let mut unlinked = false;
    let mut reads = 0;
    loop {
        let (current, fetched) = match cached.take() {
            Some(known) => (known, false),
            None if reads == MAX_HEAD_READS => return Ok(DocPurgeDisposition::Kept),
            None => {
                reads += 1;
                match fetch_and_verify_document_projection(
                    exec,
                    storage,
                    client,
                    held,
                    document_id,
                    now_iso,
                ) {
                    // It was moved to where this user may not read it.
                    Err(SyncError::HttpStatus { status: 403, .. }) => {
                        return Ok(DocPurgeDisposition::Kept);
                    }
                    read => (read?, true),
                }
            }
        };
        if let Some(folder) = next_unlink(expected, &current, shown_elsewhere)? {
            exec.insert_verified_doc_projection(document_id.to_owned(), current);
            let outcome = match mutate_document_link_set(
                exec,
                storage,
                client,
                crypto,
                rng,
                held,
                document_id,
                &folder,
                DocumentLinkSetOp::Unlink.only_if(&|head| {
                    let next = next_unlink(expected, head, shown_elsewhere)?;
                    Ok(next.as_ref() == Some(&folder))
                }),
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
                unlinked = true;
                cached = exec.cached_document_projection(storage, document_id)?;
            }
            continue;
        }
        let links = expected.split_links(&current)?;
        if unlinked && let Some(surviving) = links.outside.first() {
            let folders = expected.folders();
            repoint_unlinked_doc_primary(storage, local_id, folders, surviving, now_iso)?;
            return Ok(DocPurgeDisposition::Unlinked);
        }
        if !fetched {
            continue;
        }
        if links.outside.is_empty() && !shown_elsewhere {
            return match submit_and_commit_document_purge(
                exec,
                storage,
                client,
                rng,
                "documents",
                local_id,
                document_id,
                &current,
                expected,
                now_iso,
            )? {
                DocumentPurgeOutcome::Purged(_) => Ok(DocPurgeDisposition::Purged),
                DocumentPurgeOutcome::Kept => Ok(DocPurgeDisposition::Kept),
            };
        }
        sync_document_links(storage, local_id, document_id, &current, now_iso)?;
        let stays = links
            .outside
            .iter()
            .any(|id| expected.folders().contains(id));
        return Ok(if shown_elsewhere && !links.outside.is_empty() && !stays {
            DocPurgeDisposition::Unlinked
        } else {
            DocPurgeDisposition::Kept
        });
    }
}

/// Whether `err` means that the document or folder has changed since it was
/// read, so that it is kept and the rest of the deletion goes on.
fn is_changed_since_read(err: &SyncError) -> bool {
    matches!(err, SyncError::HttpStatus { status: 409, .. })
}

/// Deletes or unlinks one synced document. Keeps it if it changed meanwhile, or
/// if the server only claims that it is gone.
#[allow(clippy::too_many_arguments)]
fn purge_synced_doc<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    local_id: &str,
    document_id: &str,
    shown: ShownPlace,
    expected: &ExpectedPurgePlacement,
    now_iso: &str,
) -> Result<DocPurgeDisposition, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    match purge_or_unlink_synced_doc(
        exec,
        storage,
        client,
        crypto,
        rng,
        held,
        local_id,
        document_id,
        shown,
        expected,
        now_iso,
    ) {
        Err(ref err) if is_already_purged_or_missing_doc_error(err) => {
            let proven = settle_document_reported_gone(
                exec,
                storage,
                client,
                held,
                local_id,
                document_id,
                now_iso,
            )?;
            Ok(if proven {
                DocPurgeDisposition::AlreadyPurged
            } else {
                DocPurgeDisposition::Kept
            })
        }
        Err(ref err) if is_changed_since_read(err) => Ok(DocPurgeDisposition::Kept),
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
    local_id: &str,
    expected: &ExpectedPurgePlacement,
    signed_places: &mut BTreeMap<String, bool>,
    now_iso: &str,
) -> Result<DocPurgeDisposition, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let folder = get_document_projection(storage, local_id)?
        .and_then(|shown| shown.container_id)
        .unwrap_or_default();
    let in_place = if let Some(known) = signed_places.get(&folder) {
        *known
    } else {
        let known =
            false_if_gone(expected.holds_folder(exec, storage, client, held, &folder, now_iso))?;
        let _ = signed_places.insert(folder, known);
        known
    };
    if !in_place {
        return Ok(DocPurgeDisposition::Kept);
    }
    purge_local_document_rows(storage, local_id)?;
    Ok(DocPurgeDisposition::Purged)
}

/// A folder that the server says is gone has no signed place left to check, and
/// that answer is not signed, so nothing is deleted on it.
fn false_if_gone(held: Result<bool, SyncError>) -> Result<bool, SyncError> {
    match held {
        Err(ref err) if is_already_deleted_container_error(err) => Ok(false),
        held => held,
    }
}

/// The requests that one document or folder usually stays below. A new one is not
/// started with fewer left, because a workflow that runs out undoes its local
/// changes. A document in several selected folders, or one whose unlink the API
/// keeps refusing, can take more; a new deletion then goes on from what is left.
const ITEM_REQUESTS: usize = 8;

/// Purges the documents and folders of `selection` against the live API
/// (`unlink` for multi-linked docs, `POST /documents/{id}/purge` for
/// subtree-only docs, then leaf-first `DELETE /containers/{id}`).
///
/// Local rows only say what the user selected. A document or folder that has
/// been moved out since, here or on another device, is kept and counted, and the
/// rest is still deleted. One whose rows are gone was settled meanwhile and counts
/// as nothing.
///
/// A run that comes near `max_requests` hands back what it has not reached.
/// What it kept is not in there, so every run gets further and the last one ends.
/// `selection` comes from [`selection_for_remote_purge`] or from an earlier run.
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
    selection: &PurgeSelection,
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
    let PurgeSelection {
        root_id, expected, ..
    } = selection;
    let still_shown = selection.folders_still_shown(storage)?;
    let mut documents_left = Vec::new();
    let mut purged_document_count = 0_usize;
    let mut unlinked_document_count = 0_usize;
    let mut kept_document_count = 0_usize;
    // Whether these folders are in the selection by their signed paths. What is
    // purged through the selection shows that the selected folder is.
    let mut signed_places = BTreeMap::new();
    for local_id in &selection.documents {
        if client.requests_sent() + ITEM_REQUESTS > max_requests {
            documents_left.push(local_id.clone());
            continue;
        }
        let Some(row) = get_document_projection(storage, local_id)? else {
            continue;
        };
        let shown = ShownPlace::of(storage, &row, &still_shown)?;
        // It may have been sent since the user confirmed, so the row decides.
        let disposition = match row.document_id.filter(|id| !id.is_empty()) {
            None if shown.elsewhere => DocPurgeDisposition::Kept,
            None => purge_unsent_doc(
                exec,
                storage,
                client,
                held,
                local_id,
                expected,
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
                local_id,
                &document_id,
                shown,
                expected,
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
        }
    }

    let mut folders_left = Vec::new();
    let mut deleted_container_ids = Vec::new();
    let mut kept_container_ids = Vec::new();
    for folder in &selection.folders {
        if client.requests_sent() + ITEM_REQUESTS > max_requests {
            folders_left.push(folder.clone());
            continue;
        }
        let Some(ctr) = get_container(storage, folder)? else {
            continue;
        };
        let required_ancestor = selection.required_ancestor(folder);
        let is_deletable =
            still_shown.contains(folder) && local_container_content(storage, folder)?.is_none();
        if is_deletable && !signed_places.contains_key(root_id) {
            let known = false_if_gone(
                expected.root_is_in_signed_trash(exec, storage, client, held, now_iso),
            )?;
            let _ = signed_places.insert(root_id.clone(), known);
        }
        let deleted = if !is_deletable || signed_places.get(root_id) == Some(&false) {
            false
        } else if ctr.server_created_at.is_none() {
            teardown_container_local(storage, folder, None)?;
            true
        } else {
            match delete_container_on_server(storage, client, folder, required_ancestor, now_iso) {
                Ok(_) => true,
                Err(ref err) if is_changed_since_read(err) => false,
                Err(err) => return Err(err),
            }
        };
        if deleted {
            deleted_container_ids.push(folder.clone());
        } else {
            kept_container_ids.push(folder.clone());
        }
    }

    Ok(PurgeContainerOutcome {
        root_container_id: root_id.clone(),
        purged_document_count,
        unlinked_document_count,
        kept_document_count,
        kept_container_ids,
        deleted_container_ids,
        not_reached: selection.left_with(documents_left, folders_left),
    })
}
