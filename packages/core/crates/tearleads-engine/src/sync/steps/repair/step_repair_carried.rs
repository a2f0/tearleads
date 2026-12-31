//! Carried descendant rekey planning, ack persistence, and inaccessible-level
//! error classification helpers for [`crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep`].

use std::collections::BTreeMap;
use tearleads_core::canonical::StringSet;

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};

use crate::sync::mutations::ack_persist::persist_acknowledged_container_mutations_atomically;
use crate::sync::mutations::ack_verify::{
    ContainerMutationAckWire, parse_and_verify_container_rotation_ack,
};
use crate::sync::mutations::ancestor_repair::is_rekey_inaccessible_error;
use crate::sync::mutations::carried_rekey_stages::should_stage_carried_rekeys;
use crate::sync::mutations::carried_rekeys::{
    ServedDescendantRekeyInput, VerifiedWriterProjection, check_served_descendant_placement,
    plan_served_descendant_rekeys, validate_descendant_ids,
};
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::mutations::projection_verify::ContainerProjectionWire;
use crate::sync::mutations::wire_types::{
    ContainerMutationAck, ContainerMutationPlanHead, ContainerRotationAck,
    parse_descendant_rekeys_required,
};
use crate::sync::mutations::{ContainerRotationPlan, build_container_rekey_plan};
use crate::sync::proj::projections_citations::MAX_WRITER_PROJECTION_BATCH_ITEMS;
use crate::sync::proj::projections_wire::{
    DecodedContainerProjectionItem, HeldProjectionCitations,
    decode_container_writer_projections_batch,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::runner::executor::container_projection_org_id;
use crate::sync::runner::executor_peer_collect::collect_missing_projection_signer_users;
use crate::sync::runner::executor_principal_signers::collect_projection_group_refs;
use crate::sync::runner::executor_principals::{
    StagedGroupPolicyWarmup, persist_warmed_group_policies,
};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::policy::step_projection_checkpoints::enforce_container_projection_checkpoint;
use crate::sync::steps::policy::step_projection_signers::{
    apply_accepted_trust, retain_staged_for_group_refs,
};
use crate::sync::steps::repair::step_recipient_refresh::{
    DeferredSignerRefreshStep, OutdatedRecipients, RecipientRefreshStep,
};
use crate::sync::steps::repair::step_repair::{
    CarriedReads, RekeyContext, RepairDocumentAncestorsStep, RepairPhase,
};
use crate::sync::steps::repair::step_repair_parse::{
    ContainerProjectionRef, VerifiedContainerProjectionRef,
};
use crate::sync::steps::repair::step_repair_people::NeededBy;
use crate::sync::steps::repair::step_repair_staged::{
    StagedRepairCreate, StagedRepairPhase, build_stage_create_request,
    build_staged_chunks_for_plans, estimated_carried_rekey_steps,
};
use crate::sync::steps::repair::step_repair_targets::{RepairStepError, classify_rekey_error};
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, decode_step_json_response};
use crate::sync::transport::remote_reset::run_sync_savepoint;
use crate::sync::trust::group_owners::check_group_owners;
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::trust::root_founders::{Founders, check_organization};
use crate::sync::trust::served_organization::ServedProjectionRef;
use crate::sync::trust::vouched_users::VouchedUsers;
use crate::sync::{SyncError, validate_path_segment};

pub(in crate::sync) fn plan_carried_rekeys_local<P: StepPorts>(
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
                &ServedDescendantRekeyInput {
                    primary_plan,
                    unique_ids,
                    served_by_id,
                    ctx,
                    base_known_keks: known_keks,
                },
            )
        })
}

pub(in crate::sync) fn commit_rotation_ack<P: StepPorts>(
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
pub(in crate::sync) fn rekey_error(err: SyncError, stale_level_id: &str) -> SyncError {
    if is_rekey_inaccessible_error(&err) {
        SyncError::ContainerKekRepairInaccessible {
            container_id: stale_level_id.to_owned(),
        }
    } else {
        err
    }
}

pub(in crate::sync) fn build_primary_rekey_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    stale_proj: VerifiedContainerProjectionRef<'_>,
) -> Result<(String, ContainerRotationPlan, HttpRequest), SyncError> {
    let stale_org_id = stale_proj.stale_leaf_org_id()?;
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
                    &ctx.rotation_input(stale_proj.as_value(), None, &checkpoints, known_keks),
                )
            })?;
    validate_path_segment(&plan.head.container_id, "containerId")?;
    let endpoint = format!("/containers/{}/rekey", plan.head.container_id);
    let req =
        deps.env
            .build_json_request(HttpMethod::Post, &endpoint, Some(&plan.request), true)?;
    Ok((endpoint, plan, req))
}

pub(in crate::sync) fn build_descendant_batch_request<P: StepPorts>(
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
pub(in crate::sync) fn decode_descendant_batch_page(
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
pub(in crate::sync) fn collect_carried_signer_reads<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    organization_id: &str,
    served_by_id: &BTreeMap<String, Value>,
) -> Result<CarriedReads, SyncError> {
    let checkpoints = RecipientCheckpoints::load(deps.storage)?;
    let mut signers = Vec::new();
    let mut outdated = OutdatedRecipients::default();
    let mut referenced_groups = Vec::new();
    for projection in served_by_id.values() {
        let served = crate::sync::ServedProjectionRef::from_wire(projection);
        let org = container_projection_org_id(served).or(Some(organization_id));
        signers.extend(collect_missing_projection_signer_users(
            served,
            &deps.exec.signers_for_org(org),
        ));
        outdated.add_groups(
            ContainerProjectionRef::from_wire(projection),
            deps.exec,
            &checkpoints,
        );
        collect_projection_group_refs(served, &mut referenced_groups);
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
pub(in crate::sync) fn people_of_descendants<P: StepPorts>(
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
    let above = [VerifiedWriterProjection::from_rotation_plan(primary_plan)];
    let founders = Founders::known_to(deps.exec.author(), false);
    let base_signers = deps.exec.signers_for_org(Some(organization_id));
    let signers = held.signers_for_org(Some(organization_id), &base_signers);
    let mut merged_groups = deps.exec.group_policies().clone();
    merged_groups.extend(staged.policies.clone());
    let (stored_policy, stored) = run_sync_savepoint(deps.storage, "accept_signed", |tx| {
        let mut signatures = Vec::new();
        for (id, served) in served_by_id {
            check_served_descendant_placement(served, id, organization_id, &above)?;
            let sigs = Signatures::of_container(
                ContainerProjectionWire::from_wire(served),
                &signers,
                &merged_groups,
            )?;
            let served_ref = ServedProjectionRef::from_wire(served);
            check_group_owners(tx, &staged, served_ref)?;
            check_organization(tx, &founders, served_ref)?;
            enforce_container_projection_checkpoint(tx, served_ref, Some(&sigs), true, now_iso)?;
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
        people.add_people(
            ContainerProjectionRef::from_wire(projection),
            deps.exec,
            &checkpoints,
        );
    }
    Ok(people)
}

impl RepairDocumentAncestorsStep {
    pub(super) fn finish_rekey_ack<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: RekeyContext,
        carried_plans: &[ContainerRotationPlan],
        ack: &crate::sync::mutations::ContainerRotationAck,
    ) -> Result<(), RepairStepError> {
        commit_rotation_ack(deps, &ctx.primary_plan, carried_plans, ack)?;
        self.record_repaired_ack(ack);
        self.phase = RepairPhase::RefreshTarget {
            sub: Box::new(FetchVerifiedProjectionStep::container(
                ctx.target.container_id.clone(),
            )),
            target: ctx.target,
        };
        Ok(())
    }

    pub(in crate::sync) fn handle_rekey_post<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        match decode_step_json_response(raw) {
            Ok(resp) => {
                let ack = parse_and_verify_container_rotation_ack(
                    &ctx.primary_plan.head,
                    &[],
                    ContainerMutationAckWire::from_wire(&resp),
                )?;
                self.finish_rekey_ack(deps, *ctx, &[], &ack)?;
                Ok(None)
            }
            Err(err) => {
                if let Some(required_ids) = parse_descendant_rekeys_required(&err)?
                    && !required_ids.is_empty()
                {
                    let unique_ids = validate_descendant_ids(&required_ids)?;
                    if self.keys_can_wait
                        && matches!(ctx.level.needed_by, NeededBy::People(_))
                        && estimated_carried_rekey_steps(unique_ids.len())
                            > self.spent.left_for_recites()
                    {
                        return Err(SyncError::ContainerKekRepairRequired {
                            container_id: ctx.level.id.clone(),
                        }
                        .into());
                    }
                    return Ok(Some(self.query_descendants(deps, ctx, unique_ids)?));
                }
                self.handle_rekey_refusal(deps, ctx, err)?;
                Ok(None)
            }
        }
    }

    pub(in crate::sync) fn query_descendants<P: StepPorts>(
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

    pub(in crate::sync) fn submit_carried_rekey<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
        served_by_id: &BTreeMap<String, Value>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        // The server was asked for the folders below since the rekey was planned.
        let stale_ref = VerifiedContainerProjectionRef::from_verified(&ctx.stale_proj);
        if Self::is_overtaken(deps, &ctx.target, &ctx.level, stale_ref)?
            || !OutdatedRecipients::of_folder(deps, stale_ref)?.is_empty()
        {
            self.read_target_again(ctx.target, &ctx.level);
            return Ok(None);
        }
        if let Some(stale_err) = ctx
            .level
            .stage_retry
            .take_unchanged_stale_error(served_by_id)
        {
            let cited = OutdatedRecipients::named_by(
                deps.storage,
                Some(&ctx.primary_plan.head.organization_id),
                &stale_err,
                deps.exec,
                &mut self.policy_reads,
            )?;
            if !cited.is_empty() {
                self.rollback.query_sent();
                self.phase = RepairPhase::RefreshCitedPolicies {
                    ctx,
                    refresh: RecipientRefreshStep::new(cited),
                };
                return Ok(None);
            }
        }
        let target_ref = VerifiedContainerProjectionRef::from_verified(&ctx.target.projection);
        let (_, plan, _) = build_primary_rekey_request(deps, stale_ref)
            .map_err(|err| classify_rekey_error(deps.exec, target_ref, &ctx.level.id, err))?;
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
                    // Re-check optional budget with actual chunk count for byte-threshold stages.
                    if self.keys_can_wait
                        && matches!(ctx.level.needed_by, NeededBy::People(_))
                        && chunks.len().saturating_add(2) > self.spent.left_for_recites()
                    {
                        return Err(SyncError::ContainerKekRepairRequired {
                            container_id: ctx.level.id.clone(),
                        }
                        .into());
                    }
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
                    stage: None,
                };
                Ok(Some(req))
            }
            Err(err) if self.rollback.excuses(&err) => {
                Ok(Some(self.query_descendants(deps, ctx, unique_ids)?))
            }
            Err(err) => Err(classify_rekey_error(
                deps.exec,
                target_ref,
                &ctx.level.id,
                err,
            )),
        }
    }
}

#[cfg(test)]
#[path = "step_repair_carried_founder_tests.rs"]
pub(in crate::sync) mod step_repair_carried_founder_tests;
