//! Staged carried-rekey submission for container rotations (`rekey`, `revoke`,
//! `move`), including parent-first stale re-signing, missing-chunk recovery,
//! and best-effort stage abandonment on terminal errors.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::http::SyncHttpClient;
use super::ack_verify::{ContainerMutationAckWire, parse_and_verify_container_rotation_ack};
use super::carried_rekey_stages::{
    CarriedRekeyStageConflict, CarriedRekeyStageTarget, MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS,
    abandon_carried_rekey_stage_best_effort, open_carried_rekey_stage,
    parse_carried_rekey_stage_conflict, should_skip_stage_abandon,
    upload_carried_rekey_stage_chunks,
};
use super::carried_rekey_stages_policy::{
    carried_rekey_stage_stale_error, require_stale_manifest_head_changed,
};
use super::carried_rekeys::{
    CarriedRekeyPorts, SubmittedContainerRotation, VerifiedWriterProjection,
    check_served_descendant_placement, check_unread_people_of_folders,
    fetch_served_descendant_projections, path_container_ids,
};
use super::plan_rekey::{ContainerRotationPlan, build_container_rekey_plan};
use super::projection_verify::is_missing_projection_signer;
use super::wire_types::{ContainerMutationPlanHead, classify_container_mutation_http_error};
use super::workflows::ContainerMutationContext;
use crate::sync::trust::served_organization::{ServedProjectionRef, hold_to_known_organization};

/// Shared immutable context for staged carried-rekey rotation submission and stale re-signing.
pub(crate) struct StagedRotationContext<'a> {
    pub(crate) endpoint_path: &'a str,
    pub(crate) primary_plan: &'a ContainerRotationPlan,
    pub(crate) expected_ids: &'a [String],
    pub(crate) ctx: &'a ContainerMutationContext<'a>,
    pub(crate) base_known_keks: &'a StringMap<Zeroizing<[u8; 32]>>,
}

/// Mutable carried-descendant state refined across stale re-sign rounds.
pub(crate) struct StagedRotationState {
    pub(crate) served_by_id: BTreeMap<String, VerifiedWriterProjection>,
    pub(crate) carried_plans: Vec<ContainerRotationPlan>,
}

fn validate_stale_stage_ids(
    expected_ids: &[String],
    stale_ids: &[String],
) -> Result<(StringSet, Vec<String>), SyncError> {
    let expected_set: StringSet = expected_ids.iter().cloned().collect();
    let mut stale_set = StringSet::new();
    let mut unique_stale = Vec::with_capacity(stale_ids.len());
    for cid in stale_ids {
        if !expected_set.contains(cid) {
            return Err(SyncError::Protocol(format!(
                "carried-rekey stage reported unexpected stale containerId {cid}"
            )));
        }
        if stale_set.insert(cid.clone()) {
            unique_stale.push(cid.clone());
        }
    }
    if unique_stale.is_empty() {
        return Err(SyncError::protocol(
            "carried-rekey stage reported empty staleContainerIds",
        ));
    }
    Ok((stale_set, unique_stale))
}

fn resign_stale_staged_descendants<S, H, K, C, R>(
    ports: &mut CarriedRekeyPorts<'_, '_, S, H, K, C, R>,
    staged: &StagedRotationContext<'_>,
    stale_ids: &[String],
    state: &mut StagedRotationState,
) -> Result<Vec<(String, Value)>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (stale_set, unique_stale) = validate_stale_stage_ids(staged.expected_ids, stale_ids)?;

    let mut refreshed = fetch_served_descendant_projections(
        ports.storage,
        ports.client,
        &unique_stale,
        ports.held,
    )?;
    let prev_req = |cid: &str| {
        staged
            .expected_ids
            .iter()
            .zip(state.carried_plans.iter())
            .find(|(id, _)| id.as_str() == cid)
            .map(|(_, plan)| &plan.request)
    };
    require_stale_manifest_head_changed(&unique_stale, prev_req, |cid| refreshed.get(cid))?;
    let primary_org_id = &staged.primary_plan.head.organization_id;
    let primary_proj = VerifiedWriterProjection::from_rotation_plan(staged.primary_plan);
    let primary_scope = std::slice::from_ref(&primary_proj);
    let mut unread_signers = Vec::new();
    let mut verified_refreshed: Vec<(String, VerifiedWriterProjection)> =
        Vec::with_capacity(unique_stale.len());
    for cid in &unique_stale {
        let served = refreshed.remove(cid).ok_or_else(|| {
            SyncError::Protocol(format!(
                "missing refreshed writer projection for stale descendant {cid}"
            ))
        })?;
        let _ = hold_to_known_organization(ports.storage, ServedProjectionRef::from_wire(&served))?;
        check_served_descendant_placement(&served, cid, primary_org_id, primary_scope)?;
        match VerifiedWriterProjection::accept(ports.storage, staged.ctx, served) {
            Ok(verified) => verified_refreshed.push((cid.clone(), verified)),
            Err(err) if is_missing_projection_signer(&err) => {
                unread_signers.push(cid.clone());
            }
            Err(err) => return Err(err),
        }
    }
    if !unread_signers.is_empty() {
        return Err(SyncError::SignersUnread(unread_signers));
    }

    let checkpoints = staged.ctx.load_checkpoints(ports.storage)?;
    check_unread_people_of_folders(
        verified_refreshed.iter().map(|(_, verified)| verified),
        &staged.ctx.author.signer_user_id,
        staged.ctx.user_targets,
        &checkpoints,
    )?;
    for (cid, verified) in verified_refreshed {
        let _ = state.served_by_id.insert(cid, verified);
    }

    // Re-sign every stale entry plus every later staged descendant whose path
    // passes through a re-signed ancestor, strictly parent-first.
    let mut speculative_paths: Vec<VerifiedWriterProjection> = vec![primary_proj];
    let mut known_keks = staged.base_known_keks.clone();
    let _ = known_keks.insert(
        staged.primary_plan.container_key_epoch_id.clone(),
        staged.primary_plan.container_kek.clone(),
    );
    let mut resigned_ids = StringSet::new();
    let mut to_upload: Vec<(String, Value)> = Vec::new();

    for (idx, cid) in staged.expected_ids.iter().enumerate() {
        let plan = state.carried_plans.get_mut(idx).ok_or_else(|| {
            SyncError::protocol("carried_plans length diverged from expected_ids")
        })?;
        let cascades = path_container_ids(&plan.writer_projection)
            .iter()
            .any(|ancestor_id| resigned_ids.contains(ancestor_id));
        if stale_set.contains(cid) || cascades {
            let served = state.served_by_id.get(cid).ok_or_else(|| {
                SyncError::Protocol(format!("missing served projection for staged {cid}"))
            })?;
            let rebased = served.place_descendant(cid, primary_org_id, &speculative_paths)?;
            let input =
                staged
                    .ctx
                    .rotation_input(rebased.as_value(), None, &checkpoints, &known_keks);
            let next_plan = build_container_rekey_plan(ports.crypto, ports.rng, &input)?;
            let _ = known_keks.insert(
                next_plan.container_key_epoch_id.clone(),
                next_plan.container_kek.clone(),
            );
            speculative_paths.push(VerifiedWriterProjection::from_rotation_plan(&next_plan));
            to_upload.push((cid.clone(), next_plan.request.clone()));
            *plan = next_plan;
            let _ = resigned_ids.insert(cid.clone());
        } else {
            let _ = known_keks.insert(
                plan.container_key_epoch_id.clone(),
                plan.container_kek.clone(),
            );
            speculative_paths.push(VerifiedWriterProjection::from_rotation_plan(plan));
        }
    }

    Ok(to_upload)
}

fn collect_entries_by_ids(
    expected_ids: &[String],
    carried_plans: &[ContainerRotationPlan],
    subset_ids: &[String],
) -> Result<Vec<(String, Value)>, SyncError> {
    let subset: StringSet = subset_ids.iter().cloned().collect();
    let mut out = Vec::with_capacity(subset.len());
    for (cid, plan) in expected_ids.iter().zip(carried_plans.iter()) {
        if subset.contains(cid) {
            out.push((cid.clone(), plan.request.clone()));
        }
    }
    if out.len() != subset.len() {
        return Err(SyncError::protocol(
            "carried-rekey stage requested missingContainerIds outside expected set",
        ));
    }
    Ok(out)
}

fn build_staged_promote_body(primary_plan: &ContainerRotationPlan, stage_id: &str) -> Value {
    let mut promote_body = primary_plan.request.clone();
    if let Some(obj) = promote_body.as_object_mut() {
        let _ = obj.remove("containerRekeys");
        let _ = obj.insert(
            "carriedRekeyStageId".to_owned(),
            Value::String(stage_id.to_owned()),
        );
    }
    promote_body
}

fn handle_staged_promote_error<H, K>(
    client: &mut SyncHttpClient<'_, H, K>,
    stage_id: &str,
    expected_ids: &[String],
    carried_plans: &[ContainerRotationPlan],
    round: usize,
    err: SyncError,
) -> Result<Vec<String>, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if round < MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS
        && let Some(conflict) = parse_carried_rekey_stage_conflict(&err)?
    {
        match conflict {
            CarriedRekeyStageConflict::Stale {
                stale_container_ids,
            } => return Ok(stale_container_ids),
            CarriedRekeyStageConflict::Incomplete {
                missing_container_ids,
            } => {
                let missing_entries =
                    collect_entries_by_ids(expected_ids, carried_plans, &missing_container_ids)?;
                let status = upload_carried_rekey_stage_chunks(client, stage_id, &missing_entries)?;
                return Ok(status.stale_container_ids);
            }
            CarriedRekeyStageConflict::Expired
            | CarriedRekeyStageConflict::LimitReached
            | CarriedRekeyStageConflict::NotFound
            | CarriedRekeyStageConflict::TargetMismatch => {}
        }
    }
    Err(classify_container_mutation_http_error(err))
}

/// Uploads `state.carried_plans` through a carried-rekey stage in byte- and
/// count-bounded chunks, handles parent-first stale re-signing and missing-chunk
/// recovery, promotes atomically on `staged.endpoint_path`, and abandons the stage on
/// any unrecoverable abort.
pub(crate) fn submit_staged_rotation_carrying_descendants<S, H, K, C, R>(
    ports: &mut CarriedRekeyPorts<'_, '_, S, H, K, C, R>,
    staged: &StagedRotationContext<'_>,
    mut state: StagedRotationState,
) -> Result<SubmittedContainerRotation, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let opened = open_carried_rekey_stage(
        ports.client,
        &staged.primary_plan.head.organization_id,
        CarriedRekeyStageTarget::ContainerRotation {
            target_container_id: &staged.primary_plan.head.container_id,
        },
        staged.expected_ids,
    )
    .map_err(classify_container_mutation_http_error)?;
    let stage_id = opened.stage_id;

    let run = (|| -> Result<SubmittedContainerRotation, SyncError> {
        let mut initial_entries = Vec::with_capacity(state.carried_plans.len());
        for (cid, plan) in staged.expected_ids.iter().zip(state.carried_plans.iter()) {
            initial_entries.push((cid.clone(), plan.request.clone()));
        }
        let initial_status =
            upload_carried_rekey_stage_chunks(ports.client, &stage_id, &initial_entries)?;
        let mut pending_stale = initial_status.stale_container_ids;

        for round in 0..=MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS {
            if !pending_stale.is_empty() {
                if round == MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS {
                    return Err(carried_rekey_stage_stale_error(
                        "carried-rekey stage remained stale after max re-sign rounds",
                        &pending_stale,
                    ));
                }
                let to_upload =
                    resign_stale_staged_descendants(ports, staged, &pending_stale, &mut state)?;
                let status =
                    upload_carried_rekey_stage_chunks(ports.client, &stage_id, &to_upload)?;
                pending_stale = status.stale_container_ids;
                continue;
            }

            let promote_body = build_staged_promote_body(staged.primary_plan, &stage_id);
            match ports.client.post_json_verified(
                ports.storage,
                staged.endpoint_path,
                Some(&promote_body),
                true,
            ) {
                Ok(resp) => {
                    let carried_heads: Vec<ContainerMutationPlanHead> =
                        state.carried_plans.iter().map(|p| p.head.clone()).collect();
                    let ack = parse_and_verify_container_rotation_ack(
                        &staged.primary_plan.head,
                        &carried_heads,
                        ContainerMutationAckWire::from_wire(&resp),
                    )?;
                    return Ok(SubmittedContainerRotation {
                        ack,
                        carried_plans: state.carried_plans,
                    });
                }
                Err(err) => {
                    pending_stale = handle_staged_promote_error(
                        ports.client,
                        &stage_id,
                        staged.expected_ids,
                        &state.carried_plans,
                        round,
                        err,
                    )?;
                }
            }
        }
        Err(carried_rekey_stage_stale_error(
            "carried-rekey stage promotion exhausted retry rounds",
            &pending_stale,
        ))
    })();

    if let Err(ref err) = run
        && !should_skip_stage_abandon(err)
    {
        abandon_carried_rekey_stage_best_effort(ports.client, &stage_id)?;
    }
    run
}
