//! Carried descendant rekey planning and `409 container_descendant_rekeys_required`
//! submission (`carriedDescendantRekeys.ts` and `mutationSubmit.ts` parity).

use std::collections::BTreeMap;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::folders::folder_key_parse::outdated_levels_in_keks;
use super::super::http::SyncHttpClient;
use super::super::projections::query_container_writer_projections;
use super::super::projections_wire::{DecodedContainerProjectionItem, HeldProjectionCitations};
use super::ack_verify::parse_and_verify_container_rotation_ack;
use super::author::UserEncryptionTarget;
use super::carried_rekey_stages::should_stage_carried_rekeys;
use super::carried_rekey_stages_submit::submit_staged_rotation_carrying_descendants;
use super::plan_helpers::read_projection_leaf;
use super::plan_kek_rotate::refresh_user_device_heads;
use super::plan_rekey::{ContainerRotationPlan, build_container_rekey_plan};
use super::projection_verify::is_missing_projection_signer;
use super::wire_types::{
    ContainerMutationPlanHead, ContainerRotationAck, MAX_STAGED_CARRIED_REKEYS,
    classify_container_mutation_http_error, parse_descendant_rekeys_required,
};
use super::workflows::ContainerMutationContext;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::trust::served_organization::hold_to_known_organization;

/// Re-roots `descendant` on an unaccepted speculative `rotated` ancestor
/// projection (`rebaseContainerWriterProjection` in `rekeyProjection.ts`).
///
/// Returns `None` when `descendant` does not sit strictly below `rotated`.
#[must_use]
pub fn rebase_container_writer_projection(descendant: &Value, rotated: &Value) -> Option<Value> {
    let rot_keks = rotated.get("containerKeks")?.as_array()?;
    let rot_path = rotated.get("path")?.as_array()?;
    let desc_keks = descendant.get("containerKeks")?.as_array()?;
    let desc_path = descendant.get("path")?.as_array()?;
    if rot_keks.len() != rot_path.len() || desc_keks.len() != desc_path.len() {
        return None;
    }
    let rotated_id = rot_keks.last()?.get("containerId")?.as_str()?;
    let idx = desc_keks
        .iter()
        .position(|k| k.get("containerId").and_then(Value::as_str) == Some(rotated_id))?;
    if idx + 1 >= desc_keks.len() {
        return None;
    }
    let mut next_path = rot_path.clone();
    next_path.extend(desc_path.iter().skip(idx + 1).cloned());
    let mut next_keks = rot_keks.clone();
    next_keks.extend(desc_keks.iter().skip(idx + 1).cloned());
    let mut rebased = descendant.clone();
    if let Some(obj) = rebased.as_object_mut() {
        obj.insert("path".to_owned(), Value::Array(next_path));
        obj.insert("containerKeks".to_owned(), Value::Array(next_keks));
    }
    Some(rebased)
}

/// Rebases a served descendant projection on the deepest already-planned
/// speculative ancestor in `speculative_paths` (`rebaseOnDeepestAncestor` in
/// `carriedDescendantRekeys.ts`).
///
/// Returns `None` if `served` does not sit below any speculative ancestor.
#[must_use]
pub fn rebase_on_deepest_ancestor(served: &Value, speculative_paths: &[Value]) -> Option<Value> {
    let mut best: Option<(usize, Value)> = None;
    for candidate in speculative_paths {
        let depth = candidate
            .get("path")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        if best
            .as_ref()
            .is_some_and(|(best_depth, _)| depth <= *best_depth)
        {
            continue;
        }
        if let Some(rebased) = rebase_container_writer_projection(served, candidate) {
            best = Some((depth, rebased));
        }
    }
    best.map(|(_, proj)| proj)
}

/// The folder IDs on `projection`'s path from root to leaf.
#[must_use]
pub fn path_container_ids(projection: &Value) -> Vec<String> {
    let levels = projection["path"].as_array().into_iter().flatten();
    levels
        .filter_map(|b| b.pointer("/state/containerId").and_then(Value::as_str))
        .map(str::to_owned)
        .collect()
}

/// The projection of the folder at `index` on the path of `descendant`.
#[must_use]
pub fn ancestor_projection(descendant: &Value, index: usize) -> Option<Value> {
    let path = descendant.get("path")?.as_array()?.get(..=index)?;
    let keks = descendant.get("containerKeks")?.as_array()?.get(..=index)?;
    let container_id = keks.last()?.get("containerId")?.clone();
    let mut ancestor = descendant.as_object()?.clone();
    ancestor.insert("containerId".to_owned(), container_id);
    ancestor.insert("path".to_owned(), Value::Array(path.to_vec()));
    ancestor.insert("containerKeks".to_owned(), Value::Array(keks.to_vec()));
    Some(Value::Object(ancestor))
}

/// The topmost folder above the one of `projection` that hangs on an older key of the
/// folder above it, and needs a new key first.
///
/// Does not look at groups: the server may refuse a rotation that changes more folders
/// than it has to. Whoever seals something for a folder below looks at them.
#[must_use]
pub fn outdated_folder_above(projection: &Value) -> Option<Value> {
    let keks = projection.get("containerKeks")?.as_array()?;
    let outdated = outdated_levels_in_keks(keks).find(|id| !id.is_empty())?;
    let index = keks
        .iter()
        .position(|level| level.get("containerId").and_then(Value::as_str) == Some(outdated))?;
    (index + 1 < keks.len())
        .then(|| ancestor_projection(projection, index))
        .flatten()
}

pub(super) fn fetch_served_descendant_projections<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    unique_ids: &[String],
    held: &mut HeldProjectionCitations,
) -> Result<BTreeMap<String, Value>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let batch = query_container_writer_projections(storage, client, unique_ids, held)?;
    let mut served_by_id: BTreeMap<String, Value> = BTreeMap::new();
    for item in batch.results {
        match item {
            DecodedContainerProjectionItem::Projection {
                container_id,
                projection,
                ..
            } => {
                let _ = served_by_id.insert(container_id, projection);
            }
            DecodedContainerProjectionItem::Failure { failure, .. } => {
                return Err(failure.into());
            }
        }
    }
    Ok(served_by_id)
}

/// Plans carried descendant rekeys in server-named parent-first order for a
/// primary rotation (`planCarriedDescendantRekeys` in `carriedDescendantRekeys.ts`).
///
/// Enforces:
/// - deduplicated non-empty `required_container_ids` <= `MAX_STAGED_CARRIED_REKEYS`
/// - every served projection matches its requested `containerId`
/// - every served projection sits strictly below the primary rotation (or a
///   deeper already-planned carried descendant)
/// - every descendant belongs to the same organization as the primary rotation
///
/// # Errors
/// Returns [`SyncError::ContainerCarriedRekeyLimit`] if the cap is exceeded,
/// [`SyncError::Protocol`] if a served projection is unrelated or cross-org, or
/// [`SyncError`] on HTTP/crypto/access failure.
#[allow(clippy::too_many_arguments)]
pub fn plan_carried_descendant_rekeys<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    primary_plan: &ContainerRotationPlan,
    required_container_ids: &[String],
    ctx: &ContainerMutationContext<'_>,
    base_known_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Vec<ContainerRotationPlan>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let unique_ids = validate_descendant_ids(required_container_ids)?;
    if unique_ids.is_empty() {
        return Ok(Vec::new());
    }
    let served_by_id = fetch_served_descendant_projections(storage, client, &unique_ids, held)?;
    plan_served_descendant_rekeys(
        storage,
        crypto,
        rng,
        primary_plan,
        &unique_ids,
        &served_by_id,
        ctx,
        base_known_keks,
    )
}

/// The container ids in `required_ids`, each once.
pub(in crate::sync) fn validate_descendant_ids(
    required_ids: &[String],
) -> Result<Vec<String>, SyncError> {
    let mut seen = StringSet::new();
    let mut unique = Vec::with_capacity(required_ids.len());
    for id in required_ids {
        if id.is_empty() {
            return Err(SyncError::protocol(
                "requiredContainerIds contains empty container ID",
            ));
        }
        if seen.insert(id.clone()) {
            unique.push(id.clone());
        }
    }
    if unique.len() > MAX_STAGED_CARRIED_REKEYS {
        return Err(SyncError::ContainerCarriedRekeyLimit);
    }
    Ok(unique)
}

/// `served` on the new keys of `speculative_paths`, if it is the folder `container_id` of that
/// organization and sits below the first of them.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the server sent another folder.
pub fn place_served_descendant(
    served: &Value,
    container_id: &str,
    organization_id: &str,
    speculative_paths: &[Value],
) -> Result<Value, SyncError> {
    let leaf = read_projection_leaf(served)?;
    if leaf.container_id != container_id {
        return Err(SyncError::Protocol(format!(
            "served descendant projection containerId {} disagreed with requested {container_id}",
            leaf.container_id
        )));
    }
    if leaf.organization_id != organization_id {
        return Err(SyncError::Protocol(format!(
            "descendant {container_id} belongs to organization {}, expected {organization_id}",
            leaf.organization_id
        )));
    }
    rebase_on_deepest_ancestor(served, speculative_paths).ok_or_else(|| {
        SyncError::Protocol(format!(
            "required descendant {container_id} does not sit below the rotated container"
        ))
    })
}

/// Checks that `user_targets` and `checkpoints` cover every direct user grant across all
/// verified `projections`, returning every unread or outdated person at once.
///
/// # Errors
/// Returns [`SyncError::PeopleUnread`] if any direct user recipient is unread or outdated,
/// or [`SyncError::Protocol`] if a projection leaf is malformed.
pub fn check_unread_people_of_folders<'a>(
    projections: impl IntoIterator<Item = &'a Value>,
    author_user_id: &str,
    user_targets: &tearleads_core::canonical::StringMap<UserEncryptionTarget>,
    checkpoints: &RecipientCheckpoints,
) -> Result<(), SyncError> {
    let list: Vec<&'a Value> = projections.into_iter().collect();
    check_unread_people_of_folders_slice(&list, author_user_id, user_targets, checkpoints)
}

#[inline(never)]
fn check_unread_people_of_folders_slice(
    projections: &[&Value],
    author_user_id: &str,
    user_targets: &tearleads_core::canonical::StringMap<UserEncryptionTarget>,
    checkpoints: &RecipientCheckpoints,
) -> Result<(), SyncError> {
    let mut unread: tearleads_core::canonical::StringMap<Vec<String>> =
        tearleads_core::canonical::StringMap::new();
    for &projection in projections {
        let state = read_projection_leaf(projection)?.state;
        let grants = state.get("directGrants").and_then(Value::as_array);
        match refresh_user_device_heads(
            state,
            grants.map_or(&[], Vec::as_slice),
            author_user_id,
            user_targets,
            checkpoints,
        ) {
            Err(SyncError::PeopleUnread(people)) => {
                for (id, states) in *people {
                    if let Some(entry) = unread.get_or_insert_default(&id) {
                        for state in states {
                            if !entry.contains(&state) {
                                entry.push(state);
                            }
                        }
                    }
                }
            }
            read => drop(read?),
        }
    }
    if unread.is_empty() {
        Ok(())
    } else {
        Err(SyncError::people_unread(unread))
    }
}

/// Plans the rekeys of `unique_ids`, which `primary_plan` carries, from what
/// the server sent for them.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn plan_served_descendant_rekeys<S, C, R>(
    storage: &mut S,
    crypto: &C,
    rng: &mut R,
    primary_plan: &ContainerRotationPlan,
    unique_ids: &[String],
    served_by_id: &BTreeMap<String, Value>,
    ctx: &ContainerMutationContext<'_>,
    base_known_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Vec<ContainerRotationPlan>, SyncError>
where
    S: StoragePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let primary_org_id = &primary_plan.head.organization_id;
    let checkpoints = ctx.load_checkpoints(storage)?;
    let mut speculative_paths: Vec<Value> = vec![primary_plan.writer_projection.clone()];
    let mut known_keks = base_known_keks.clone();
    let _ = known_keks.insert(
        primary_plan.container_key_epoch_id.clone(),
        primary_plan.container_kek.clone(),
    );
    let mut planned = Vec::with_capacity(unique_ids.len());

    // Check every served descendant's identity, organization, and placement under the
    // primary rotation before verifying signatures or asking to read unknown signers.
    let mut placed = Vec::with_capacity(unique_ids.len());
    for container_id in unique_ids {
        let served = served_by_id.get(container_id).ok_or_else(|| {
            SyncError::Protocol(format!(
                "missing served writer projection for required descendant {container_id}"
            ))
        })?;
        // Refuse a folder already known in another organization before placement or reads.
        let _ = hold_to_known_organization(storage, served)?;
        let _ = place_served_descendant(served, container_id, primary_org_id, &speculative_paths)?;
        placed.push((container_id, served));
    }

    let mut unread_signers = Vec::new();
    for (container_id, served) in &placed {
        match ctx.accept(storage, served) {
            Ok(()) => {}
            Err(err) if is_missing_projection_signer(&err) => {
                unread_signers.push((*container_id).clone());
            }
            Err(err) => return Err(err),
        }
    }
    if !unread_signers.is_empty() {
        return Err(SyncError::SignersUnread(unread_signers));
    }

    // All the people to read are named at once, so that each folder costs no request.
    check_unread_people_of_folders(
        placed.iter().map(|(_, served)| *served),
        &ctx.author.signer_user_id,
        ctx.user_targets,
        &checkpoints,
    )?;

    for (container_id, served) in placed {
        let rebased =
            place_served_descendant(served, container_id, primary_org_id, &speculative_paths)?;
        let input = ctx.rotation_input(&rebased, None, &checkpoints, &known_keks);
        let rekey_plan = build_container_rekey_plan(crypto, rng, &input)?;
        let _ = known_keks.insert(
            rekey_plan.container_key_epoch_id.clone(),
            rekey_plan.container_kek.clone(),
        );
        speculative_paths.push(rekey_plan.writer_projection.clone());
        planned.push(rekey_plan);
    }

    Ok(planned)
}

/// Output of [`submit_rotation_carrying_descendants`].
#[derive(Debug)]
pub struct SubmittedContainerRotation {
    /// Verified server acknowledgement for primary + carried descendant rekeys.
    pub ack: ContainerRotationAck,
    /// Carried descendant rekey plans submitted with the rotation (in request order).
    pub carried_plans: Vec<ContainerRotationPlan>,
}

/// Submits a rotation (`rekey`, `revoke`, or `move`) to `endpoint_path`.
/// If the server replies `409 container_descendant_rekeys_required` with
/// `requiredContainerIds`, plans those carried descendant rekeys via
/// [`plan_carried_descendant_rekeys`], attaches `containerRekeys`, resubmits once,
/// and cryptographically correlates every acknowledgement in the batch.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, `ContainerCarriedRekeyLimit`,
/// `ContainerPathTooDeep`, or ack correlation mismatch.
#[allow(clippy::too_many_arguments)]
pub fn submit_rotation_carrying_descendants<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    endpoint_path: &str,
    primary_plan: &ContainerRotationPlan,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<SubmittedContainerRotation, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    match client.post_json_verified(storage, endpoint_path, Some(&primary_plan.request), true) {
        Ok(resp) => {
            let ack = parse_and_verify_container_rotation_ack(&primary_plan.head, &[], &resp)?;
            Ok(SubmittedContainerRotation {
                ack,
                carried_plans: Vec::new(),
            })
        }
        Err(err) => {
            let Some(required_ids) = parse_descendant_rekeys_required(&err)? else {
                return Err(classify_container_mutation_http_error(err));
            };
            if required_ids.is_empty() {
                return Err(classify_container_mutation_http_error(err));
            }
            let unique_ids = validate_descendant_ids(&required_ids)?;
            let served_by_id =
                fetch_served_descendant_projections(storage, client, &unique_ids, held)?;
            let carried_plans = plan_served_descendant_rekeys(
                storage,
                crypto,
                rng,
                primary_plan,
                &unique_ids,
                &served_by_id,
                ctx,
                known_keks,
            )?;
            let carried_reqs: Vec<Value> =
                carried_plans.iter().map(|p| p.request.clone()).collect();
            if should_stage_carried_rekeys(&carried_reqs) {
                return submit_staged_rotation_carrying_descendants(
                    storage,
                    client,
                    crypto,
                    rng,
                    held,
                    endpoint_path,
                    primary_plan,
                    &unique_ids,
                    served_by_id,
                    carried_plans,
                    ctx,
                    known_keks,
                );
            }
            let mut body = primary_plan.request.clone();
            if let Some(obj) = body.as_object_mut() {
                obj.insert("containerRekeys".to_owned(), Value::Array(carried_reqs));
            }
            let resp = client
                .post_json_verified(storage, endpoint_path, Some(&body), true)
                .map_err(classify_container_mutation_http_error)?;
            let carried_heads: Vec<ContainerMutationPlanHead> =
                carried_plans.iter().map(|p| p.head.clone()).collect();
            let ack =
                parse_and_verify_container_rotation_ack(&primary_plan.head, &carried_heads, &resp)?;
            Ok(SubmittedContainerRotation { ack, carried_plans })
        }
    }
}
