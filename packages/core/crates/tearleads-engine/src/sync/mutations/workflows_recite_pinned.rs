//! Locally pinned descendant re-citation helpers shared by move, revoke, share,
//! group rematerialization, synchronous ancestor repair, and `RepairDocumentAncestorsStep`.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::containers::{
    has_unsynced_container_structural_intent, list_all_containers,
};
use tearleads_client::repos::verified_manifests::list_object_manifest_bundles;
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::{StringMap, compare_canonical_strings};

use super::super::SyncError;
use super::super::http::SyncHttpClient;
use super::super::people_with_newer_keys::RESERVED_WORKFLOW_STEPS_AFTER_REPAIR;
use super::super::projections_citations::complete_served_access_manifest_bundle;
use super::super::projections_wire::HeldProjectionCitations;
use super::super::step_projection_checkpoints::record_keying_security_incident;
use super::super::step_recipient_refresh::MutationPorts;
use super::wire_types::{
    ContainerRotationAck, MAX_CONTAINER_PATH_LENGTH, MAX_RECITES_PER_PASS,
    classify_container_mutation_http_error,
};
use super::workflows::ContainerMutationContext;
use super::workflows_context::fetch_single_container_projection;
use super::workflows_move_recite::{
    commit_best_effort_recite_ack, is_ignorable_recite_http_error, plan_best_effort_recite,
};

/// Deduplicated container IDs mutated by `ack` (primary + carried rekeys) in commit order.
#[must_use]
pub fn rotation_changed_ids(ack: &ContainerRotationAck) -> Vec<String> {
    let mut ids = Vec::with_capacity(1 + ack.carried_rekeys.len());
    ids.push(ack.primary.container_id.clone());
    for carried in &ack.carried_rekeys {
        if !ids.iter().any(|existing| existing == &carried.container_id) {
            ids.push(carried.container_id.clone());
        }
    }
    ids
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

fn bundle_state_str<'a>(bundle: &'a Value, field: &str) -> Option<&'a str> {
    bundle.get("state")?.get(field)?.as_str()
}

fn leaf_already_cites_ancestors(path_bundles: &[Value]) -> bool {
    let (Some((leaf, ancestors)), Some(parent)) = (
        path_bundles.split_last(),
        path_bundles
            .len()
            .checked_sub(2)
            .and_then(|i| path_bundles.get(i)),
    ) else {
        return false;
    };
    if bundle_state_str(leaf, "parentContainerId") != bundle_state_str(parent, "containerId") {
        return false;
    }
    let Some(deps) = leaf
        .pointer("/event/event/dependencyManifestHashes")
        .and_then(Value::as_array)
    else {
        return false;
    };
    ancestors.iter().all(|anc| {
        anc.get("manifestHash")
            .and_then(Value::as_str)
            .is_some_and(|mh| deps.iter().any(|d| d.as_str() == Some(mh)))
    })
}

pub(in crate::sync) fn collect_pinned_descendant_recite_candidates<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    ancestor_ids: &[String],
    skip_subtree: Option<&str>,
) -> Result<Vec<(String, Vec<String>)>, SyncError> {
    if ancestor_ids.is_empty() {
        return Ok(Vec::new());
    }
    let all = list_all_containers(storage)?;
    let parent_by_id: StringMap<Option<String>> = StringMap::from_pairs(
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
        let mut hits_skipped = false;
        let mut valid = true;
        while let Some(id) = cur {
            if chain.len() >= MAX_CONTAINER_PATH_LENGTH || chain.iter().any(|x| x == id) {
                valid = false;
                break;
            }
            if skip_subtree == Some(id) {
                hits_skipped = true;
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
        if valid && !hits_skipped && hits_ancestor {
            chain.reverse();
            candidates.push((chain.len(), cid.clone(), chain));
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut candidates, |a, b| {
        a.0.cmp(&b.0)
            .then_with(|| compare_canonical_strings(&a.1, &b.1))
    });
    Ok(candidates
        .into_iter()
        .map(|(_, cid, path_ids)| (cid, path_ids))
        .collect())
}

pub(in crate::sync) fn build_pinned_descendant_recite_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    cid: &str,
    path_ids: &[String],
) -> Result<Option<Value>, SyncError> {
    let mut path_bundles: Vec<Value> = Vec::with_capacity(path_ids.len());
    for node_id in path_ids {
        let Some(bundle) = load_pinned_container_bundle(storage, organization_id, node_id)? else {
            return Ok(None);
        };
        let expected_parent = path_bundles
            .last()
            .and_then(|p| bundle_state_str(p, "containerId"));
        if bundle_state_str(&bundle, "parentContainerId") != expected_parent
            && has_unsynced_container_structural_intent(storage, node_id)?
        {
            return Ok(None);
        }
        path_bundles.push(bundle);
    }
    if !leaf_already_cites_ancestors(&path_bundles) {
        let container_keks: Vec<Value> = path_bundles
            .iter()
            .filter_map(|b| {
                let id = bundle_state_str(b, "containerKeyEpochId").filter(|s| !s.is_empty())?;
                Some(crate::json_obj! { "containerKeyEpoch": 1, "containerKeyEpochId": id })
            })
            .collect();
        if container_keks.len() == path_bundles.len() {
            return Ok(Some(crate::json_obj! {
                "containerId": cid,
                "organizationId": organization_id,
                "path": path_bundles,
                "containerKeks": container_keks,
            }));
        }
    }
    Ok(None)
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
    recite_held_pinned_descendants_excluding(
        storage,
        client,
        rng,
        organization_id,
        ancestor_ids,
        None,
        0,
        ctx,
    )
}

#[allow(clippy::too_many_arguments)]
fn recite_held_pinned_descendants_excluding<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    organization_id: &str,
    ancestor_ids: &[String],
    skip_subtree: Option<&str>,
    reserve_steps: usize,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Vec<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let candidates = collect_pinned_descendant_recite_candidates(
        storage,
        organization_id,
        ancestor_ids,
        skip_subtree,
    )?;
    let mut recited = Vec::new();
    let mut attempted = 0_usize;
    for (cid, path_ids) in candidates {
        if attempted >= MAX_RECITES_PER_PASS {
            break;
        }
        if client
            .remaining_step_budget()
            .is_some_and(|rem| rem <= reserve_steps)
        {
            break;
        }
        let Some(synth) =
            build_pinned_descendant_recite_projection(storage, organization_id, &cid, &path_ids)?
        else {
            continue;
        };
        let Some((endpoint, plan)) = plan_best_effort_recite(rng, &synth, ctx)? else {
            continue;
        };
        attempted += 1;
        let resp = match client
            .post_json(&endpoint, Some(&plan.request), true)
            .map_err(classify_container_mutation_http_error)
        {
            Ok(resp) => resp,
            Err(err) if is_ignorable_recite_http_error(&err) => continue,
            Err(err) => return Err(err),
        };
        let _ = commit_best_effort_recite_ack(storage, &plan, &resp, ctx.now_iso)?;
        recited.push(cid);
    }
    Ok(recited)
}

/// Signs the locally pinned folders below `changed` again, and returns them.
/// The server has that change by then, so it stands. If recitation fails for
/// any reason other than a step-driven HTTP yield, local recitation writes are
/// rolled back, any integrity refusal is recorded as a security incident, and
/// `Ok(Vec::new())` is returned.
///
/// # Errors
/// Propagates step-driven HTTP yield sentinels and unrecoverable SQLite errors.
pub fn recite_pinned_descendants_best_effort<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    organization_id: &str,
    changed: &[String],
    ctx: &ContainerMutationContext<'_>,
) -> Result<Vec<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    recite_pinned_descendants_best_effort_excluding(
        storage,
        client,
        rng,
        organization_id,
        changed,
        None,
        0,
        ctx,
    )
}

#[allow(clippy::too_many_arguments)]
fn recite_pinned_descendants_best_effort_excluding<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    organization_id: &str,
    changed: &[String],
    skip_subtree: Option<&str>,
    reserve_steps: usize,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Vec<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    if changed.is_empty() {
        return Ok(Vec::new());
    }
    let mut failure = None;
    let recited = run_in_savepoint(storage, "recite_below_change", |tx| {
        recite_held_pinned_descendants_excluding(
            tx,
            client,
            rng,
            organization_id,
            changed,
            skip_subtree,
            reserve_steps,
            ctx,
        )
        .map_err(|err| {
            let undone = RepoError::InvalidInput(err.to_string());
            failure = Some(err);
            undone
        })
    });
    match (recited, failure) {
        (Err(RepoError::InvalidInput(_)), Some(err)) if err.is_step_http_yield() => Err(err),
        (Err(RepoError::InvalidInput(_)), Some(err)) => {
            record_keying_security_incident(
                storage,
                Some(client.api_origin()),
                "container.recite",
                "container",
                changed.first().map(String::as_str),
                Some(organization_id),
                &err,
                ctx.now_iso,
            );
            Ok(Vec::new())
        }
        (recited, _) => Ok(recited?),
    }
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
