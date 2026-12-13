//! Container `move`, replay-adopted `move`, `recite`, and best-effort
//! `recite_held_descendants` HTTP workflows.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use zeroize::Zeroizing;

use super::super::http::SyncHttpClient;
use super::super::projections_wire::HeldProjectionCitations;
use super::super::{SyncError, validate_path_segment};
use super::ack_persist::persist_acknowledged_container_recite_atomically;
use super::ack_verify::parse_and_verify_container_recite_ack;
use super::ancestor_repair::fetch_single_container_projection;
use super::plan_move_recite::{
    AppliedContainerMove, MovePlanOutcome, build_container_move_plan, build_container_recite_plan,
};
use super::plan_rekey::ContainerRotationPlanInput;
use super::projection_verify::verify_container_writer_projection;
use super::wire_types::{
    ContainerReciteAck, MAX_RECITES_PER_PASS, classify_container_mutation_http_error,
};
use super::workflows::{
    ContainerMutationContext, RotatedContainerResult, finish_rotation_workflow,
};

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
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<MovedContainerOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    verify_container_writer_projection(
        source_projection,
        &[],
        ctx.signer_public_keys,
        ctx.group_policies,
    )?;
    verify_container_writer_projection(
        dest_projection,
        &[],
        ctx.signer_public_keys,
        ctx.group_policies,
    )?;
    let outcome = build_container_move_plan(
        crypto,
        rng,
        &ContainerRotationPlanInput {
            projection: source_projection,
            keyring_entries_override: None,
            author: ctx.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            known_keks,
            signed_at: ctx.now_iso,
        },
        dest_projection,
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
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<MovedContainerOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let source = fetch_single_container_projection(
        client,
        held,
        container_id,
        ctx.signer_public_keys,
        ctx.group_policies,
    )?;
    let dest = fetch_single_container_projection(
        client,
        held,
        destination_parent_id,
        ctx.signer_public_keys,
        ctx.group_policies,
    )?;
    move_container(
        storage, client, crypto, rng, held, &source, &dest, true, ctx, known_keks,
    )
}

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
        projection,
        &[],
        ctx.signer_public_keys,
        ctx.group_policies,
    )?;
    let plan =
        build_container_recite_plan(rng, projection, ctx.author, ctx.group_policies, ctx.now_iso)?;
    validate_path_segment(&plan.head.container_id, "containerId")?;
    let endpoint = format!("/containers/{}/recite", plan.head.container_id);
    let resp = client
        .post_json(&endpoint, Some(&plan.request), true)
        .map_err(classify_container_mutation_http_error)?;
    let ack = parse_and_verify_container_recite_ack(&plan.head, &resp)?;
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
        verify_container_writer_projection(proj, &[], ctx.signer_public_keys, ctx.group_policies)?;
        let depth = proj
            .get("path")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| {
                SyncError::Protocol("recite candidate projection missing non-empty path".to_owned())
            })?
            .len();
        let cid = proj
            .get("containerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SyncError::Protocol("recite candidate projection missing containerId".to_owned())
            })?;
        ranked.push((depth, cid, proj));
    }
    tearleads_core::canonical::sort_stable_by(&mut ranked, |a, b| {
        a.0.cmp(&b.0)
            .then_with(|| compare_canonical_strings(a.1, b.1))
    });

    let mut recited = Vec::new();
    for (_, cid, proj) in ranked.into_iter().take(MAX_RECITES_PER_PASS) {
        let plan = match build_container_recite_plan(
            rng,
            proj,
            ctx.author,
            ctx.group_policies,
            ctx.now_iso,
        ) {
            Ok(plan) => plan,
            Err(SyncError::ContainerAuthorAccess(_)) => continue,
            Err(SyncError::Keying(ref r))
                if matches!(
                    r.kind,
                    KeyingRefusalKind::Verification(
                        KeyingVerificationCode::InvalidShape
                            | KeyingVerificationCode::ObjectMismatch
                    )
                ) =>
            {
                continue;
            }
            Err(err) => return Err(err),
        };
        validate_path_segment(&plan.head.container_id, "containerId")?;
        let endpoint = format!("/containers/{}/recite", plan.head.container_id);
        let resp = match client
            .post_json(&endpoint, Some(&plan.request), true)
            .map_err(classify_container_mutation_http_error)
        {
            Ok(resp) => resp,
            Err(SyncError::HttpStatus { status, .. })
                if (400..500).contains(&status) && status != 401 =>
            {
                continue;
            }
            Err(err) => return Err(err),
        };
        let ack = parse_and_verify_container_recite_ack(&plan.head, &resp)?;
        let pin_refs: Vec<(&str, &str, u64, &str)> = plan
            .expected_path_pins
            .iter()
            .map(|(oid, c, ep, mh)| (oid.as_str(), c.as_str(), *ep, mh.as_str()))
            .collect();
        let _ = persist_acknowledged_container_recite_atomically(
            storage,
            &plan.head,
            &ack,
            &pin_refs,
            ctx.now_iso,
        )?;
        recited.push(cid.to_owned());
    }
    Ok(recited)
}
