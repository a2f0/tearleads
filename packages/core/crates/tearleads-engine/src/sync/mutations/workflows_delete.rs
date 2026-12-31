//! Deletes a folder on the server with a signed event
//! (`POST /containers/{id}/delete`).

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};

use super::super::executor::DefaultSyncLaneExecutor;
use super::super::executor_trust::fetch_and_verify_container_projection;
use super::super::http::SyncHttpClient;
use super::super::projections_wire::HeldProjectionCitations;
use super::super::{SyncError, validate_path_segment};
use super::plan_delete::build_container_delete_request;
use super::projection_verify::ContainerProjectionWire;
use super::wire_types::{is_already_deleted_container_error, is_outdated_state_error};

/// How often the folder is read before a deletion that is stale each time is given up.
const MAX_READS: usize = 2;

/// Target folder, optional required ancestor, and signing timestamp for
/// [`super::delete_container::delete_container_on_server`].
#[derive(Debug, Clone, Copy)]
pub struct DeleteContainerTarget<'a> {
    /// Target container ID to delete.
    pub container_id: &'a str,
    /// Optional ancestor container ID that must still contain the folder.
    pub required_ancestor_id: Option<&'a str>,
    /// Current ISO-8601 UTC timestamp for signatures and fallback deletion time.
    pub now_iso: &'a str,
}

/// Deletes the folder `target.container_id` on the server, and returns when that was,
/// which may have been before. Returns `None`, and deletes nothing, if the folder
/// no longer lies in `target.required_ancestor_id`.
///
/// The signature names the place of the folder. It is signed for the place that this
/// device has verified last, and for the one the server has now if that is another.
///
/// # Errors
/// Returns [`SyncError`] if the folder cannot be read or verified, if the author may
/// not delete it, or if the server refuses the deletion.
pub(super) fn delete_container_signed<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    target: &DeleteContainerTarget<'_>,
) -> Result<Option<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    validate_path_segment(target.container_id, "containerId")?;
    let mut known = exec
        .cached_container_projection(storage, target.container_id)?
        .cloned();
    let mut reads = 0;
    loop {
        let projection = if let Some(known) = known.take() {
            Ok(known)
        } else {
            reads += 1;
            fetch_and_verify_container_projection(
                exec,
                storage,
                client,
                held,
                target.container_id,
                target.now_iso,
            )
        };
        let outcome = projection.and_then(|projection| {
            sign_and_delete(
                exec,
                storage,
                client,
                rng,
                ContainerProjectionWire::from_wire(&projection),
                target,
            )
        });
        let outcome = match outcome {
            Err(ref err) if is_already_deleted_container_error(err) => {
                Ok(Some(target.now_iso.to_owned()))
            }
            outcome => outcome,
        };
        let outdated = matches!(&outcome, Err(err) if is_outdated_state_error(err));
        // What this device knew may be older than what the user was shown.
        let retry_cached = reads == 0
            && matches!(
                &outcome,
                Ok(None) | Err(SyncError::ContainerAuthorAccess(_))
            );
        if outdated || retry_cached || matches!(outcome, Ok(Some(_))) {
            exec.remove_verified_container_projection(target.container_id);
        }
        match outcome {
            Err(_) if outdated && reads < MAX_READS => {}
            _ if retry_cached => {}
            outcome => return outcome,
        }
    }
}

fn sign_and_delete<S, H, K, R>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    projection: ContainerProjectionWire<'_>,
    target: &DeleteContainerTarget<'_>,
) -> Result<Option<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let Some(request) = build_container_delete_request(
        rng,
        projection,
        target.required_ancestor_id,
        exec.author(),
        exec.group_policies(),
        target.now_iso,
    )?
    else {
        return Ok(None);
    };
    let endpoint = format!("/containers/{}/delete", target.container_id);
    let answer = client.post_json_verified(storage, &endpoint, Some(&request), true)?;
    let deleted_at = answer.get("deletedAt").and_then(Value::as_str);
    let deleted_at = deleted_at.filter(|at| !at.is_empty());
    Ok(Some(deleted_at.unwrap_or(target.now_iso).to_owned()))
}
