//! Carried descendant rekey planning, ack persistence, and inaccessible-level
//! error classification helpers for [`super::step_repair::RepairDocumentAncestorsStep`].

use std::collections::BTreeMap;

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};

use super::executor_peer_collect::collect_missing_projection_signer_users;
use super::executor_peer_warmup::PeerChainWarmupStep;
use super::mutations::UserEncryptionTarget;
use super::mutations::ack_persist::persist_acknowledged_container_mutations_atomically;
use super::mutations::ack_verify::parse_and_verify_container_rotation_ack;
use super::mutations::ancestor_repair::is_rekey_inaccessible_error;
use super::mutations::carried_rekeys::{plan_served_descendant_rekeys, validate_descendant_ids};
use super::mutations::wire_types::{
    ContainerMutationAck, ContainerMutationPlanHead, ContainerRotationAck,
    classify_container_mutation_http_error, parse_descendant_rekeys_required,
};
use super::mutations::{
    ContainerRotationPlan, ContainerRotationPlanInput, build_container_rekey_plan,
};
use super::projections_wire::{
    DecodedContainerProjectionItem, HeldProjectionCitations,
    decode_container_writer_projections_batch,
};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_repair::{
    RekeyContext, RepairDocumentAncestorsStep, RepairPhase, TargetRepairState,
};
use super::{SyncError, validate_path_segment};

#[derive(Clone, Copy)]
pub(super) enum InaccessiblePolicy {
    ServerDecides,
    Refuse,
}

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

pub(super) fn handle_rekey_error(
    err: SyncError,
    inaccessible_policy: InaccessiblePolicy,
    stale_level_id: String,
) -> Result<(), SyncError> {
    if is_rekey_inaccessible_error(&err) {
        match inaccessible_policy {
            InaccessiblePolicy::ServerDecides => Ok(()),
            InaccessiblePolicy::Refuse => Err(SyncError::ContainerKekRepairInaccessible {
                container_id: stale_level_id,
            }),
        }
    } else {
        Err(err)
    }
}

pub(super) fn build_primary_rekey_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    stale_proj: &Value,
    stale_level_id: String,
    inaccessible_policy: InaccessiblePolicy,
) -> Result<Option<(String, ContainerRotationPlan, HttpRequest)>, SyncError> {
    let stale_org_id = stale_proj
        .get("organizationId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let plan_res = {
        let author = deps.exec.author_for_organization(&stale_org_id);
        let (ctx, known_keks) = deps
            .exec
            .split_mutation_context_with_author_mut(&author, deps.env.now_iso);
        build_container_rekey_plan(
            deps.crypto,
            deps.rng,
            &ContainerRotationPlanInput {
                projection: stale_proj,
                keyring_entries_override: None,
                author: ctx.author,
                caller_keys: ctx.caller_keys,
                user_targets: ctx.user_targets,
                group_policies: ctx.group_policies,
                known_keks,
                signed_at: ctx.now_iso,
            },
        )
    };
    let plan = match plan_res {
        Ok(p) => p,
        Err(err) => {
            handle_rekey_error(err, inaccessible_policy, stale_level_id)?;
            return Ok(None);
        }
    };
    validate_path_segment(&plan.head.container_id, "containerId")?;
    let endpoint = format!("/containers/{}/rekey", plan.head.container_id);
    let req =
        deps.env
            .build_json_request(HttpMethod::Post, &endpoint, Some(&plan.request), true)?;
    Ok(Some((endpoint, plan, req)))
}

pub(super) fn build_carried_rekey_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    endpoint: &str,
    primary_plan: &ContainerRotationPlan,
    unique_ids: &[String],
    served_by_id: &BTreeMap<String, Value>,
    stale_level_id: String,
    inaccessible_policy: InaccessiblePolicy,
) -> Result<Option<(Vec<ContainerRotationPlan>, HttpRequest)>, SyncError> {
    let carried_plans =
        match plan_carried_rekeys_local(deps, primary_plan, unique_ids, served_by_id) {
            Ok(plans) => plans,
            Err(err) => {
                handle_rekey_error(err, inaccessible_policy, stale_level_id)?;
                return Ok(None);
            }
        };
    let mut body = primary_plan.request.clone();
    let carried_reqs: Vec<Value> = carried_plans.iter().map(|p| p.request.clone()).collect();
    if let Some(obj) = body.as_object_mut() {
        obj.insert("containerRekeys".to_owned(), Value::Array(carried_reqs));
    }
    let req = deps
        .env
        .build_json_request(HttpMethod::Post, endpoint, Some(&body), true)?;
    Ok(Some((carried_plans, req)))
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

/// Collects user IDs with direct grants on `projection`'s leaf container whose
/// encryption target is not yet registered in `user_targets`.
pub(super) fn collect_missing_direct_grant_user_targets(
    projection: &Value,
    user_targets: &tearleads_core::canonical::StringMap<UserEncryptionTarget>,
) -> Vec<String> {
    let mut missing = Vec::new();
    let Some(grants) = projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .and_then(|b| b.get("state"))
        .and_then(|s| s.get("directGrants"))
        .and_then(Value::as_array)
    else {
        return missing;
    };
    for grant in grants {
        if grant.get("subjectType").and_then(Value::as_str) == Some("user")
            && let Some(uid) = grant.get("subjectId").and_then(Value::as_str)
            && !uid.is_empty()
            && !user_targets.contains_key(uid)
        {
            missing.push(uid.to_owned());
        }
    }
    missing
}

pub(super) fn decode_descendant_batch_response<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    unique_ids: &[String],
    raw: Result<HttpResponse, PortError>,
) -> Result<(BTreeMap<String, Value>, Vec<String>), SyncError> {
    let resp = decode_step_json_response(raw)?;
    let empty_held = HeldProjectionCitations::default();
    let batch = decode_container_writer_projections_batch(&resp, unique_ids, &empty_held)?;
    let mut served_by_id = BTreeMap::new();
    let mut missing_users = Vec::new();
    for item in batch.results {
        match item {
            DecodedContainerProjectionItem::Projection {
                container_id,
                projection,
                ..
            } => {
                missing_users.extend(collect_missing_projection_signer_users(
                    &projection,
                    deps.exec.signer_public_keys(),
                ));
                missing_users.extend(collect_missing_direct_grant_user_targets(
                    &projection,
                    deps.exec.user_targets(),
                ));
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
    Ok((served_by_id, missing_users))
}

impl RepairDocumentAncestorsStep {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn step_warm_rekey_target_users<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: Box<TargetRepairState>,
        stale_level_id: String,
        inaccessible_policy: InaccessiblePolicy,
        stale_proj: Value,
        mut warmup: PeerChainWarmupStep,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match warmup.step(deps, incoming, &mut self.warmed_target_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RepairPhase::WarmRekeyTargetUsers {
                    target,
                    stale_level_id,
                    inaccessible_policy,
                    stale_proj,
                    warmup,
                };
                Ok(Some(req))
            }
            SyncStepProgress::Done(()) => self.submit_primary_rekey(
                deps,
                target,
                stale_level_id,
                inaccessible_policy,
                &stale_proj,
            ),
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
                self.phase = RepairPhase::RefreshTargetAfterRekey {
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
                let classified = classify_container_mutation_http_error(err);
                handle_rekey_error(classified, ctx.inaccessible_policy, ctx.stale_level_id)?;
                Ok(None)
            }
        }
    }

    fn query_descendants<P: StepPorts>(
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
        ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
        served_by_id: &BTreeMap<String, Value>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let planned = build_carried_rekey_request(
            deps,
            &ctx.endpoint,
            &ctx.primary_plan,
            &unique_ids,
            served_by_id,
            ctx.stale_level_id.clone(),
            ctx.inaccessible_policy,
        );
        // Planning moved the checkpoints of the folders it accepted.
        deps.exec.note_trust_commit();
        match planned {
            Ok(Some((carried_plans, req))) => {
                self.phase = RepairPhase::AwaitCarriedRekeyPost { ctx, carried_plans };
                Ok(Some(req))
            }
            Ok(None) => Ok(None),
            Err(err) if self.rollback.excuses(&err) => {
                self.query_descendants(deps, ctx, unique_ids).map(Some)
            }
            Err(err) => Err(err),
        }
    }

    pub(super) fn handle_carried_rekey_post<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: RekeyContext,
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
                self.phase = RepairPhase::RefreshTargetAfterRekey {
                    sub: Box::new(FetchVerifiedProjectionStep::container(
                        ctx.target.container_id.clone(),
                    )),
                    target: ctx.target,
                };
                Ok(())
            }
            Err(err) => {
                let classified = classify_container_mutation_http_error(err);
                handle_rekey_error(classified, ctx.inaccessible_policy, ctx.stale_level_id)
            }
        }
    }
}
