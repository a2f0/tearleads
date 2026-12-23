//! Deletion of a container on the server, alone or as one of the folders of a
//! confirmed deletion.

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_core::canonical::StringMap;

use super::super::SyncError;
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::executor_trust::fetch_and_verify_container_projections_batch;
use super::super::http::SyncHttpClient;
use super::super::projections_citations::HeldProjectionCitations;
use super::super::purge_placement::ExpectedPurgePlacement;
use super::super::purge_run::PurgeRun;
use super::super::purge_selection::PurgeSelection;
use super::delete_container_local::{
    DeleteContainerOutcome, ensure_container_locally_empty, local_container_content,
    teardown_container_local,
};
use super::purge_limits::{folders_to_read, has_room};
use super::wire_types::{is_already_deleted_container_error, is_forbidden_error, keeps_one_item};
use super::workflows_delete::delete_container_signed;

/// Deletes a container on the server with a signed event and tears down local
/// projections + records `TombstoneReason::Deleted`.
///
/// # Errors
/// Returns [`SyncError`] if the container has left `required_ancestor_id`, if it cannot
/// be read, verified or signed for, or on HTTP refusal (other than 404
/// `container_not_found`) or SQLite error.
#[allow(clippy::too_many_arguments)]
pub fn delete_container_on_server<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    required_ancestor_id: Option<&str>,
    now_iso: &str,
) -> Result<DeleteContainerOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let _ = ensure_container_locally_empty(storage, container_id)?;
    let deleted_at = delete_container_signed(
        exec,
        storage,
        client,
        rng,
        held,
        container_id,
        required_ancestor_id.filter(|id| !id.is_empty()),
        now_iso,
    )?
    .ok_or_else(|| SyncError::protocol("the folder has left the one it was to be deleted from"))?;
    teardown_container_local(storage, container_id, Some(&deleted_at))?;
    Ok(DeleteContainerOutcome {
        container_id: container_id.to_owned(),
        local_only: false,
        deleted_at: Some(deleted_at),
    })
}

/// What a run did with the folders of its selection.
#[derive(Default)]
pub(super) struct FolderDeletions {
    pub(super) deleted: Vec<String>,
    pub(super) kept: Vec<String>,
    /// The run had too few requests left for them.
    pub(super) left: Vec<String>,
}

/// Deletes the folders of a confirmed deletion that are still in their place and
/// hold nothing. `signed_places` tells whether the selected one is in its place, if
/// that is known.
#[allow(clippy::too_many_arguments)]
pub(super) fn delete_folders_in_their_place<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    run: &PurgeRun,
    place_now: &ExpectedPurgePlacement,
    signed_places: &mut StringMap<bool>,
    max_requests: usize,
    now_iso: &str,
) -> Result<FolderDeletions, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut done = FolderDeletions::default();
    let is_out_of_place = signed_places.get(&run.selection().root_id) == Some(&false);
    let mut were_read = !is_out_of_place
        && has_room(client.requests_sent(), max_requests)
        && read_folders_to_delete(exec, storage, client, held, run, now_iso)?;
    for folder in &run.selection().folders {
        // A run that ends after it has read them leaves as much as there was before,
        // and so could the next one.
        let is_first_read = std::mem::take(&mut were_read);
        if !is_first_read && !has_room(client.requests_sent(), max_requests) {
            done.left.push(folder.clone());
            continue;
        }
        match delete_folder_in_its_place(
            exec,
            storage,
            client,
            rng,
            held,
            run,
            place_now,
            folder,
            signed_places,
            now_iso,
        )? {
            Some(true) => done.deleted.push(folder.clone()),
            Some(false) => done.kept.push(folder.clone()),
            None => {}
        }
    }
    Ok(done)
}

/// Reads the folders that the run has room to delete in one request, instead of one
/// request for each, and returns whether it had to. One that this device no longer
/// shows in its place is not deleted, so it is not read. Any other that is not read
/// here is read when its turn comes, and that answer decides what becomes of it.
fn read_folders_to_delete<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    run: &PurgeRun,
    now_iso: &str,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let asked = client.requests_sent();
    let place = run.place_at(storage, asked)?;
    let mut unread = Vec::new();
    for folder in run.selection().folders.iter().take(folders_to_read(asked)) {
        if place.folders().contains(folder)
            && run.was_sent_at(storage, asked, folder)? == Some(true)
            && exec.cached_container_projection(storage, folder)?.is_none()
        {
            unread.push(folder.clone());
        }
    }
    if unread.len() < 2 {
        return Ok(false);
    }
    match fetch_and_verify_container_projections_batch(
        exec, storage, client, held, &unread, now_iso,
    ) {
        Err(err) if !is_already_deleted_container_error(&err) && !keeps_one_item(&err) => Err(err),
        _ => Ok(true),
    }
}

/// A folder that the server says is gone or not this user's has no signed place to
/// check, and that answer is not signed, so nothing is deleted on it.
pub(super) fn false_if_out_of_reach(held: Result<bool, SyncError>) -> Result<bool, SyncError> {
    match held {
        Err(ref err) if is_already_deleted_container_error(err) || is_forbidden_error(err) => {
            Ok(false)
        }
        held => held,
    }
}

/// Deletes a folder of a confirmed deletion if it is still in its place and holds
/// nothing. Returns whether it is gone, or `None` if its row was gone before.
#[allow(clippy::too_many_arguments)]
fn delete_folder_in_its_place<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    run: &PurgeRun,
    place_now: &ExpectedPurgePlacement,
    folder: &str,
    signed_places: &mut StringMap<bool>,
    now_iso: &str,
) -> Result<Option<bool>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let PurgeSelection {
        root_id, expected, ..
    } = run.selection();
    let Some(mut was_sent) = run.was_sent_at(storage, client.requests_sent(), folder)? else {
        return Ok(None);
    };
    let mut is_deletable = run.is_deletable_at(storage, client.requests_sent(), folder)?;
    if is_deletable && !signed_places.contains_key(root_id) {
        let root_was_sent = run.was_sent_at(storage, client.requests_sent(), root_id)?;
        let known = false_if_out_of_reach(expected.root_is_in_signed_trash(
            exec,
            storage,
            client,
            held,
            root_was_sent,
            now_iso,
        ))?;
        let _ = signed_places.insert(root_id.clone(), known);
        let asked = client.requests_sent();
        let Some(sent_now) = run.was_sent_at(storage, asked, folder)? else {
            return Ok(None);
        };
        was_sent = sent_now;
        is_deletable = run.is_deletable_at(storage, asked, folder)?;
    }
    if !is_deletable || signed_places.get(root_id) == Some(&false) {
        return Ok(Some(false));
    }
    let mut deleted_at = None;
    if was_sent {
        let ancestor = run.selection().required_ancestor(folder);
        deleted_at = match delete_container_signed(
            exec, storage, client, rng, held, folder, ancestor, now_iso,
        ) {
            Err(ref err) if keeps_one_item(err) => None,
            answer => answer?,
        };
        if deleted_at.is_none() {
            return Ok(Some(false));
        }
    }
    let unsent_in = (!was_sent).then_some(place_now);
    remove_deleted_folder(storage, folder, unsent_in, deleted_at.as_deref()).map(Some)
}

/// Removes a folder of a confirmed deletion here that this device showed empty.
/// Returns whether it is gone. If something was put into it while the server
/// answered, it stays here until the sync of its deletion settles that.
/// With `unsent_in` it was never sent, and goes only if it is there and still unsent.
fn remove_deleted_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder: &str,
    unsent_in: Option<&ExpectedPurgePlacement>,
    deleted_at: Option<&str>,
) -> Result<bool, SyncError> {
    if let Some(row) = get_container(storage, folder)? {
        let may_go = unsent_in.is_none_or(|place| {
            row.server_created_at.is_none() && place.folders().contains(folder)
        });
        if !may_go || local_container_content(storage, folder)?.is_some() {
            return Ok(false);
        }
        teardown_container_local(storage, folder, deleted_at)?;
    }
    Ok(true)
}
