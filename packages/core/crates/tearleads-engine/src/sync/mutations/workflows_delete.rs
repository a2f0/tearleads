//! Deletes a folder on the server with a signed event
//! (`POST /containers/{id}/delete`).

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};

use super::super::http::SyncHttpClient;
use super::super::projections_wire::HeldProjectionCitations;
use super::super::{SyncError, validate_path_segment};
use super::ancestor_repair::fetch_single_container_projection;
use super::plan_delete::build_container_delete_request;
use super::wire_types::{is_already_deleted_container_error, is_outdated_state_error};
use super::workflows::ContainerMutationContext;

/// Deletes the folder `container_id` on the server, and returns when that was,
/// which may have been before. Returns `None`, and deletes nothing, if the folder
/// no longer lies in `required_ancestor_id`.
///
/// The folder is read right before the deletion is signed, since the signature
/// names its place. If the place changes in between, this reads and signs once more.
///
/// # Errors
/// Returns [`SyncError`] if the folder cannot be read or verified, if the author may
/// not delete it, or if the server refuses the deletion.
pub(super) fn delete_container_signed<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    required_ancestor_id: Option<&str>,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Option<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    validate_path_segment(container_id, "containerId")?;
    let mut may_sign_again = true;
    loop {
        match read_and_delete(
            storage,
            client,
            rng,
            held,
            container_id,
            required_ancestor_id,
            ctx,
        ) {
            Err(ref err) if is_already_deleted_container_error(err) => {
                return Ok(Some(ctx.now_iso.to_owned()));
            }
            Err(ref err) if may_sign_again && is_outdated_state_error(err) => {
                may_sign_again = false;
            }
            outcome => return outcome,
        }
    }
}

fn read_and_delete<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    required_ancestor_id: Option<&str>,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Option<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let projection = fetch_single_container_projection(storage, client, held, container_id, ctx)?;
    let Some(request) = build_container_delete_request(
        rng,
        &projection,
        required_ancestor_id,
        ctx.author,
        ctx.group_policies,
        ctx.now_iso,
    )?
    else {
        return Ok(None);
    };
    let endpoint = format!("/containers/{container_id}/delete");
    let answer = client.post_json(&endpoint, Some(&request), true)?;
    let deleted_at = answer.get("deletedAt").and_then(Value::as_str);
    let deleted_at = deleted_at.filter(|at| !at.is_empty());
    Ok(Some(deleted_at.unwrap_or(ctx.now_iso).to_owned()))
}
