//! Container `move` and replay-adopted `move` HTTP workflows.

use std::borrow::Cow;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use zeroize::Zeroizing;

use super::super::SyncError;
use super::ancestor_repair::projection_for_wrapping;
use super::plan_helpers::read_projection_leaf_wire;
use super::plan_move_recite::{
    AppliedContainerMove, MovePlanOutcome, assert_move_is_possible, build_container_move_plan,
};
use super::projection_verify::ContainerProjectionWire;
use super::stale_levels::StaleLevels;
use super::workflows::{ContainerMutationContext, RotatedContainerResult, submit_rotation_plan};
use crate::sync::crawl::places::places_parse::parse_signed_child_projection_places;
use crate::sync::crawl::signed_places::assert_signed_child_place_is_known;
use crate::sync::transport::lane_ports::SyncLanePorts;

/// Outcome of [`move_container`].
#[derive(Debug)]
pub enum MovedContainerOutcome {
    /// Move had already been applied on the server (replay adoption, no extra rotation).
    AlreadyApplied(AppliedContainerMove),
    /// Fresh move rotation committed and persisted locally.
    Moved(Box<RotatedContainerResult>),
}

/// Who asks for a move.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MoveMode {
    /// The user does, right now.
    Direct,
    /// A queue does, for the user, and may have asked before. So a move that the server
    /// has already stands, and the folder is moved only to where the user knows who can
    /// read it.
    Replay,
}

/// Moves a container under `dest_projection` via `POST /containers/{id}/move`
/// (handling carried descendant rekeys on `409`).
///
/// # Errors
/// Returns [`SyncError`] on path depth limit, cycle/root/system refusal, HTTP
/// error, ack mismatch, or SQLite persistence failure.
pub fn move_container<S, H, K, C, R>(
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
    let mut src = ports.accept_held(Cow::Borrowed(source_projection.as_raw()), ctx)?;
    let mut dst = ports.accept_held(Cow::Borrowed(dest_projection.as_raw()), ctx)?;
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
            src = ports.accept_held(src, ctx)?;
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
            let refreshed = ports.accept_held(dst, ctx)?;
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
        mode == MoveMode::Replay,
    )?;
    match outcome {
        MovePlanOutcome::AlreadyApplied(applied) => {
            Ok(MovedContainerOutcome::AlreadyApplied(applied))
        }
        MovePlanOutcome::Plan(plan) => {
            let rotated = submit_rotation_plan(ports, "move", *plan, ctx, known_keks)?;
            Ok(MovedContainerOutcome::Moved(Box::new(rotated)))
        }
    }
}

#[inline(never)]
fn is_move_applied(
    mode: MoveMode,
    src: ContainerProjectionWire<'_>,
    dst: ContainerProjectionWire<'_>,
) -> Result<bool, SyncError> {
    Ok(mode == MoveMode::Replay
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
    if mode == MoveMode::Direct {
        return Ok(());
    }
    let places = parse_signed_child_projection_places(dst.as_raw(), leaf.container_id)?;
    assert_signed_child_place_is_known(storage, signer_user_id, &places)
}
