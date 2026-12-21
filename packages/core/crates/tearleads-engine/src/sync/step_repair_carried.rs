//! Carried descendant rekey planning, ack persistence, and inaccessible-level
//! error classification helpers for [`super::step_repair::RepairDocumentAncestorsStep`].

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};

use super::document_stale_heal_support::req_field;
use super::executor_peer_collect::collect_missing_projection_signer_users;
use super::executor_principal_signers::collect_projection_group_refs;
use super::executor_principals::{StagedGroupPolicyWarmup, persist_warmed_group_policies};
use super::group_owners::check_group_owners;
use super::held_people::HeldPeople;
use super::mutations::ack_persist::persist_acknowledged_container_mutations_atomically;
use super::mutations::ack_verify::parse_and_verify_container_rotation_ack;
use super::mutations::ancestor_repair::is_rekey_inaccessible_error;
use super::mutations::carried_rekeys::{
    place_served_descendant, plan_served_descendant_rekeys, validate_descendant_ids,
};
use super::mutations::projection_signers::Signatures;
use super::mutations::wire_types::{
    ContainerMutationAck, ContainerMutationPlanHead, ContainerRotationAck, is_forbidden_error,
    parse_descendant_rekeys_required,
};
use super::mutations::{ContainerRotationPlan, build_container_rekey_plan};
use super::projections_wire::{
    DecodedContainerProjectionItem, HeldProjectionCitations,
    decode_container_writer_projections_batch,
};
use super::remote_reset::run_sync_savepoint;
use super::root_founders::{Founders, check_organization};
use super::step_http::{StepPorts, StepRuntimeDeps, decode_step_json_response};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_projection_checkpoints::{
    container_projection_is_current, enforce_container_projection_checkpoint,
};
use super::step_projection_signers::{apply_accepted_trust, retain_staged_for_group_refs};
use super::step_recipient_refresh::{DeferredSignerRefreshStep, OutdatedRecipients};
use super::step_repair::{CarriedReads, RekeyContext, RepairDocumentAncestorsStep, RepairPhase};
use super::vouched_users::VouchedUsers;
use super::{SyncError, validate_path_segment};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;

pub(super) fn plan_carried_rekeys_local<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    primary_plan: &ContainerRotationPlan,
    unique_ids: &[String],
    served_by_id: &BTreeMap<String, Value>,
) -> Result<Vec<ContainerRotationPlan>, SyncError> {
    let ctx = deps.exec.mutation_context(deps.env.now_iso);
    plan_served_descendant_rekeys(
        deps.storage,
        deps.crypto,
        deps.rng,
        primary_plan,
        unique_ids,
        served_by_id,
        &ctx,
        deps.exec.known_container_keks(),
    )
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

/// Whether the author holds a direct write/admin grant on `target_proj`
/// strictly below `stale_level_id`. When true, an access refusal on `stale_level_id`
/// cannot mean the author lost write access to the document's own folder.
///
/// Group grants are intentionally excluded because group removal does not change
/// the folder manifest, so cached group policies may be stale.
pub(super) fn has_write_grant_below(
    exec: &super::executor::DefaultSyncLaneExecutor,
    target_proj: &Value,
    stale_level_id: &str,
) -> bool {
    let Some(path) = target_proj.get("path").and_then(Value::as_array) else {
        return false;
    };
    let Some(pos) = path.iter().position(|bundle| {
        bundle.pointer("/state/containerId").and_then(Value::as_str) == Some(stale_level_id)
    }) else {
        return false;
    };
    let author = exec.author().signer_user_id.as_str();
    let Some(below) = path.get(pos + 1..) else {
        return false;
    };
    below.iter().any(|bundle| {
        bundle
            .pointer("/state/directGrants")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .any(|grant| {
                let field = |name| grant.get(name).and_then(Value::as_str);
                matches!(field("accessLevel"), Some("write" | "admin"))
                    && field("subjectType") == Some("user")
                    && field("subjectId") == Some(author)
            })
    })
}

/// Whether `err` is an access refusal on `stale_level_id` that could mean the
/// author lost write access to the document itself.
pub(super) fn is_possible_write_refusal(
    exec: &super::executor::DefaultSyncLaneExecutor,
    target_proj: &Value,
    stale_level_id: &str,
    err: &SyncError,
) -> bool {
    (is_forbidden_error(err) || matches!(err, SyncError::ContainerAuthorAccess(_)))
        && !has_write_grant_below(exec, target_proj, stale_level_id)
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
    stale_level_id: &str,
) -> Result<(String, ContainerRotationPlan, HttpRequest), SyncError> {
    let stale_leaf = stale_proj
        .get("path")
        .and_then(Value::as_array)
        .and_then(|path| path.last()?.get("state"))
        .ok_or_else(|| SyncError::protocol("stale container projection missing signed state"))?;
    let stale_org_id = req_field(stale_leaf, "organizationId", "stale container state")?;
    let checkpoints = RecipientCheckpoints::load(deps.storage)?
        .with_user_histories(deps.exec.trusted_chain_histories());
    let plan = {
        let author = deps.exec.author_for_organization(stale_org_id);
        let (ctx, known_keks) = deps
            .exec
            .split_mutation_context_with_author_mut(&author, deps.env.now_iso);
        build_container_rekey_plan(
            deps.crypto,
            deps.rng,
            &ctx.rotation_input(stale_proj, None, &checkpoints, known_keks),
        )
    }
    .map_err(|err| rekey_error(err, stale_level_id))?;
    validate_path_segment(&plan.head.container_id, "containerId")?;
    let endpoint = format!("/containers/{}/rekey", plan.head.container_id);
    let req =
        deps.env
            .build_json_request(HttpMethod::Post, &endpoint, Some(&plan.request), true)?;
    Ok((endpoint, plan, req))
}

pub(super) fn build_carried_rekey_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    endpoint: &str,
    primary_plan: &ContainerRotationPlan,
    unique_ids: &[String],
    served_by_id: &BTreeMap<String, Value>,
    stale_level_id: &str,
) -> Result<(Vec<ContainerRotationPlan>, HttpRequest), SyncError> {
    let carried_plans = plan_carried_rekeys_local(deps, primary_plan, unique_ids, served_by_id)
        .map_err(|err| rekey_error(err, stale_level_id))?;
    let mut body = primary_plan.request.clone();
    let carried_reqs: Vec<Value> = carried_plans.iter().map(|p| p.request.clone()).collect();
    if let Some(obj) = body.as_object_mut() {
        obj.insert("containerRekeys".to_owned(), Value::Array(carried_reqs));
    }
    let req = deps
        .env
        .build_json_request(HttpMethod::Post, endpoint, Some(&body), true)?;
    Ok((carried_plans, req))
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

/// The folders the server sent, and the read of whoever it takes to verify them.
pub(super) fn decode_descendant_batch_response<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    unique_ids: &[String],
    raw: Result<HttpResponse, PortError>,
) -> Result<(BTreeMap<String, Value>, CarriedReads), SyncError> {
    let resp = decode_step_json_response(raw)?;
    let empty_held = HeldProjectionCitations::default();
    let batch = decode_container_writer_projections_batch(&resp, unique_ids, &empty_held)?;
    let mut served_by_id = BTreeMap::new();
    let checkpoints = RecipientCheckpoints::load(deps.storage)?;
    let mut signers = Vec::new();
    let mut outdated = OutdatedRecipients::default();
    let mut referenced_groups = Vec::new();
    for item in batch.results {
        match item {
            DecodedContainerProjectionItem::Projection {
                container_id,
                projection,
                ..
            } => {
                signers.extend(collect_missing_projection_signer_users(
                    &projection,
                    deps.exec.signer_public_keys(),
                ));
                outdated.add_groups(&projection, deps.exec, &checkpoints);
                collect_projection_group_refs(&projection, &mut referenced_groups);
                let _ = served_by_id.insert(container_id, projection);
            }
            DecodedContainerProjectionItem::Failure { failure, .. } => {
                return Err(SyncError::HttpStatus {
                    status: failure.status,
                    code: failure.code,
                    message: failure.error,
                    retry_after_ms: None,
                    body: None,
                });
            }
        }
    }
    let reads = DeferredSignerRefreshStep::of_signers(signers, outdated.groups, referenced_groups);
    Ok((served_by_id, CarriedReads::Signers(reads)))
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
    let signers = held.signers(deps.exec.signer_public_keys());
    let mut merged_groups = deps.exec.group_policies().clone();
    merged_groups.extend(staged.policies.clone());
    let (stored_policy, stored) = run_sync_savepoint(deps.storage, "accept_signed", |tx| {
        let mut signatures = Vec::new();
        for (id, served) in served_by_id {
            let _ = place_served_descendant(served, id, organization_id, above)?;
            let sigs = Signatures::of_container(served, &signers, &merged_groups)?;
            check_group_owners(tx, &staged, served)?;
            check_organization(tx, &founders, served)?;
            enforce_container_projection_checkpoint(tx, served, now_iso)?;
            signatures.push(sigs);
        }
        let mut vouched = VouchedUsers::compared(&signatures, &held, &merged_groups)?;
        if has_staged {
            let group_refs: BTreeSet<(String, String)> = signatures
                .iter()
                .flat_map(Signatures::group_refs)
                .map(|(org, pid)| (org.to_owned(), pid.to_owned()))
                .collect();
            retain_staged_for_group_refs(&group_refs, &[], &mut staged);
        }
        let policy_vouched = VouchedUsers::signers_of_retained_policies(&staged, &BTreeSet::new())?;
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
    pub(super) fn note_inaccessible_rekey_error(
        &mut self,
        exec: &super::executor::DefaultSyncLaneExecutor,
        target_proj: &Value,
        stale_level_id: &str,
        err: &SyncError,
    ) {
        if matches!(err, SyncError::ContainerKekRepairInaccessible { .. })
            && !has_write_grant_below(exec, target_proj, stale_level_id)
        {
            self.may_be_write_refusal = true;
        }
    }

    pub(super) fn handle_rekey_post<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match decode_step_json_response(raw) {
            Ok(resp) => {
                let ack =
                    parse_and_verify_container_rotation_ack(&ctx.primary_plan.head, &[], &resp)?;
                commit_rotation_ack(deps, &ctx.primary_plan, &[], &ack)?;
                self.record_repaired(&ctx.stale_level_id);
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
                    return self.query_descendants(deps, ctx, unique_ids).map(Some);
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
        let req = build_descendant_batch_request(deps, &unique_ids)?;
        self.rollback.query_sent();
        self.phase = RepairPhase::AwaitCarriedDescendantProjections { ctx, unique_ids };
        Ok(req)
    }

    pub(super) fn submit_carried_rekey<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
        served_by_id: &BTreeMap<String, Value>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        // The server was asked for the folders below since the rekey was planned.
        if !container_projection_is_current(deps.storage, &ctx.stale_proj)?
            || !OutdatedRecipients::of_folder(deps, &ctx.stale_proj)?.is_empty()
        {
            self.read_target_again(ctx.target, &ctx.stale_level_id);
            return Ok(None);
        }
        let (_, plan, _) =
            match build_primary_rekey_request(deps, &ctx.stale_proj, &ctx.stale_level_id) {
                Ok(built) => built,
                Err(err) => {
                    self.note_inaccessible_rekey_error(
                        deps.exec,
                        &ctx.target.projection,
                        &ctx.stale_level_id,
                        &err,
                    );
                    return Err(err);
                }
            };
        *ctx.primary_plan = plan;
        let planned = build_carried_rekey_request(
            deps,
            &ctx.endpoint,
            &ctx.primary_plan,
            &unique_ids,
            served_by_id,
            &ctx.stale_level_id,
        );
        // Planning moved the checkpoints of the folders it accepted.
        deps.exec.note_trust_commit();
        match planned {
            Ok((carried_plans, req)) => {
                self.phase = RepairPhase::AwaitCarriedRekeyPost { ctx, carried_plans };
                Ok(Some(req))
            }
            Err(err) if self.rollback.excuses(&err) => {
                self.query_descendants(deps, ctx, unique_ids).map(Some)
            }
            Err(err) => {
                self.note_inaccessible_rekey_error(
                    deps.exec,
                    &ctx.target.projection,
                    &ctx.stale_level_id,
                    &err,
                );
                Err(err)
            }
        }
    }

    pub(super) fn handle_carried_rekey_post<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        carried_plans: &[ContainerRotationPlan],
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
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
                self.record_repaired(&ctx.stale_level_id);
                self.phase = RepairPhase::RefreshTarget {
                    sub: Box::new(FetchVerifiedProjectionStep::container(
                        ctx.target.container_id.clone(),
                    )),
                    target: ctx.target,
                };
                Ok(())
            }
            Err(err) => self.handle_rekey_refusal(deps, ctx, err),
        }
    }
}

#[cfg(test)]
#[path = "step_repair_carried_founder_tests.rs"]
mod step_repair_carried_founder_tests;
