//! Container `move`, replay-adopted `move`, `recite`, and best-effort
//! `recite_held_descendants` HTTP workflows.

use serde_json::Value;
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::super::SyncError;
use super::super::step_recipient_refresh::MutationPorts;
use super::ack_persist::persist_acknowledged_container_recite_atomically;
use super::ack_verify::{ContainerMutationAckWire, parse_and_verify_container_recite_ack};
use super::plan_move_recite::{ContainerRecitePlan, build_container_recite_plan};
use super::projection_verify::parse::ContainerProjectionWire;
use super::wire_types::ContainerRotationAck;
use super::workflows::ContainerMutationContext;
pub use super::workflows_move::{MoveMode, MovedContainerOutcome, move_container};
use super::workflows_recite_pinned::PinnedReciteScope;
pub(in crate::sync) use super::workflows_recite_pinned::{
    build_pinned_descendant_recite_projection, collect_pinned_descendant_recite_candidates,
    collect_unsynced_structural_ids,
};
pub use super::workflows_recite_pinned::{
    recite_held_pinned_descendants, recite_pinned_descendants_best_effort, rotation_changed_ids,
};
use crate::sync::transport::lane_ports::{PortTypes, SyncLanePorts};
use crate::sync::trust::people_with_newer_keys::RESERVED_WORKFLOW_STEPS_AFTER_REPAIR;

pub(in crate::sync) fn plan_best_effort_recite<R: RngPort + ?Sized>(
    rng: &mut R,
    proj: ContainerProjectionWire<'_>,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Option<(String, ContainerRecitePlan)>, SyncError> {
    let plan =
        match build_container_recite_plan(rng, proj, ctx.author, ctx.group_policies, ctx.now_iso) {
            Ok(plan) => plan,
            Err(SyncError::ContainerAuthorAccess(_)) => return Ok(None),
            Err(SyncError::Keying(ref r))
                if matches!(
                    r.kind,
                    KeyingRefusalKind::Verification(
                        KeyingVerificationCode::InvalidShape
                            | KeyingVerificationCode::ObjectMismatch
                    )
                ) =>
            {
                return Ok(None);
            }
            Err(err) => return Err(err),
        };
    let endpoint = plan.head.endpoint("recite")?;
    Ok(Some((endpoint, plan)))
}

pub(in crate::sync) const fn is_ignorable_recite_http_error(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus(http) if matches!(http.status, 400 | 403..=407 | 409..=428 | 430..=499)
    )
}

fn map_recite_ack_refusal(err: SyncError) -> SyncError {
    match err {
        SyncError::Crypto(msg) => SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            msg,
        )),
        SyncError::Protocol(msg) => SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            msg,
        )),
        other => other,
    }
}

pub(in crate::sync) fn commit_best_effort_recite_ack<S: StoragePort + ?Sized>(
    storage: &mut S,
    plan: &ContainerRecitePlan,
    resp: ContainerMutationAckWire<'_>,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let ack =
        parse_and_verify_container_recite_ack(&plan.head, resp).map_err(map_recite_ack_refusal)?;
    let pin_refs: Vec<(&str, &str, u64, &str)> = plan
        .expected_path_pins
        .iter()
        .map(|(oid, c, ep, mh)| (oid.as_str(), c.as_str(), *ep, mh.as_str()))
        .collect();
    persist_acknowledged_container_recite_atomically(storage, &plan.head, &ack, &pin_refs, now_iso)
        .map_err(map_recite_ack_refusal)
}

/// Returns `true` when any container on `projection`'s verified path matches `pred`.
pub(in crate::sync) fn projection_path_intersects(
    projection: ContainerProjectionWire<'_>,
    pred: impl FnMut(&str) -> bool,
) -> bool {
    projection.path_contains_any(pred)
}

pub(super) fn recite_moved_descendants<P: PortTypes>(
    ports: &mut MutationPorts<'_, '_, P>,
    organization_id: &str,
    ack: &ContainerRotationAck,
    now_iso: &str,
) -> Result<(), SyncError> {
    let changed = rotation_changed_ids(ack);
    let author = ports.exec.author_for_organization(organization_id);
    let recited = ports
        .exec
        .with_org_mutation_context(&author, now_iso, |ctx, _| {
            recite_pinned_descendants_best_effort(
                ports.storage,
                ports.client,
                ports.rng,
                &PinnedReciteScope::below(organization_id, &changed),
                ctx,
            )
        })?;
    for cid in &recited {
        ports.exec.remove_verified_container_projection(cid);
    }
    for carried in &ack.carried_rekeys {
        ports
            .exec
            .remove_verified_container_projection(&carried.head.container_id);
    }
    Ok(())
}

pub(super) fn finish_repaired_ancestors<P: PortTypes>(
    ports: &mut SyncLanePorts<'_, '_, P>,
    container_id: &str,
    loop_res: Result<Value, SyncError>,
    repaired_order: Vec<String>,
    changed_ids: &[String],
    skip_subtree: Option<&str>,
    ctx: &ContainerMutationContext<'_>,
) -> Result<(Value, Vec<String>), SyncError> {
    match loop_res {
        Ok(projection) => {
            if changed_ids.is_empty() {
                return Ok((projection, repaired_order));
            }
            // Reserve headroom for the caller's main mutation + retry plus 1 optional refetch.
            let scope = PinnedReciteScope {
                skip_subtree,
                reserve_steps: RESERVED_WORKFLOW_STEPS_AFTER_REPAIR + 1,
                ..PinnedReciteScope::below(&ctx.author.organization_id, changed_ids)
            };
            let recited = recite_pinned_descendants_best_effort(
                ports.storage,
                ports.client,
                ports.rng,
                &scope,
                ctx,
            )?;
            let refreshed = if projection_path_intersects(
                ContainerProjectionWire::from_wire(&projection),
                |cid| recited.iter().any(|r| r == cid),
            ) {
                ports.fetch_container(container_id, ctx)?
            } else {
                projection
            };
            Ok((refreshed, repaired_order))
        }
        Err(err) => {
            if !changed_ids.is_empty() && !err.blocks_best_effort_followup() {
                // Keep caller step headroom: callers such as `renew_returned_ancestor`
                // can absorb `ContainerKekRepairInaccessible` and continue the tape.
                let scope = PinnedReciteScope {
                    reserve_steps: RESERVED_WORKFLOW_STEPS_AFTER_REPAIR,
                    ..PinnedReciteScope::below(&ctx.author.organization_id, changed_ids)
                };
                let _ = recite_pinned_descendants_best_effort(
                    ports.storage,
                    ports.client,
                    ports.rng,
                    &scope,
                    ctx,
                )?;
            }
            Err(err)
        }
    }
}
