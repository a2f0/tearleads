//! Container `move`, replay-adopted `move`, `recite`, and best-effort
//! `recite_held_descendants` HTTP workflows.

use std::borrow::Cow;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::containers::list_all_containers;
use tearleads_client::repos::verified_manifests::list_object_manifest_bundles;
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use zeroize::Zeroizing;

use super::super::group_owners::check_stored_group_owners;
use super::super::http::SyncHttpClient;
use super::super::projections_citations::complete_served_access_manifest_bundle;
use super::super::projections_wire::HeldProjectionCitations;
use super::super::{SyncError, validate_path_segment};
use super::ack_persist::persist_acknowledged_container_recite_atomically;
use super::ack_verify::parse_and_verify_container_recite_ack;
use super::ancestor_repair::{fetch_single_container_projection, projection_for_wrapping};
use super::plan_helpers::read_projection_leaf;
use super::plan_move_recite::{
    AppliedContainerMove, MovePlanOutcome, build_container_move_plan, build_container_recite_plan,
};
use super::projection_verify::verify_container_writer_projection;
use super::stale_levels::StaleLevels;
use super::wire_types::{
    ContainerReciteAck, MAX_CONTAINER_PATH_LENGTH, MAX_RECITES_PER_PASS,
    classify_container_mutation_http_error,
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
    let is_applied = adopt_applied_move
        && read_projection_leaf(&source_projection)?.parent_id
            == Some(read_projection_leaf(&dest_projection)?.container_id);
    if !is_applied
        && let Some(renewed) = projection_for_wrapping(
            storage,
            client,
            crypto,
            rng,
            held,
            &dest_projection,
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
            &source_projection,
            ctx.group_policies,
            None,
        )?
        && let Some(renewed) = projection_for_wrapping(
            storage,
            client,
            crypto,
            rng,
            held,
            &source_projection,
            ctx,
            known_keks,
        )?
    {
        source_projection = Cow::Owned(renewed);
        let refreshed = ctx.accept_held(storage, client, held, dest_projection)?;
        if matches!(refreshed, Cow::Owned(_))
            && let Some(container_id) = StaleLevels::of(storage, &refreshed, ctx.group_policies)?
                .container_ids
                .into_iter()
                .next()
        {
            return Err(SyncError::ContainerKekRepairRequired { container_id });
        }
        dest_projection = refreshed;
    }
    let (source_projection, dest_projection) = (&*source_projection, &*dest_projection);
    let checkpoints = ctx.load_checkpoints(storage)?;
    let outcome = build_container_move_plan(
        crypto,
        rng,
        &ctx.rotation_input(source_projection, None, &checkpoints, known_keks),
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
    check_stored_group_owners(storage, projection, ctx.group_policies)?;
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
        check_stored_group_owners(storage, proj, ctx.group_policies)?;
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
    let plan =
        match build_container_recite_plan(rng, proj, ctx.author, ctx.group_policies, ctx.now_iso) {
            Ok(plan) => plan,
            Err(SyncError::ContainerAuthorAccess(_)) => return Ok(false),
            Err(SyncError::Keying(ref r))
                if matches!(
                    r.kind,
                    KeyingRefusalKind::Verification(
                        KeyingVerificationCode::InvalidShape
                            | KeyingVerificationCode::ObjectMismatch
                    )
                ) =>
            {
                return Ok(false);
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
            return Ok(false);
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
    Ok(true)
}

fn load_pinned_container_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    container_id: &str,
) -> Result<Option<Value>, SyncError> {
    let Some(cp) =
        get_access_manifest_checkpoint(storage, "container", organization_id, container_id)?
    else {
        return Ok(None);
    };
    let bundles =
        list_object_manifest_bundles(storage, organization_id, "container", container_id, 8)?;
    let Some(row) = bundles
        .into_iter()
        .find(|b| b.manifest_hash == cp.manifest_hash)
    else {
        return Ok(None);
    };
    let raw: Value = serde_json::from_str(&row.bundle_json)
        .map_err(|e| SyncError::Protocol(format!("corrupt cached manifest bundle: {e}")))?;
    complete_served_access_manifest_bundle(&raw).map(Some)
}

/// Best-effort recitation of locally pinned descendants under `ancestor_ids`
/// inside `organization_id` (`reciteHeldDescendants` using local SQLite
/// checkpoints & verified manifest bundles with zero extra projection fetches).
///
/// # Errors
/// Propagates transport/HTTP-5xx/401/ack-forgery errors; isolates non-admin,
/// budget-exhausted, and non-401 4xx refusals per descendant.
pub fn recite_held_pinned_descendants<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    organization_id: &str,
    ancestor_ids: &[String],
    ctx: &ContainerMutationContext<'_>,
) -> Result<Vec<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    if ancestor_ids.is_empty() {
        return Ok(Vec::new());
    }
    let all = list_all_containers(storage)?;
    let parent_by_id: tearleads_core::canonical::StringMap<Option<String>> =
        tearleads_core::canonical::StringMap::from_pairs(
            all.into_iter()
                .filter(|c| c.organization_id == organization_id)
                .map(|c| (c.id, c.parent_id)),
        );

    let mut candidates: Vec<(usize, String, Vec<String>)> = Vec::new();
    for cid in parent_by_id.keys() {
        if ancestor_ids.iter().any(|a| a == cid) {
            continue;
        }
        let mut chain = Vec::new();
        let mut cur = Some(cid.as_str());
        let mut hits_ancestor = false;
        let mut valid = true;
        while let Some(id) = cur {
            if chain.len() >= MAX_CONTAINER_PATH_LENGTH || chain.iter().any(|x| x == id) {
                valid = false;
                break;
            }
            if ancestor_ids.iter().any(|a| a == id) {
                hits_ancestor = true;
            }
            chain.push(id.to_owned());
            let Some(p) = parent_by_id.get(id) else {
                valid = false;
                break;
            };
            cur = p.as_deref();
        }
        if valid && hits_ancestor {
            chain.reverse();
            candidates.push((chain.len(), cid.clone(), chain));
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut candidates, |a, b| {
        a.0.cmp(&b.0)
            .then_with(|| compare_canonical_strings(&a.1, &b.1))
    });

    let mut recited = Vec::new();
    for (_, cid, path_ids) in candidates.into_iter().take(MAX_RECITES_PER_PASS) {
        let mut path_bundles = Vec::with_capacity(path_ids.len());
        let mut all_pinned = true;
        for node_id in &path_ids {
            let Some(bundle) = load_pinned_container_bundle(storage, organization_id, node_id)?
            else {
                all_pinned = false;
                break;
            };
            path_bundles.push(bundle);
        }
        if !all_pinned {
            continue;
        }
        let container_keks: Vec<Value> = path_bundles
            .iter()
            .filter_map(|bundle| {
                let key_epoch_id = bundle
                    .get("state")
                    .and_then(|s| s.get("containerKeyEpochId"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())?;
                Some(crate::json_obj! {
                                    "containerKeyEpoch": 1,
                                    "containerKeyEpochId": key_epoch_id,
                })
            })
            .collect();
        if container_keks.len() != path_bundles.len() {
            continue;
        }
        let synth = crate::json_obj! {
            "containerId": &cid,
            "organizationId": organization_id,
            "path": path_bundles,
            "containerKeks": container_keks,
        };
        if submit_best_effort_recite(storage, client, rng, &synth, ctx)? {
            recited.push(cid);
        }
    }
    Ok(recited)
}
