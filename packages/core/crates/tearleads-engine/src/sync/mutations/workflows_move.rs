//! Container `move` and replay-adopted `move` HTTP workflows.

use std::borrow::Cow;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use zeroize::Zeroizing;

use super::super::http::SyncHttpClient;
use super::super::projections_wire::HeldProjectionCitations;
use super::super::{SyncError, validate_path_segment};
use super::ancestor_repair::{fetch_single_container_projection, projection_for_wrapping};
use super::plan_helpers::read_projection_leaf;
use super::plan_move_recite::{
    AppliedContainerMove, MovePlanOutcome, assert_move_is_possible, build_container_move_plan,
};
use super::projection_verify::ContainerProjectionWire;
use super::stale_levels::StaleLevels;
use super::workflows::{
    ContainerMutationContext, RotatedContainerResult, finish_rotation_workflow,
};
use crate::sync::crawl::places::places_parse::parse_signed_projection_places;
use crate::sync::crawl::signed_places::assert_signed_child_place_is_known;
use crate::sync::transport::lane_ports::SyncLanePorts;

/// Outcome of [`move_container`] or [`replay_move_container`].
#[derive(Debug)]
pub enum MovedContainerOutcome {
    /// Move had already been applied on the server (replay adoption, no extra rotation).
    AlreadyApplied(AppliedContainerMove),
    /// Fresh move rotation committed and persisted locally.
    Moved(Box<RotatedContainerResult>),
}

/// Moves a container under `dest_projection` via `POST /containers/{id}/move`
/// (handling carried descendant rekeys on `409`). When `adopt_applied_move` is
/// `true` and the container already sits under the destination parent, adopts
/// the already-applied move without submitting a redundant rotation.
///
/// # Errors
/// Returns [`SyncError`] on path depth limit, cycle/root/system refusal, HTTP
/// error, ack mismatch, or SQLite persistence failure.
#[allow(clippy::too_many_arguments)]
pub fn move_container<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    source_projection: &Value,
    dest_projection: &Value,
    adopt_applied_move: bool,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<MovedContainerOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    move_container_inner(
        storage,
        client,
        crypto,
        rng,
        held,
        source_projection,
        dest_projection,
        adopt_applied_move,
        false,
        ctx,
        known_keks,
    )
}

/// Replay variant of [`move_container`] that verifies the child's typed signed
/// place before wrapping keys and again on the final `dest_projection` after
/// any `accept_held` or `projection_for_wrapping` refresh.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn move_container_for_replay<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    source_projection: &Value,
    dest_projection: &Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<MovedContainerOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    move_container_inner(
        storage,
        client,
        crypto,
        rng,
        held,
        source_projection,
        dest_projection,
        true,
        true,
        ctx,
        known_keks,
    )
}

#[allow(clippy::too_many_arguments)]
fn move_container_inner<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    source_projection: &Value,
    dest_projection: &Value,
    adopt_applied_move: bool,
    check_child_place: bool,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<MovedContainerOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut source_projection =
        ctx.accept_held(storage, client, held, Cow::Borrowed(source_projection))?;
    let mut dest_projection =
        ctx.accept_held(storage, client, held, Cow::Borrowed(dest_projection))?;
    let applied_check = |src: &Value, dst: &Value| -> Result<bool, SyncError> {
        Ok(adopt_applied_move
            && read_projection_leaf(src)?.parent_id
                == Some(read_projection_leaf(dst)?.container_id))
    };
    // No answer of the user about the folder's place would make a circle possible.
    let check_place = |storage: &mut S, src: &Value, dst: &Value| -> Result<(), SyncError> {
        let leaf = read_projection_leaf(src)?;
        assert_move_is_possible(&leaf, &read_projection_leaf(dst)?)?;
        if !check_child_place {
            return Ok(());
        }
        let user_id = &ctx.author.signer_user_id;
        let places = parse_signed_projection_places(dst, Some(leaf.container_id))?;
        assert_signed_child_place_is_known(storage, user_id, leaf.container_id, &places)
    };
    let is_applied = applied_check(&source_projection, &dest_projection)?;
    if !is_applied {
        check_place(storage, &source_projection, &dest_projection)?;
    }
    if !is_applied
        && let Some(renewed) = projection_for_wrapping(
            &mut SyncLanePorts::new(storage, client, crypto, rng, held),
            ContainerProjectionWire::from_wire(&dest_projection),
            ctx,
            known_keks,
        )?
    {
        dest_projection = Cow::Owned(renewed);
        // The repair can change folders above the source too.
        source_projection = ctx.accept_held(storage, client, held, source_projection)?;
    }
    if !is_applied
        && StaleLevels::leaf_has_newer_group_key(
            storage,
            ContainerProjectionWire::from_wire(&source_projection),
            ctx.group_policies,
            None,
        )?
        && let Some(renewed) = projection_for_wrapping(
            &mut SyncLanePorts::new(storage, client, crypto, rng, held),
            ContainerProjectionWire::from_wire(&source_projection),
            ctx,
            known_keks,
        )?
    {
        source_projection = Cow::Owned(renewed);
        let refreshed = ctx.accept_held(storage, client, held, dest_projection)?;
        if matches!(refreshed, Cow::Owned(_))
            && let Some(container_id) = StaleLevels::of(
                storage,
                ContainerProjectionWire::from_wire(&refreshed),
                ctx.group_policies,
            )?
            .container_ids
            .into_iter()
            .next()
        {
            return Err(SyncError::ContainerKekRepairRequired { container_id });
        }
        dest_projection = refreshed;
    }
    let (source_projection, dest_projection) = (&*source_projection, &*dest_projection);
    if !applied_check(source_projection, dest_projection)? {
        check_place(storage, source_projection, dest_projection)?;
    }
    let checkpoints = ctx.load_checkpoints(storage)?;
    let outcome = build_container_move_plan(
        crypto,
        rng,
        &ctx.rotation_input(source_projection, None, &checkpoints, known_keks),
        ContainerProjectionWire::from_wire(dest_projection),
        adopt_applied_move,
    )?;
    match outcome {
        MovePlanOutcome::AlreadyApplied(applied) => {
            Ok(MovedContainerOutcome::AlreadyApplied(applied))
        }
        MovePlanOutcome::Plan(plan) => {
            validate_path_segment(&plan.head.container_id, "containerId")?;
            let endpoint = format!("/containers/{}/move", plan.head.container_id);
            let rotated = finish_rotation_workflow(
                storage, client, crypto, rng, held, &endpoint, *plan, ctx, known_keks,
            )?;
            Ok(MovedContainerOutcome::Moved(Box::new(rotated)))
        }
    }
}

/// Replays a queued move by fetching live projections for `container_id` and
/// `destination_parent_id` and calling [`move_container`] with
/// `adopt_applied_move = true`.
///
/// # Errors
/// Returns [`SyncError`] on fetch, move planning, HTTP, or SQLite failure.
#[allow(clippy::too_many_arguments)]
pub fn replay_move_container<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    destination_parent_id: &str,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<MovedContainerOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let source = fetch_single_container_projection(storage, client, held, container_id, ctx)?;
    let dest =
        fetch_single_container_projection(storage, client, held, destination_parent_id, ctx)?;
    move_container(
        storage, client, crypto, rng, held, &source, &dest, true, ctx, known_keks,
    )
}
