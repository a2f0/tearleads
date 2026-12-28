//! Carried descendant rekey planning, ack persistence, and inaccessible-level
//! error classification helpers for [`super::step_repair::RepairDocumentAncestorsStep`].

use std::collections::BTreeMap;
use tearleads_core::canonical::StringSet;

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};

use super::document_stale_heal_support::req_field;
use super::executor::container_projection_org_id;
use super::executor_peer_collect::collect_missing_projection_signer_users;
use super::executor_principal_signers::collect_projection_group_refs;
use super::executor_principals::{StagedGroupPolicyWarmup, persist_warmed_group_policies};
use super::group_owners::check_group_owners;
use super::held_people::HeldPeople;
use super::mutations::ack_persist::persist_acknowledged_container_mutations_atomically;
use super::mutations::ack_verify::parse_and_verify_container_rotation_ack;
use super::mutations::ancestor_repair::is_rekey_inaccessible_error;
use super::mutations::carried_rekey_stages::should_stage_carried_rekeys;
use super::mutations::carried_rekeys::{
    place_served_descendant, plan_served_descendant_rekeys, validate_descendant_ids,
};
use super::mutations::projection_signers::Signatures;
use super::mutations::wire_types::{
    ContainerMutationAck, ContainerMutationPlanHead, ContainerRotationAck,
    parse_descendant_rekeys_required,
};
use super::mutations::{ContainerRotationPlan, build_container_rekey_plan};
use super::projections_citations::MAX_WRITER_PROJECTION_BATCH_ITEMS;
use super::projections_wire::{
    DecodedContainerProjectionItem, HeldProjectionCitations,
    decode_container_writer_projections_batch,
};
use super::remote_reset::run_sync_savepoint;
use super::root_founders::{Founders, check_organization};
use super::step_http::{StepPorts, StepRuntimeDeps, decode_step_json_response};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_projection_checkpoints::enforce_container_projection_checkpoint;
use super::step_projection_signers::{apply_accepted_trust, retain_staged_for_group_refs};
use super::step_recipient_refresh::{DeferredSignerRefreshStep, OutdatedRecipients};
use super::step_repair::{CarriedReads, RekeyContext, RepairDocumentAncestorsStep, RepairPhase};
use super::step_repair_people::OnFailure;
use super::step_repair_staged::{
    AfterStageAbandon, StagedRepairCreate, StagedRepairPhase, build_stage_create_request,
    build_staged_chunks_for_plans,
};
use super::step_repair_targets::{RepairStepError, classify_rekey_error};
use super::vouched_users::VouchedUsers;
use super::{SyncError, validate_path_segment};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;

pub(super) fn plan_carried_rekeys_local<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    primary_plan: &ContainerRotationPlan,
    unique_ids: &[String],
    served_by_id: &BTreeMap<String, Value>,
) -> Result<Vec<ContainerRotationPlan>, SyncError> {
    let author = deps
        .exec
        .author_for_organization(&primary_plan.head.organization_id);
    deps.exec
        .with_org_mutation_context(&author, deps.env.now_iso, |ctx, known_keks| {
            plan_served_descendant_rekeys(
                deps.storage,
                deps.crypto,
                deps.rng,
                primary_plan,
                unique_ids,
                served_by_id,
                ctx,
                known_keks,
            )
        })
}

pub(super) fn commit_rotation_ack<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    primary_plan: &ContainerRotationPlan,
    carried_plans: &[ContainerRotationPlan],
    ack: &ContainerRotationAck,
) -> Result<(), SyncError> {
    let entries: Vec<(&ContainerMutationPlanHead, &ContainerMutationAck)> =
        std::iter::once((&primary_plan.head, &ack.primary))
            .chain(
                carried_plans
                    .iter()
                    .map(|p| &p.head)
                    .zip(ack.carried_rekeys.iter()),
            )
            .collect();
    persist_acknowledged_container_mutations_atomically(deps.storage, &entries, deps.env.now_iso)?;
    deps.exec.note_trust_commit();
    for (ep_id, kek) in std::iter::once((
        &primary_plan.container_key_epoch_id,
        &primary_plan.container_kek,
    ))
    .chain(
        carried_plans
            .iter()
            .map(|c| (&c.container_key_epoch_id, &c.container_kek)),
    ) {
        let _ = deps
            .exec
            .known_container_keks_mut()
            .insert(ep_id.clone(), kek.clone());
    }
    Ok(())
}

/// What the failed rekey of `stale_level_id` means for the document below it.
pub(super) fn rekey_error(err: SyncError, stale_level_id: &str) -> SyncError {
    if is_rekey_inaccessible_error(&err) {
        SyncError::ContainerKekRepairInaccessible {
            container_id: stale_level_id.to_owned(),
        }
    } else {
        err
    }
}

pub(super) fn build_primary_rekey_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    stale_proj: &Value,
) -> Result<(String, ContainerRotationPlan, HttpRequest), SyncError> {
    let stale_leaf = stale_proj
        .get("path")
        .and_then(Value::as_array)
        .and_then(|path| path.last()?.get("state"))
        .ok_or_else(|| SyncError::protocol("stale container projection missing signed state"))?;
    let stale_org_id = req_field(stale_leaf, "organizationId", "stale container state")?;
    let histories = deps.exec.chain_histories_for_org(Some(stale_org_id));
    let checkpoints = RecipientCheckpoints::load(deps.storage)?.with_user_histories(&histories);
    drop(histories);
    let author = deps.exec.author_for_organization(stale_org_id);
    let plan =
        deps.exec
            .with_org_mutation_context(&author, deps.env.now_iso, |ctx, known_keks| {
                build_container_rekey_plan(
                    deps.crypto,
                    deps.rng,
                    &ctx.rotation_input(stale_proj, None, &checkpoints, known_keks),
                )
            })?;
    validate_path_segment(&plan.head.container_id, "containerId")?;
    let endpoint = format!("/containers/{}/rekey", plan.head.container_id);
    let req =
        deps.env
            .build_json_request(HttpMethod::Post, &endpoint, Some(&plan.request), true)?;
    Ok((endpoint, plan, req))
}

pub(super) fn build_descendant_batch_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    unique_ids: &[String],
) -> Result<HttpRequest, SyncError> {
    let mut body = Map::new();
    body.insert(
        "containerIds".to_owned(),
        Value::Array(unique_ids.iter().cloned().map(Value::String).collect()),
    );
    let body_val = Value::Object(body);
    deps.env.build_json_request(
        HttpMethod::Post,
        "/containers/writer-projections/query",
        Some(&body_val),
        true,
    )
}

/// Decodes one page of served descendant writer projections (`<= 32` items)
/// and inserts them into `served_by_id`.
pub(super) fn decode_descendant_batch_page(
    page_ids: &[String],
    raw: Result<HttpResponse, PortError>,
    served_by_id: &mut BTreeMap<String, Value>,
) -> Result<(), SyncError> {
    let resp = decode_step_json_response(raw)?;
    let empty_held = HeldProjectionCitations::default();
    let batch = decode_container_writer_projections_batch(&resp, page_ids, &empty_held)?;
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
    Ok(())
}

/// Collects missing signers and outdated group policies across all fetched
/// descendant projections once every page has been decoded.
pub(super) fn collect_carried_signer_reads<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    organization_id: &str,
    served_by_id: &BTreeMap<String, Value>,
) -> Result<CarriedReads, SyncError> {
    let checkpoints = RecipientCheckpoints::load(deps.storage)?;
    let mut signers = Vec::new();
    let mut outdated = OutdatedRecipients::default();
    let mut referenced_groups = Vec::new();
    for projection in served_by_id.values() {
        let org = container_projection_org_id(projection).or(Some(organization_id));
        signers.extend(collect_missing_projection_signer_users(
            projection,
            &deps.exec.signers_for_org(org),
        ));
        outdated.add_groups(projection, deps.exec, &checkpoints);
        collect_projection_group_refs(projection, &mut referenced_groups);
    }
    let reads = DeferredSignerRefreshStep::of_signers(
        Some(organization_id),
        signers,
        outdated.groups,
        referenced_groups,
    );
    Ok(CarriedReads::Signers(reads))
}

/// Whom else to read before the served folders get a new key with `primary_plan`. `held` are
/// the signers whom this device did not know. They and `staged` group policies are stored
/// atomically if these are folders below that one, and this device has not verified other
/// states of them.
pub(super) fn people_of_descendants<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    primary_plan: &ContainerRotationPlan,
    served_by_id: &BTreeMap<String, Value>,
    held: HeldPeople,
    mut staged: StagedGroupPolicyWarmup,
) -> Result<OutdatedRecipients, SyncError> {
    let people = named_people(deps, served_by_id)?;
    let has_staged = !staged.is_empty();
    if held.is_empty() && people.is_empty() && !has_staged {
        return Ok(people);
    }
    let now_iso = deps.env.now_iso;
    let organization_id = &primary_plan.head.organization_id;
    let above = std::slice::from_ref(&primary_plan.writer_projection);
    let founders = Founders::known_to(deps.exec.author(), false);
    let base_signers = deps.exec.signers_for_org(Some(organization_id));
    let signers = held.signers_for_org(Some(organization_id), &base_signers);
    let mut merged_groups = deps.exec.group_policies().clone();
    merged_groups.extend(staged.policies.clone());
    let (stored_policy, stored) = run_sync_savepoint(deps.storage, "accept_signed", |tx| {
        let mut signatures = Vec::new();
        for (id, served) in served_by_id {
            let _ = place_served_descendant(served, id, organization_id, above)?;
            let sigs = Signatures::of_container(served, &signers, &merged_groups)?;
            check_group_owners(tx, &staged, served)?;
            check_organization(tx, &founders, served)?;
            enforce_container_projection_checkpoint(tx, served, true, now_iso)?;
            signatures.push(sigs);
        }
        let mut vouched =
            VouchedUsers::compared(Some(organization_id), &signatures, &held, &merged_groups)?;
        if has_staged {
            let group_refs: Vec<(String, String)> = signatures
                .iter()
                .flat_map(Signatures::group_refs)
                .map(|(org, pid)| (org.to_owned(), pid.to_owned()))
                .collect();
            retain_staged_for_group_refs(&group_refs, &[], &mut staged);
        }
        let policy_vouched =
            VouchedUsers::signers_of_retained_policies(&staged, &StringSet::new())?;
        vouched.extend(&policy_vouched);
        let stored_policy =
            persist_warmed_group_policies(tx, &mut staged, &policy_vouched, now_iso)?;
        Ok((stored_policy, held.store_in(tx, &vouched)?))
    })?;
    apply_accepted_trust(deps.exec, staged, &stored_policy, &stored)?;
    named_people(deps, served_by_id)
}

fn named_people<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    served_by_id: &BTreeMap<String, Value>,
) -> Result<OutdatedRecipients, SyncError> {
    let checkpoints = RecipientCheckpoints::load(deps.storage)?;
    let mut people = OutdatedRecipients::default();
    for projection in served_by_id.values() {
        people.add_people(projection, deps.exec, &checkpoints);
    }
    Ok(people)
}

impl RepairDocumentAncestorsStep {
    pub(super) fn handle_rekey_post<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        match decode_step_json_response(raw) {
            Ok(resp) => {
                let ack =
                    parse_and_verify_container_rotation_ack(&ctx.primary_plan.head, &[], &resp)?;
                commit_rotation_ack(deps, &ctx.primary_plan, &[], &ack)?;
                self.record_repaired_ack(&ack);
                self.phase = RepairPhase::RefreshTarget {
                    sub: Box::new(FetchVerifiedProjectionStep::container(
                        ctx.target.container_id.clone(),
                    )),
                    target: ctx.target,
                };
                Ok(None)
            }
            Err(err) => {
                if let Some(required_ids) = parse_descendant_rekeys_required(&err)?
                    && !required_ids.is_empty()
                {
                    let unique_ids = validate_descendant_ids(&required_ids)?;
                    return Ok(Some(self.query_descendants(deps, ctx, unique_ids)?));
                }
                self.handle_rekey_refusal(deps, ctx, err)?;
                Ok(None)
            }
        }
    }

    pub(super) fn query_descendants<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
    ) -> Result<HttpRequest, SyncError> {
        let end = unique_ids.len().min(MAX_WRITER_PROJECTION_BATCH_ITEMS);
        let first_page = unique_ids.get(..end).unwrap_or_default();
        let req = build_descendant_batch_request(deps, first_page)?;
        self.rollback.query_sent();
        self.phase = RepairPhase::AwaitCarriedDescendantProjections {
            ctx,
            unique_ids,
            fetched_count: 0,
            served_by_id: BTreeMap::new(),
        };
        Ok(req)
    }

    pub(super) fn submit_carried_rekey<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
        served_by_id: &BTreeMap<String, Value>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        // The server was asked for the folders below since the rekey was planned.
        if Self::is_overtaken(deps, &ctx.target, &ctx.level, &ctx.stale_proj)?
            || !OutdatedRecipients::of_folder(deps, &ctx.stale_proj)?.is_empty()
        {
            self.read_target_again(ctx.target, &ctx.level);
            return Ok(None);
        }
        let (_, plan, _) = build_primary_rekey_request(deps, &ctx.stale_proj).map_err(|err| {
            classify_rekey_error(deps.exec, &ctx.target.projection, &ctx.level.id, err)
        })?;
        *ctx.primary_plan = plan;
        let planned = plan_carried_rekeys_local(deps, &ctx.primary_plan, &unique_ids, served_by_id);
        // Planning moved the checkpoints of the folders it accepted.
        deps.exec.note_trust_commit();
        match planned {
            Ok(carried_plans) => {
                let carried_reqs: Vec<Value> =
                    carried_plans.iter().map(|p| p.request.clone()).collect();
                if should_stage_carried_rekeys(&carried_reqs) {
                    let chunks = build_staged_chunks_for_plans(&unique_ids, &carried_plans)?;
                    let create_req =
                        build_stage_create_request(deps, &ctx.primary_plan, &unique_ids)?;
                    self.phase = RepairPhase::CarriedStage(StagedRepairPhase::Create(Box::new(
                        StagedRepairCreate {
                            ctx,
                            carried_plans,
                            chunks,
                        },
                    )));
                    return Ok(Some(create_req));
                }
                let mut body = ctx.primary_plan.request.clone();
                if let Some(obj) = body.as_object_mut() {
                    let _ = obj.insert("containerRekeys".to_owned(), Value::Array(carried_reqs));
                }
                let req = deps.env.build_json_request(
                    HttpMethod::Post,
                    &ctx.endpoint,
                    Some(&body),
                    true,
                )?;
                self.phase = RepairPhase::AwaitCarriedRekeyPost {
                    ctx,
                    carried_plans,
                    stage_id: None,
                };
                Ok(Some(req))
            }
            Err(err) if self.rollback.excuses(&err) => {
                Ok(Some(self.query_descendants(deps, ctx, unique_ids)?))
            }
            Err(err) => Err(classify_rekey_error(
                deps.exec,
                &ctx.target.projection,
                &ctx.level.id,
                err,
            )),
        }
    }

    pub(super) fn handle_carried_rekey_post<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        carried_plans: &[ContainerRotationPlan],
        stage_id: Option<String>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        match decode_step_json_response(raw) {
            Ok(resp) => {
                let carried_heads: Vec<ContainerMutationPlanHead> =
                    carried_plans.iter().map(|p| p.head.clone()).collect();
                let ack = parse_and_verify_container_rotation_ack(
                    &ctx.primary_plan.head,
                    &carried_heads,
                    &resp,
                )?;
                commit_rotation_ack(deps, &ctx.primary_plan, carried_plans, &ack)?;
                self.record_repaired_ack(&ack);
                self.phase = RepairPhase::RefreshTarget {
                    sub: Box::new(FetchVerifiedProjectionStep::container(
                        ctx.target.container_id.clone(),
                    )),
                    target: ctx.target,
                };
                Ok(None)
            }
            Err(err) => {
                let on_failure = ctx.level.needed_by.on_failure(OnFailure::ReadAgain);
                match self.handle_rekey_refusal(deps, ctx, err) {
                    Ok(()) => {
                        if let Some(stage_id) = stage_id {
                            let next = std::mem::replace(&mut self.phase, RepairPhase::NextTarget);
                            let next_on_failure = next.on_failure();
                            self.abandon_stage_then(
                                deps,
                                &stage_id,
                                next_on_failure,
                                AfterStageAbandon::Resume(Box::new(next)),
                            )
                        } else {
                            Ok(None)
                        }
                    }
                    Err(repair_err) => {
                        if let Some(stage_id) = stage_id {
                            self.abandon_stage_then(
                                deps,
                                &stage_id,
                                on_failure,
                                AfterStageAbandon::Fail(Box::new(repair_err)),
                            )
                        } else {
                            Err(repair_err)
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
#[path = "step_repair_carried_founder_tests.rs"]
pub(super) mod step_repair_carried_founder_tests;
