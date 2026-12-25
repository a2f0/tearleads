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
use super::wire_types::{is_already_deleted_container_error, is_outdated_state_error};

/// How often the folder is read before a deletion that is stale each time is given up.
const MAX_READS: usize = 2;

/// Deletes the folder `container_id` on the server, and returns when that was,
/// which may have been before. Returns `None`, and deletes nothing, if the folder
/// no longer lies in `required_ancestor_id`.
///
/// The signature names the place of the folder. It is signed for the place that this
/// device has verified last, and for the one the server has now if that is another.
///
/// # Errors
/// Returns [`SyncError`] if the folder cannot be read or verified, if the author may
/// not delete it, or if the server refuses the deletion.
#[allow(clippy::too_many_arguments)]
pub(super) fn delete_container_signed<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    required_ancestor_id: Option<&str>,
    now_iso: &str,
) -> Result<Option<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    validate_path_segment(container_id, "containerId")?;
    let mut known = exec
        .cached_container_projection(storage, container_id)?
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
                container_id,
                now_iso,
            )
        };
        let outcome = projection.and_then(|projection| {
            sign_and_delete(
                exec,
                client,
                rng,
                &projection,
                container_id,
                required_ancestor_id,
                now_iso,
            )
        });
        let outcome = match outcome {
            Err(ref err) if is_already_deleted_container_error(err) => Ok(Some(now_iso.to_owned())),
            outcome => outcome,
        };
        match outcome {
            Ok(Some(deleted_at)) => {
                exec.remove_verified_container_projection(container_id);
                return Ok(Some(deleted_at));
            }
            Err(ref err) if reads < MAX_READS && is_outdated_state_error(err) => {
                exec.remove_verified_container_projection(container_id);
            }
            // What this device knew may be older than what the user was shown.
            Ok(None) | Err(SyncError::ContainerAuthorAccess(_)) if reads == 0 => {
                exec.remove_verified_container_projection(container_id);
            }
            Err(ref err) if is_outdated_state_error(err) => {
                exec.remove_verified_container_projection(container_id);
                return outcome;
            }
            outcome => return outcome,
        }
    }
}

fn sign_and_delete<H, K, R>(
    exec: &DefaultSyncLaneExecutor,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    projection: &Value,
    container_id: &str,
    required_ancestor_id: Option<&str>,
    now_iso: &str,
) -> Result<Option<String>, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let Some(request) = build_container_delete_request(
        rng,
        projection,
        required_ancestor_id,
        exec.author(),
        exec.group_policies(),
        now_iso,
    )?
    else {
        return Ok(None);
    };
    let endpoint = format!("/containers/{container_id}/delete");
    let answer = client.post_json(&endpoint, Some(&request), true)?;
    let deleted_at = answer.get("deletedAt").and_then(Value::as_str);
    let deleted_at = deleted_at.filter(|at| !at.is_empty());
    Ok(Some(deleted_at.unwrap_or(now_iso).to_owned()))
}
