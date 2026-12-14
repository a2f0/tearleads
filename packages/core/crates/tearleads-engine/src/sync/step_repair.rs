//! Resumable parent-first ancestor container KEK repair sub-machine
//! (matching `repair_and_refresh_document_projection` + `rekey_container` +
//! `submit_rotation_carrying_descendants` with zero HTTP replay).

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};

use super::SyncError;
use super::executor_peer_warmup::PeerChainWarmupStep;
use super::mutations::ContainerRotationPlan;
use super::mutations::ancestor_repair::{
    carries_direct_grant, collect_stale_levels_for_document, first_stale_document_container,
    first_stale_kek_level_id, is_fetch_inaccessible_error,
};
use super::mutations::wire_types::MAX_CONTAINER_PATH_LENGTH;
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress, require_incoming_response};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_repair_carried::{
    InaccessiblePolicy, build_carried_rekey_request, build_primary_rekey_request,
    decode_descendant_batch_response,
};

pub(super) struct TargetRepairState {
    pub(super) container_id: String,
    pub(super) projection: Value,
    pub(super) repaired_set: BTreeSet<String>,
    pub(super) iterations: usize,
}

pub(super) struct RekeyContext {
    pub(super) target: Box<TargetRepairState>,
    pub(super) stale_level_id: String,
    pub(super) inaccessible_policy: InaccessiblePolicy,
    pub(super) endpoint: String,
    pub(super) primary_plan: Box<ContainerRotationPlan>,
}

pub(super) enum RepairPhase {
    NextTarget,
    FetchTargetContainer {
        container_id: String,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    InspectTarget(Box<TargetRepairState>),
    FetchStaleLevelContainer {
        target: Box<TargetRepairState>,
        stale_level_id: String,
        inaccessible_policy: InaccessiblePolicy,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    AwaitRekeyPost(Box<RekeyContext>),
    AwaitCarriedDescendantProjections {
        ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
    },
    WarmCarriedDescendantPeers {
        ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
        served_by_id: BTreeMap<String, Value>,
        warmup: PeerChainWarmupStep,
    },
    AwaitCarriedRekeyPost {
        ctx: Box<RekeyContext>,
        carried_plans: Vec<ContainerRotationPlan>,
    },
    RefreshTargetAfterRekey {
        target: Box<TargetRepairState>,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    RefreshDocumentProjection(Box<FetchVerifiedProjectionStep>),
}

/// Resumable step sub-machine repairing stale container KEK paths named by a
/// document projection and returning the refreshed verified document projection.
pub(super) struct RepairDocumentAncestorsStep {
    document_id: String,
    initial_projection: Option<Value>,
    was_stale: bool,
    targets: VecDeque<String>,
    visited_targets: BTreeSet<String>,
    repaired_containers: Vec<String>,
    pub(super) phase: RepairPhase,
}

impl fmt::Debug for RepairDocumentAncestorsStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RepairDocumentAncestorsStep")
            .field("document_id", &self.document_id)
            .field("remaining_targets", &self.targets.len())
            .field("repaired_count", &self.repaired_containers.len())
            .finish_non_exhaustive()
    }
}

impl RepairDocumentAncestorsStep {
    #[must_use]
    pub(super) fn new(document_id: String, doc_projection: Value) -> Self {
        let was_stale = first_stale_document_container(&doc_projection).is_some();
        let targets = collect_stale_levels_for_document(&doc_projection, None)
            .into_iter()
            .collect();
        Self {
            document_id,
            initial_projection: Some(doc_projection),
            was_stale,
            targets,
            visited_targets: BTreeSet::new(),
            repaired_containers: Vec::new(),
            phase: RepairPhase::NextTarget,
        }
    }

    #[inline(never)]
    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, RepairPhase::NextTarget) {
                RepairPhase::NextTarget => {
                    if let Some(done) = self.enter_next_target()? {
                        return Ok(done);
                    }
                }
                RepairPhase::FetchTargetContainer { container_id, sub } => {
                    if let Some(req) = self.step_fetch_target_container(
                        deps,
                        container_id,
                        sub,
                        incoming.take(),
                        warmed_users,
                    )? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                RepairPhase::InspectTarget(target) => {
                    if let Some(req) = self.inspect_target(deps, target)? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                RepairPhase::FetchStaleLevelContainer {
                    target,
                    stale_level_id,
                    inaccessible_policy,
                    sub,
                } => {
                    if let Some(req) = self.step_fetch_stale_level(
                        deps,
                        target,
                        stale_level_id,
                        inaccessible_policy,
                        sub,
                        incoming.take(),
                        warmed_users,
                    )? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                RepairPhase::AwaitRekeyPost(ctx) => {
                    let raw = require_incoming_response(incoming.take(), "rekey_post")?;
                    if let Some(req) = self.handle_rekey_post(deps, ctx, raw)? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                RepairPhase::AwaitCarriedDescendantProjections { ctx, unique_ids } => {
                    let raw =
                        require_incoming_response(incoming.take(), "carried_descendant_projs")?;
                    if let Some(req) = self.handle_carried_descendants_batch(
                        deps,
                        ctx,
                        unique_ids,
                        raw,
                        warmed_users,
                    )? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                RepairPhase::WarmCarriedDescendantPeers {
                    ctx,
                    unique_ids,
                    served_by_id,
                    warmup,
                } => {
                    if let Some(req) = self.step_warm_carried_peers(
                        deps,
                        ctx,
                        unique_ids,
                        served_by_id,
                        warmup,
                        incoming.take(),
                        warmed_users,
                    )? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                RepairPhase::AwaitCarriedRekeyPost { ctx, carried_plans } => {
                    let raw = require_incoming_response(incoming.take(), "carried_rekey_post")?;
                    self.handle_carried_rekey_post(deps, *ctx, &carried_plans, raw)?;
                }
                RepairPhase::RefreshTargetAfterRekey { target, sub } => {
                    if let Some(req) =
                        self.step_refresh_target(deps, target, sub, incoming.take(), warmed_users)?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                RepairPhase::RefreshDocumentProjection(sub) => {
                    return self.step_refresh_doc_projection(
                        deps,
                        sub,
                        incoming.take(),
                        warmed_users,
                    );
                }
            }
        }
    }

    fn step_refresh_doc_projection<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        match sub.step(deps, incoming, warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RepairPhase::RefreshDocumentProjection(sub);
                Ok(SyncStepProgress::NeedHttp(req))
            }
            SyncStepProgress::Done(refreshed) => Ok(SyncStepProgress::Done(refreshed)),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn step_warm_carried_peers<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
        served_by_id: BTreeMap<String, Value>,
        mut warmup: PeerChainWarmupStep,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match warmup.step(deps, incoming, warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RepairPhase::WarmCarriedDescendantPeers {
                    ctx,
                    unique_ids,
                    served_by_id,
                    warmup,
                };
                Ok(Some(req))
            }
            SyncStepProgress::Done(()) => {
                self.submit_carried_rekey(deps, ctx, &unique_ids, &served_by_id)
            }
        }
    }

    fn handle_carried_descendants_batch<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
        raw: Result<HttpResponse, PortError>,
        warmed_users: &BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let (served_by_id, missing_users) =
            decode_descendant_batch_response(deps, &unique_ids, raw)?;
        let warmup = PeerChainWarmupStep::new(missing_users, warmed_users);
        if !warmup.is_empty() {
            self.phase = RepairPhase::WarmCarriedDescendantPeers {
                ctx,
                unique_ids,
                served_by_id,
                warmup,
            };
            return Ok(None);
        }
        self.submit_carried_rekey(deps, ctx, &unique_ids, &served_by_id)
    }

    fn step_refresh_target<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut target: Box<TargetRepairState>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RepairPhase::RefreshTargetAfterRekey { target, sub };
                Ok(Some(req))
            }
            SyncStepProgress::Done(refreshed) => {
                target.projection = refreshed;
                self.phase = RepairPhase::InspectTarget(target);
                Ok(None)
            }
        }
    }

    fn enter_next_target(&mut self) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        let Some(cid) = self.targets.pop_front() else {
            if self.repaired_containers.is_empty() && !self.was_stale {
                let proj = self
                    .initial_projection
                    .take()
                    .ok_or_else(|| SyncError::protocol("missing initial doc projection"))?;
                return Ok(Some(SyncStepProgress::Done(proj)));
            }
            self.phase = RepairPhase::RefreshDocumentProjection(Box::new(
                FetchVerifiedProjectionStep::document(self.document_id.clone()),
            ));
            return Ok(None);
        };
        if self.visited_targets.insert(cid.clone()) {
            self.phase = RepairPhase::FetchTargetContainer {
                sub: Box::new(FetchVerifiedProjectionStep::container(cid.clone())),
                container_id: cid,
            };
        }
        Ok(None)
    }

    fn step_fetch_target_container<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        container_id: String,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::FetchTargetContainer { container_id, sub };
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(proj)) => {
                if first_stale_kek_level_id(&proj).is_some() {
                    self.phase = RepairPhase::InspectTarget(Box::new(TargetRepairState {
                        container_id,
                        projection: proj,
                        repaired_set: BTreeSet::new(),
                        iterations: 0,
                    }));
                }
                Ok(None)
            }
            Err(err) if is_fetch_inaccessible_error(&err) => {
                Err(SyncError::ContainerKekRepairInaccessible { container_id })
            }
            Err(err) => Err(err),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn step_fetch_stale_level<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: Box<TargetRepairState>,
        stale_level_id: String,
        inaccessible_policy: InaccessiblePolicy,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::FetchStaleLevelContainer {
                    target,
                    stale_level_id,
                    inaccessible_policy,
                    sub,
                };
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(stale_proj)) => self.plan_and_start_rekey(
                deps,
                target,
                stale_level_id,
                inaccessible_policy,
                &stale_proj,
            ),
            Err(err) if is_fetch_inaccessible_error(&err) => match inaccessible_policy {
                InaccessiblePolicy::ServerDecides => Ok(None),
                InaccessiblePolicy::Refuse => Err(SyncError::ContainerKekRepairInaccessible {
                    container_id: stale_level_id,
                }),
            },
            Err(err) => Err(err),
        }
    }

    fn inspect_target<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut target: Box<TargetRepairState>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let Some(stale_level_id) = first_stale_kek_level_id(&target.projection) else {
            return Ok(None);
        };
        if target.iterations >= MAX_CONTAINER_PATH_LENGTH {
            return Err(SyncError::Protocol(format!(
                "ancestor KEK repair exceeded MAX_CONTAINER_PATH_LENGTH ({MAX_CONTAINER_PATH_LENGTH})"
            )));
        }
        target.iterations = target.iterations.saturating_add(1);
        if !target.repaired_set.insert(stale_level_id.clone()) {
            return Err(SyncError::Protocol(format!(
                "ancestor KEK repair failed to advance stale container {stale_level_id}"
            )));
        }
        let policy =
            if stale_level_id != target.container_id && carries_direct_grant(&target.projection) {
                InaccessiblePolicy::ServerDecides
            } else {
                InaccessiblePolicy::Refuse
            };
        if stale_level_id == target.container_id {
            let stale_proj = target.projection.clone();
            return self.plan_and_start_rekey(deps, target, stale_level_id, policy, &stale_proj);
        }
        self.phase = RepairPhase::FetchStaleLevelContainer {
            target,
            sub: Box::new(FetchVerifiedProjectionStep::container(
                stale_level_id.clone(),
            )),
            stale_level_id,
            inaccessible_policy: policy,
        };
        Ok(None)
    }

    pub(super) fn record_repaired(&mut self, cid: &str) {
        if !self.repaired_containers.iter().any(|c| c == cid) {
            self.repaired_containers.push(cid.to_owned());
        }
    }

    fn plan_and_start_rekey<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: Box<TargetRepairState>,
        stale_level_id: String,
        inaccessible_policy: InaccessiblePolicy,
        stale_proj: &Value,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let Some((endpoint, plan, req)) = build_primary_rekey_request(
            deps,
            stale_proj,
            stale_level_id.clone(),
            inaccessible_policy,
        )?
        else {
            return Ok(None);
        };
        self.phase = RepairPhase::AwaitRekeyPost(Box::new(RekeyContext {
            target,
            stale_level_id,
            inaccessible_policy,
            endpoint,
            primary_plan: Box::new(plan),
        }));
        Ok(Some(req))
    }

    fn submit_carried_rekey<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        unique_ids: &[String],
        served_by_id: &BTreeMap<String, Value>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let Some((carried_plans, req)) = build_carried_rekey_request(
            deps,
            &ctx.endpoint,
            &ctx.primary_plan,
            unique_ids,
            served_by_id,
            ctx.stale_level_id.clone(),
            ctx.inaccessible_policy,
        )?
        else {
            return Ok(None);
        };
        self.phase = RepairPhase::AwaitCarriedRekeyPost { ctx, carried_plans };
        Ok(Some(req))
    }
}
