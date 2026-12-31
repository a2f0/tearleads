//! Container `move`, replay-adopted `move`, `recite`, and best-effort
//! `recite_held_descendants` HTTP workflows.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::super::http::SyncHttpClient;
use super::super::projections_wire::HeldProjectionCitations;
use super::super::step_recipient_refresh::MutationPorts;
use super::super::{SyncError, validate_path_segment};
use super::ack_persist::persist_acknowledged_container_recite_atomically;
use super::ack_verify::{ContainerMutationAckWire, parse_and_verify_container_recite_ack};
use super::plan_move_recite::{ContainerRecitePlan, build_container_recite_plan};
use super::projection_verify::parse::{ContainerProjectionWire, ManifestBundleSliceWire};
use super::projection_verify::verify_container_writer_projection;
use super::wire_types::{
    ContainerReciteAck, ContainerRotationAck, MAX_RECITES_PER_PASS,
    classify_container_mutation_http_error,
};
use super::workflows::ContainerMutationContext;
use super::workflows_context::fetch_single_container_projection;
pub(in crate::sync) use super::workflows_move::move_container_for_replay;
pub use super::workflows_move::{MovedContainerOutcome, move_container, replay_move_container};
use super::workflows_recite_pinned::recite_pinned_descendants_best_effort_excluding;
pub(in crate::sync) use super::workflows_recite_pinned::{
    build_pinned_descendant_recite_projection, collect_pinned_descendant_recite_candidates,
    collect_unsynced_structural_ids,
};
pub use super::workflows_recite_pinned::{
    recite_held_pinned_descendants, recite_pinned_descendants_best_effort, rotation_changed_ids,
};
use crate::sync::trust::group_owners::check_stored_group_owners;
use crate::sync::trust::people_with_newer_keys::RESERVED_WORKFLOW_STEPS_AFTER_REPAIR;
use crate::sync::trust::served_organization::ServedProjectionRef;

/// Submits a single `POST /containers/{id}/recite` and conditionally persists
/// the verified recitation ack when every pinned path checkpoint still matches.
/// Returns `Ok((ack, persisted_locally))`.
///
/// # Errors
/// Returns [`SyncError`] on budget exhaustion, access refusal, HTTP error, ack
/// mismatch, or SQLite failure.
pub fn recite_container<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    projection: &Value,
    ctx: &ContainerMutationContext<'_>,
) -> Result<(ContainerReciteAck, bool), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    verify_container_writer_projection(
        ContainerProjectionWire::from_wire(projection),
        ManifestBundleSliceWire::empty(),
        ctx.signer_public_keys,
        ctx.group_policies,
    )?;
    check_stored_group_owners(
        storage,
        ServedProjectionRef::from_wire(projection),
        ctx.group_policies,
    )?;
    let plan = build_container_recite_plan(
        rng,
        ContainerProjectionWire::from_wire(projection),
        ctx.author,
        ctx.group_policies,
        ctx.now_iso,
    )?;
    validate_path_segment(&plan.head.container_id, "containerId")?;
    let endpoint = format!("/containers/{}/recite", plan.head.container_id);
    let resp = client
        .post_json_verified(storage, &endpoint, Some(&plan.request), true)
        .map_err(classify_container_mutation_http_error)?;
    let ack = parse_and_verify_container_recite_ack(
        &plan.head,
        ContainerMutationAckWire::from_wire(&resp),
    )?;
    let pin_refs: Vec<(&str, &str, u64, &str)> = plan
        .expected_path_pins
        .iter()
        .map(|(oid, cid, ep, mh)| (oid.as_str(), cid.as_str(), *ep, mh.as_str()))
        .collect();
    let persisted = persist_acknowledged_container_recite_atomically(
        storage,
        &plan.head,
        &ack,
        &pin_refs,
        ctx.now_iso,
    )?;
    Ok((ack, persisted))
}

/// Best-effort descendant re-citation (`reciteHeldDescendants` in `recite.ts`):
/// sorts candidate descendant projections shallowest-first (ties broken
/// canonically by `containerId`), caps work at `MAX_RECITES_PER_PASS` (`8`),
/// and isolates non-forgery per-descendant refusals (non-admin access,
/// exhausted recitation budget, cross-org scope, or HTTP errors) while
/// propagating projection verification and ack-correlation forgery errors.
///
/// # Errors
/// Returns [`SyncError`] if any candidate descendant projection fails
/// cryptographic verification or if the server returns a tampered recite ack.
pub fn recite_held_descendants<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    descendant_projections: &[Value],
    ctx: &ContainerMutationContext<'_>,
) -> Result<Vec<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut ranked: Vec<(usize, &str, &Value)> = Vec::with_capacity(descendant_projections.len());
    for proj in descendant_projections {
        // Malformed or forged candidates ALWAYS fail hard before ranking/capping.
        verify_container_writer_projection(
            ContainerProjectionWire::from_wire(proj),
            ManifestBundleSliceWire::empty(),
            ctx.signer_public_keys,
            ctx.group_policies,
        )?;
        check_stored_group_owners(
            storage,
            ServedProjectionRef::from_wire(proj),
            ctx.group_policies,
        )?;
        let depth = proj
            .get("path")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| {
                SyncError::protocol("recite candidate projection missing non-empty path")
            })?
            .len();
        let cid = proj
            .get("containerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SyncError::protocol("recite candidate projection missing containerId")
            })?;
        ranked.push((depth, cid, proj));
    }
    tearleads_core::canonical::sort_stable_by(&mut ranked, |a, b| {
        a.0.cmp(&b.0)
            .then_with(|| compare_canonical_strings(a.1, b.1))
    });

    let mut recited = Vec::new();
    for (_, cid, proj) in ranked.into_iter().take(MAX_RECITES_PER_PASS) {
        if submit_best_effort_recite(storage, client, rng, proj, ctx)? {
            recited.push(cid.to_owned());
        }
    }
    Ok(recited)
}

pub(in crate::sync) fn plan_best_effort_recite<R: RngPort + ?Sized>(
    rng: &mut R,
    proj: &Value,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Option<(String, ContainerRecitePlan)>, SyncError> {
    let plan = match build_container_recite_plan(
        rng,
        ContainerProjectionWire::from_wire(proj),
        ctx.author,
        ctx.group_policies,
        ctx.now_iso,
    ) {
        Ok(plan) => plan,
        Err(SyncError::ContainerAuthorAccess(_)) => return Ok(None),
        Err(SyncError::Keying(ref r))
            if matches!(
                r.kind,
                KeyingRefusalKind::Verification(
                    KeyingVerificationCode::InvalidShape | KeyingVerificationCode::ObjectMismatch
                )
            ) =>
        {
            return Ok(None);
        }
        Err(err) => return Err(err),
    };
    validate_path_segment(&plan.head.container_id, "containerId")?;
    let endpoint = format!("/containers/{}/recite", plan.head.container_id);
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
    resp: &Value,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let ack = parse_and_verify_container_recite_ack(
        &plan.head,
        ContainerMutationAckWire::from_wire(resp),
    )
    .map_err(map_recite_ack_refusal)?;
    let pin_refs: Vec<(&str, &str, u64, &str)> = plan
        .expected_path_pins
        .iter()
        .map(|(oid, c, ep, mh)| (oid.as_str(), c.as_str(), *ep, mh.as_str()))
        .collect();
    persist_acknowledged_container_recite_atomically(storage, &plan.head, &ack, &pin_refs, now_iso)
        .map_err(map_recite_ack_refusal)
}

fn submit_best_effort_recite<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    proj: &Value,
    ctx: &ContainerMutationContext<'_>,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let Some((endpoint, plan)) = plan_best_effort_recite(rng, proj, ctx)? else {
        return Ok(false);
    };
    let resp = match client
        .post_json_verified(storage, &endpoint, Some(&plan.request), true)
        .map_err(classify_container_mutation_http_error)
    {
        Ok(resp) => resp,
        Err(err) if is_ignorable_recite_http_error(&err) => return Ok(false),
        Err(err) => return Err(err),
    };
    let _ = commit_best_effort_recite_ack(storage, &plan, &resp, ctx.now_iso)?;
    Ok(true)
}

/// Returns `true` when any container on `projection`'s verified path matches `pred`.
pub(in crate::sync) fn projection_path_intersects(
    projection: &Value,
    mut pred: impl FnMut(&str) -> bool,
) -> bool {
    projection
        .get("path")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|bundle| bundle.pointer("/state/containerId").and_then(Value::as_str))
        .any(&mut pred)
}

pub(super) fn recite_moved_descendants<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    organization_id: &str,
    ack: &ContainerRotationAck,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let changed = rotation_changed_ids(ack);
    let author = ports.exec.author_for_organization(organization_id);
    let recited = ports
        .exec
        .with_org_mutation_context(&author, now_iso, |ctx, _| {
            recite_pinned_descendants_best_effort(
                ports.storage,
                ports.client,
                ports.rng,
                organization_id,
                &changed,
                ctx,
            )
        })?;
    for cid in &recited {
        ports.exec.remove_verified_container_projection(cid);
    }
    for carried in &ack.carried_rekeys {
        ports
            .exec
            .remove_verified_container_projection(&carried.container_id);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn finish_repaired_ancestors<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    loop_res: Result<Value, SyncError>,
    repaired_order: Vec<String>,
    changed_ids: &[String],
    skip_subtree: Option<&str>,
    ctx: &ContainerMutationContext<'_>,
) -> Result<(Value, Vec<String>), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    match loop_res {
        Ok(projection) => {
            if changed_ids.is_empty() {
                return Ok((projection, repaired_order));
            }
            // Reserve headroom for the caller's main mutation + retry plus 1 optional refetch.
            let recited = recite_pinned_descendants_best_effort_excluding(
                storage,
                client,
                rng,
                &ctx.author.organization_id,
                changed_ids,
                skip_subtree,
                RESERVED_WORKFLOW_STEPS_AFTER_REPAIR + 1,
                ctx,
            )?;
            let refreshed = if projection_path_intersects(&projection, |cid| {
                recited.iter().any(|r| r == cid)
            }) {
                fetch_single_container_projection(storage, client, held, container_id, ctx)?
            } else {
                projection
            };
            Ok((refreshed, repaired_order))
        }
        Err(err) => {
            if !changed_ids.is_empty() && !err.blocks_best_effort_followup() {
                // Keep caller step headroom: callers such as `renew_returned_ancestor`
                // can absorb `ContainerKekRepairInaccessible` and continue the tape.
                let _ = recite_pinned_descendants_best_effort_excluding(
                    storage,
                    client,
                    rng,
                    &ctx.author.organization_id,
                    changed_ids,
                    None,
                    RESERVED_WORKFLOW_STEPS_AFTER_REPAIR,
                    ctx,
                )?;
            }
            Err(err)
        }
    }
}
