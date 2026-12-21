//! Deletion of a container on the server (`DELETE /containers/{id}`), alone or as
//! one of the folders of a confirmed deletion.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_core::canonical::StringMap;

use super::super::SyncError;
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::http::SyncHttpClient;
use super::super::projections_citations::HeldProjectionCitations;
use super::super::purge_placement::ExpectedPurgePlacement;
use super::super::purge_run::PurgeRun;
use super::super::purge_selection::PurgeSelection;
use super::super::validate_path_segment;
use super::delete_container_local::{
    DeleteContainerOutcome, ensure_container_locally_empty, local_container_content,
    teardown_container_local,
};
use super::wire_types::{is_already_deleted_container_error, is_forbidden_error, keeps_one_item};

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
    let deleted_at = request_deletion(client, container_id, required_ancestor_id, now_iso)?;
    teardown_container_local(storage, container_id, Some(&deleted_at))?;
    Ok(DeleteContainerOutcome {
        container_id: container_id.to_owned(),
        local_only: false,
        deleted_at: Some(deleted_at),
    })
}

/// Returns when the server deleted the container, which may have been before.
fn request_deletion<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    container_id: &str,
    required_ancestor_id: Option<&str>,
    now_iso: &str,
) -> Result<String, SyncError> {
    validate_path_segment(container_id, "containerId")?;
    let path = match required_ancestor_id.filter(|s| !s.is_empty()) {
        Some(anc) => {
            validate_path_segment(anc, "requiredAncestorId")?;
            format!("/containers/{container_id}?requiredAncestorId={anc}")
        }
        None => format!("/containers/{container_id}"),
    };
    match client.delete_json(&path, true) {
        Ok(resp) => Ok(resp
            .get("deletedAt")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(now_iso)
            .to_owned()),
        Err(ref err) if is_already_deleted_container_error(err) => Ok(now_iso.to_owned()),
        Err(err) => Err(err),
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
pub(super) fn delete_folder_in_its_place<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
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
    let ancestor = run.selection().required_ancestor(folder);
    let place_now = (!was_sent).then_some(place_now);
    delete_selected_folder(storage, client, folder, place_now, ancestor, now_iso).map(Some)
}

/// Deletes a folder of a confirmed deletion that this device showed empty.
/// Returns whether it is gone. If something was put into it while the server
/// answered, it stays here until the sync of its deletion settles that.
/// With `unsent_in` it was never sent, and goes only if it is there and still unsent.
fn delete_selected_folder<S: StoragePort + ?Sized, H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    folder: &str,
    unsent_in: Option<&ExpectedPurgePlacement>,
    required_ancestor_id: Option<&str>,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let mut deleted_at = None;
    if unsent_in.is_none() {
        match request_deletion(client, folder, required_ancestor_id, now_iso) {
            Err(ref err) if keeps_one_item(err) => return Ok(false),
            answer => deleted_at = Some(answer?),
        }
    }
    if let Some(row) = get_container(storage, folder)? {
        let may_go = unsent_in.is_none_or(|place| {
            row.server_created_at.is_none() && place.folders().contains(folder)
        });
        if !may_go || local_container_content(storage, folder)?.is_some() {
            return Ok(false);
        }
        teardown_container_local(storage, folder, deleted_at.as_deref())?;
    }
    Ok(true)
}
