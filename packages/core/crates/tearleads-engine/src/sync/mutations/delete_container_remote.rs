//! Deletion of a container on the server (`DELETE /containers/{id}`).

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::containers::get_container;

use super::super::SyncError;
use super::super::http::SyncHttpClient;
use super::super::validate_path_segment;
use super::delete_container_local::{
    DeleteContainerOutcome, ensure_container_locally_empty, local_container_content,
    teardown_container_local,
};
use super::wire_types::{is_already_deleted_container_error, keeps_one_item};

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

/// Deletes a folder of a confirmed deletion that this device showed empty.
/// Returns whether it is gone. If something was put into it while the server
/// answered, it stays here until the sync of its deletion settles that.
pub(super) fn delete_selected_folder<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    folder: &str,
    is_sent: bool,
    required_ancestor_id: Option<&str>,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let mut deleted_at = None;
    if is_sent {
        match request_deletion(client, folder, required_ancestor_id, now_iso) {
            Err(ref err) if keeps_one_item(err) => return Ok(false),
            answer => deleted_at = Some(answer?),
        }
    }
    if get_container(storage, folder)?.is_some() {
        if local_container_content(storage, folder)?.is_some() {
            return Ok(false);
        }
        teardown_container_local(storage, folder, deleted_at.as_deref())?;
    }
    Ok(true)
}
