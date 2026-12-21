//! Resumable parent-first ancestor container KEK repair sub-machine
//! (matching `repair_and_refresh_document_projection` + `rekey_container` +
//! `submit_rotation_carrying_descendants` with zero HTTP replay).

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};

use super::SyncError;
use super::mutations::ContainerRotationPlan;
use super::mutations::ancestor_repair::{first_stale_kek_level_id, is_fetch_inaccessible_error};
use super::mutations::stale_document_folders::{
    collect_document_folders_to_renew, first_stale_document_container,
};
use super::mutations::wire_types::{MAX_CONTAINER_PATH_LENGTH, is_forbidden_error};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_projection_checkpoints::container_projection_is_current;
use super::step_recipient_refresh::{
    DeferredSignerRefreshStep, OutdatedRecipients, RecipientReads, RecipientRefreshStep,
};
use super::step_repair_carried::{
    build_primary_rekey_request, has_write_grant_below, is_possible_write_refusal,
};
use super::verified_read::RollbackCheck;

pub(super) struct TargetRepairState {
    pub(super) container_id: String,
    pub(super) projection: Value,
    pub(super) repaired_set: BTreeSet<String>,
    pub(super) iterations: usize,
}

impl TargetRepairState {
    const fn new(container_id: String, projection: Value) -> Self {
        Self {
            container_id,
            projection,
            repaired_set: BTreeSet::new(),
            iterations: 0,
        }
    }
}

pub(super) struct RekeyContext {
    pub(super) target: Box<TargetRepairState>,
    pub(super) stale_level_id: String,
    /// The folder that the rekey was planned from.
    pub(super) stale_proj: Value,
    pub(super) endpoint: String,
    pub(super) primary_plan: Box<ContainerRotationPlan>,
}

/// What is read for the folders that a rekey carries, in this order.
pub(super) enum CarriedReads {
    /// Whoever signed them, and the groups that they are shared with.
    Signers(DeferredSignerRefreshStep),
    /// The people that they are shared with. The folders are verified by then, so they
    /// say which devices are whose.
    People(RecipientRefreshStep),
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
        sub: Box<FetchVerifiedProjectionStep>,
    },
    RefreshRecipients {
        target: Box<TargetRepairState>,
        stale_level_id: String,
        stale_proj: Value,
        refresh: RecipientRefreshStep,
    },
    AwaitRekeyPost(Box<RekeyContext>),
    AwaitCarriedDescendantProjections {
        ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
    },
    RefreshCarriedRecipients {
        ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
        served_by_id: BTreeMap<String, Value>,
        reads: CarriedReads,
    },
    /// The server refused the rekey because it cites an older group policy.
    RefreshCitedPolicies {
        ctx: Box<RekeyContext>,
        refresh: RecipientRefreshStep,
    },
    AwaitCarriedRekeyPost {
        ctx: Box<RekeyContext>,
        carried_plans: Vec<ContainerRotationPlan>,
    },
    RefreshTarget {
        target: Box<TargetRepairState>,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    RefreshDocumentProjection(Box<FetchVerifiedProjectionStep>),
}

/// Resumable step sub-machine repairing stale container KEK paths named by a
/// document projection and returning the refreshed verified document projection.
/// [`Self::of_folder`] does so for one folder, and returns that one.
pub(super) struct RepairDocumentAncestorsStep {
    /// `None` for a folder.
    document_id: Option<String>,
    /// What it ends with, unless the document has to be read again.
    result: Option<Value>,
    was_stale: bool,
    targets: VecDeque<String>,
    visited_targets: BTreeSet<String>,
    repaired_containers: Vec<String>,
    /// Policies read again because the server refused a request over them.
    pub(super) policy_reads: RecipientReads,
    /// Judges the folders that a rekey carries. Other steps fetch the rest.
    pub(super) rollback: RollbackCheck,
    /// Whether an inaccessible-repair error may be due to lost write access on the document.
    pub(super) may_be_write_refusal: bool,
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
        Self {
            document_id: Some(document_id),
            was_stale: first_stale_document_container(&doc_projection).is_some(),
            targets: collect_document_folders_to_renew(&doc_projection, None)
                .into_iter()
                .collect(),
            result: Some(doc_projection),
            ..Self::at(RepairPhase::NextTarget)
        }
    }

    /// Starts with the verified `projection` of `container_id`.
    #[must_use]
    pub(super) fn of_folder(container_id: String, projection: Value) -> Self {
        Self::at(RepairPhase::InspectTarget(Box::new(
            TargetRepairState::new(container_id, projection),
        )))
    }

    fn at(phase: RepairPhase) -> Self {
        Self {
            document_id: None,
            result: None,
            was_stale: false,
            targets: VecDeque::new(),
            visited_targets: BTreeSet::new(),
            repaired_containers: Vec::new(),
            policy_reads: RecipientReads::default(),
            rollback: RollbackCheck::new(),
            may_be_write_refusal: false,
            phase,
        }
    }

    pub(super) const fn may_be_write_refusal(&self) -> bool {
        self.may_be_write_refusal
    }

    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        self.rollback.resume(deps.exec.trust_commit_epoch());
        let progress = self.advance(deps, incoming, warmed_users);
        if matches!(
            self.phase,
            RepairPhase::AwaitRekeyPost(_) | RepairPhase::AwaitCarriedRekeyPost { .. }
        ) {
            self.rollback.settle();
        }
        self.rollback.pause(deps.exec.trust_commit_epoch());
        progress
    }

    #[inline(never)]
    fn advance<P: StepPorts>(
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
                    sub,
                } => {
                    if let Some(req) = self.step_fetch_stale_level(
                        deps,
                        target,
                        stale_level_id,
                        sub,
                        incoming.take(),
                        warmed_users,
                    )? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                RepairPhase::RefreshRecipients {
                    target,
                    stale_level_id,
                    stale_proj,
                    refresh,
                } => {
                    if let Some(req) = self.step_refresh_recipients(
                        deps,
                        target,
                        stale_level_id,
                        stale_proj,
                        refresh,
                        incoming.take(),
                    )? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                other => {
                    if let Some(progress) =
                        self.step_post_rekey_phase(other, deps, incoming.take(), warmed_users)?
                    {
                        return Ok(progress);
                    }
                }
            }
        }
    }

    pub(super) fn step_refresh_target<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut target: Box<TargetRepairState>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RepairPhase::RefreshTarget { target, sub };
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
            let is_changed = self.was_stale || !self.repaired_containers.is_empty();
            if let Some(document_id) = self.document_id.as_ref().filter(|_| is_changed) {
                self.phase = RepairPhase::RefreshDocumentProjection(Box::new(
                    FetchVerifiedProjectionStep::document(document_id.clone()),
                ));
                return Ok(None);
            }
            let result = self.result.take();
            return result
                .map(|result| Some(SyncStepProgress::Done(result)))
                .ok_or_else(|| SyncError::protocol("repair ended without a projection"));
        };
        if self.visited_targets.insert(cid.clone()) {
            self.phase = RepairPhase::FetchTargetContainer {
                sub: Box::new(FetchVerifiedProjectionStep::container(cid.clone())),
                container_id: cid,
            };
        }
        Ok(None)
    }

    fn fail_inaccessible_fetch(&mut self, container_id: String, write_refusal: bool) -> SyncError {
        if write_refusal {
            self.may_be_write_refusal = true;
        }
        SyncError::ContainerKekRepairInaccessible { container_id }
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
                    self.phase = RepairPhase::InspectTarget(Box::new(TargetRepairState::new(
                        container_id,
                        proj,
                    )));
                }
                Ok(None)
            }
            Err(err) if is_fetch_inaccessible_error(&err) => {
                let write_refusal =
                    is_forbidden_error(&err) || matches!(err, SyncError::ContainerAuthorAccess(_));
                Err(self.fail_inaccessible_fetch(container_id, write_refusal))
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
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::FetchStaleLevelContainer {
                    target,
                    stale_level_id,
                    sub,
                };
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(stale_proj)) => {
                self.rollback.settle();
                self.plan_and_start_rekey(deps, target, stale_level_id, stale_proj)
            }
            Err(err) if is_fetch_inaccessible_error(&err) => {
                let write_refusal =
                    is_possible_write_refusal(deps.exec, &target.projection, &stale_level_id, &err);
                Err(self.fail_inaccessible_fetch(stale_level_id, write_refusal))
            }
            Err(err) => Err(err),
        }
    }

    fn inspect_target<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut target: Box<TargetRepairState>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let Some(stale_level_id) = first_stale_kek_level_id(&target.projection) else {
            if self.document_id.is_none() {
                self.result = Some(target.projection);
            }
            return Ok(None);
        };
        self.rollback.settle();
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
        if stale_level_id == target.container_id {
            let stale_proj = target.projection.clone();
            return self.plan_and_start_rekey(deps, target, stale_level_id, stale_proj);
        }
        self.phase = RepairPhase::FetchStaleLevelContainer {
            target,
            sub: Box::new(FetchVerifiedProjectionStep::container(
                stale_level_id.clone(),
            )),
            stale_level_id,
        };
        Ok(None)
    }

    pub(super) fn record_repaired(&mut self, cid: &str) {
        if !self.repaired_containers.iter().any(|c| c == cid) {
            self.repaired_containers.push(cid.to_owned());
        }
    }

    pub(super) fn plan_and_start_rekey<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: Box<TargetRepairState>,
        stale_level_id: String,
        stale_proj: Value,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let outdated = OutdatedRecipients::of_folder(deps, &stale_proj)?;
        if !outdated.is_empty() {
            self.rollback.query_sent();
            self.phase = RepairPhase::RefreshRecipients {
                target,
                stale_level_id,
                stale_proj,
                refresh: RecipientRefreshStep::new(outdated),
            };
            return Ok(None);
        }
        self.submit_primary_rekey(deps, target, stale_level_id, stale_proj)
    }

    pub(super) fn submit_primary_rekey<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: Box<TargetRepairState>,
        stale_level_id: String,
        stale_proj: Value,
    ) -> Result<Option<HttpRequest>, SyncError> {
        // Its recipients may have been read meanwhile, and one of them removed.
        if !container_projection_is_current(deps.storage, &stale_proj)? {
            self.read_target_again(target, &stale_level_id);
            return Ok(None);
        }
        let (endpoint, plan, req) =
            match build_primary_rekey_request(deps, &stale_proj, &stale_level_id) {
                Ok(built) => built,
                Err(err) => {
                    if matches!(err, SyncError::ContainerKekRepairInaccessible { .. })
                        && !has_write_grant_below(deps.exec, &target.projection, &stale_level_id)
                    {
                        self.may_be_write_refusal = true;
                    }
                    return Err(err);
                }
            };
        self.phase = RepairPhase::AwaitRekeyPost(Box::new(RekeyContext {
            target,
            stale_level_id,
            stale_proj,
            endpoint,
            primary_plan: Box::new(plan),
        }));
        Ok(Some(req))
    }

    /// Starts over with a folder, as the copy of `stale_level_id` is outdated.
    pub(super) fn read_target_again(
        &mut self,
        mut target: Box<TargetRepairState>,
        stale_level_id: &str,
    ) {
        let _ = target.repaired_set.remove(stale_level_id);
        self.phase = RepairPhase::RefreshTarget {
            sub: Box::new(FetchVerifiedProjectionStep::container(
                target.container_id.clone(),
            )),
            target,
        };
    }
}
