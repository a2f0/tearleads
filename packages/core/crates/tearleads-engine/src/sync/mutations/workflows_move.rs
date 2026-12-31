//! Container `move` and replay-adopted `move` HTTP workflows.

use std::borrow::Cow;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use zeroize::Zeroizing;

use super::super::{SyncError, validate_path_segment};
use super::ancestor_repair::{fetch_single_container_projection, projection_for_wrapping};
use super::plan_helpers::read_projection_leaf_wire;
use super::plan_move_recite::{
    AppliedContainerMove, MovePlanOutcome, assert_move_is_possible, build_container_move_plan,
};
use super::projection_verify::ContainerProjectionWire;
use super::stale_levels::StaleLevels;
use super::workflows::{
    ContainerMutationContext, RotatedContainerResult, finish_rotation_workflow,
};
use crate::sync::crawl::places::places_parse::parse_signed_child_projection_places;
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

#[derive(Clone, Copy)]
enum MoveMode {
    Standard { adopt_applied_move: bool },
    Replay,
}

impl MoveMode {
    const fn adopt_applied_move(self) -> bool {
        match self {
            Self::Standard { adopt_applied_move } => adopt_applied_move,
            Self::Replay => true,
        }
    }

    const fn check_child_place(self) -> bool {
        matches!(self, Self::Replay)
    }
}

/// Moves a container under `dest_projection` via `POST /containers/{id}/move`
/// (handling carried descendant rekeys on `409`). When `adopt_applied_move` is
/// `true` and the container already sits under the destination parent, adopts
/// the already-applied move without submitting a redundant rotation.
///
/// # Errors
/// Returns [`SyncError`] on path depth limit, cycle/root/system refusal, HTTP
/// error, ack mismatch, or SQLite persistence failure.
pub fn move_container<S, H, K, C, R>(
    ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    source_projection: ContainerProjectionWire<'_>,
    dest_projection: ContainerProjectionWire<'_>,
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
        ports,
        source_projection,
        dest_projection,
        MoveMode::Standard { adopt_applied_move },
        ctx,
        known_keks,
    )
}

/// Replay variant of [`move_container`] that verifies the child's typed signed
/// place before wrapping keys and again on the final `dest_projection` after
/// any `accept_held` or `projection_for_wrapping` refresh.
pub(in crate::sync) fn move_container_for_replay<S, H, K, C, R>(
    ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    source_projection: ContainerProjectionWire<'_>,
    dest_projection: ContainerProjectionWire<'_>,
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
        ports,
        source_projection,
        dest_projection,
        MoveMode::Replay,
        ctx,
        known_keks,
    )
}

#[inline(never)]
fn is_move_applied(
    mode: MoveMode,
    src: ContainerProjectionWire<'_>,
    dst: ContainerProjectionWire<'_>,
) -> Result<bool, SyncError> {
    Ok(mode.adopt_applied_move()
        && read_projection_leaf_wire(src)?.parent_id
            == Some(read_projection_leaf_wire(dst)?.container_id))
}

#[inline(never)]
fn check_move_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    mode: MoveMode,
    src: ContainerProjectionWire<'_>,
    dst: ContainerProjectionWire<'_>,
    signer_user_id: &str,
) -> Result<(), SyncError> {
    let leaf = read_projection_leaf_wire(src)?;
    assert_move_is_possible(&leaf, &read_projection_leaf_wire(dst)?)?;
    if !mode.check_child_place() {
        return Ok(());
    }
    let places = parse_signed_child_projection_places(dst.as_raw(), leaf.container_id)?;
    assert_signed_child_place_is_known(storage, signer_user_id, &places)
}

fn move_container_inner<S, H, K, C, R>(
    ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    source_projection: ContainerProjectionWire<'_>,
    dest_projection: ContainerProjectionWire<'_>,
    mode: MoveMode,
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
    let mut src = ctx.accept_held_on_lane(ports, Cow::Borrowed(source_projection.as_raw()))?;
    let mut dst = ctx.accept_held_on_lane(ports, Cow::Borrowed(dest_projection.as_raw()))?;
    let signer = &ctx.author.signer_user_id;
    let applied = is_move_applied(
        mode,
        ContainerProjectionWire::from_wire(&src),
        ContainerProjectionWire::from_wire(&dst),
    )?;
    // No answer of the user about the folder's place would make a circle possible.
    if !applied {
        check_move_place(
            ports.storage,
            mode,
            ContainerProjectionWire::from_wire(&src),
            ContainerProjectionWire::from_wire(&dst),
            signer,
        )?;
        if let Some(renewed) = projection_for_wrapping(
            ports,
            ContainerProjectionWire::from_wire(&dst),
            ctx,
            known_keks,
        )? {
            dst = Cow::Owned(renewed);
            // The repair can change folders above the source too.
            src = ctx.accept_held_on_lane(ports, src)?;
        }
        if StaleLevels::leaf_has_newer_group_key(
            ports.storage,
            ContainerProjectionWire::from_wire(&src),
            ctx.group_policies,
            None,
        )? && let Some(renewed) = projection_for_wrapping(
            ports,
            ContainerProjectionWire::from_wire(&src),
            ctx,
            known_keks,
        )? {
            src = Cow::Owned(renewed);
            let refreshed = ctx.accept_held_on_lane(ports, dst)?;
            if matches!(refreshed, Cow::Owned(_))
                && let Some(container_id) = StaleLevels::of(
                    ports.storage,
                    ContainerProjectionWire::from_wire(&refreshed),
                    ctx.group_policies,
                )?
                .container_ids
                .into_iter()
                .next()
            {
                return Err(SyncError::ContainerKekRepairRequired { container_id });
            }
            dst = refreshed;
        }
    }
    let (src_wire, dst_wire) = (
        ContainerProjectionWire::from_wire(&src),
        ContainerProjectionWire::from_wire(&dst),
    );
    if !is_move_applied(mode, src_wire, dst_wire)? {
        check_move_place(ports.storage, mode, src_wire, dst_wire, signer)?;
    }
    let checkpoints = ctx.load_checkpoints(ports.storage)?;
    let outcome = build_container_move_plan(
        ports.crypto,
        ports.rng,
        &ctx.rotation_input(src_wire, None, &checkpoints, known_keks),
        dst_wire,
        mode.adopt_applied_move(),
    )?;
    match outcome {
        MovePlanOutcome::AlreadyApplied(applied) => {
            Ok(MovedContainerOutcome::AlreadyApplied(applied))
        }
        MovePlanOutcome::Plan(plan) => {
            validate_path_segment(&plan.head.container_id, "containerId")?;
            let endpoint = format!("/containers/{}/move", plan.head.container_id);
            let rotated = finish_rotation_workflow(ports, &endpoint, *plan, ctx, known_keks)?;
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
pub fn replay_move_container<S, H, K, C, R>(
    ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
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
    let source = fetch_single_container_projection(
        ports.storage,
        ports.client,
        ports.held_citations,
        container_id,
        ctx,
    )?;
    let dest = fetch_single_container_projection(
        ports.storage,
        ports.client,
        ports.held_citations,
        destination_parent_id,
        ctx,
    )?;
    move_container(
        ports,
        ContainerProjectionWire::from_wire(&source),
        ContainerProjectionWire::from_wire(&dest),
        true,
        ctx,
        known_keks,
    )
}
