//! Resumable parent-first ancestor container KEK repair sub-machine
//! (matching `repair_and_refresh_document_projection` + `rekey_container` +
//! `submit_rotation_carrying_descendants` with zero HTTP replay).

use std::collections::{BTreeMap, VecDeque};
use std::fmt;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};

use super::SyncError;
use super::mutations::ContainerRotationPlan;
use super::mutations::stale_levels::StaleLevels;
use super::mutations::wire_types::MAX_CONTAINER_PATH_LENGTH;
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_projection_checkpoints::container_projection_is_current;
use super::step_recipient_refresh::{
    DeferredSignerRefreshStep, OutdatedRecipients, RecipientReads, RecipientRefreshStep,
};
use super::step_repair_carried::build_primary_rekey_request;
use super::step_repair_targets::{RepairStepError, classify_rekey_error};
use super::verified_read::RollbackCheck;

pub(super) struct TargetRepairState {
    pub(super) container_id: String,
    pub(super) projection: Value,
    pub(super) refetched: bool,
    pub(super) repaired_set: StringSet,
    pub(super) iterations: usize,
}

impl TargetRepairState {
    const fn held(container_id: String, projection: Value) -> Self {
        Self {
            container_id,
            projection,
            refetched: false,
            repaired_set: StringSet::new(),
            iterations: 0,
        }
    }

    pub(super) const fn fetched(container_id: String, projection: Value) -> Self {
        Self {
            container_id,
            projection,
            refetched: true,
            repaired_set: StringSet::new(),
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
    FindTargets {
        refetched: bool,
    },
    RefetchDocument {
        known: tearleads_core::canonical::StringMap<u64>,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    RefetchFolder {
        target: Box<TargetRepairState>,
        known: tearleads_core::canonical::StringMap<u64>,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    /// This device has verified a newer state of a group than the executor holds.
    RefreshGroups {
        refresh: RecipientRefreshStep,
        then: Box<RepairPhase>,
    },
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
    pub(super) document_id: Option<String>,
    /// App kind and local id of the document, see [`Self::stored_as`].
    pub(super) stored_as: Option<[String; 2]>,
    /// What it ends with, unless the document has to be read again.
    pub(super) result: Option<Value>,
    pub(super) was_stale: bool,
    pub(super) targets: VecDeque<String>,
    visited_targets: StringSet,
    repaired_containers: Vec<String>,
    /// Policies read again because the server refused a request over them.
    pub(super) policy_reads: RecipientReads,
    /// Judges the folders that a rekey carries. Other steps fetch the rest.
    pub(super) rollback: RollbackCheck,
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
            result: Some(doc_projection),
            ..Self::at(RepairPhase::FindTargets { refetched: false })
        }
    }

    /// Starts with the verified `projection` of `container_id`.
    #[must_use]
    pub(super) fn of_folder(container_id: String, projection: Value) -> Self {
        Self::at(RepairPhase::InspectTarget(Box::new(
            TargetRepairState::held(container_id, projection),
        )))
    }

    fn at(phase: RepairPhase) -> Self {
        Self {
            document_id: None,
            stored_as: None,
            result: None,
            was_stale: false,
            targets: VecDeque::new(),
            visited_targets: StringSet::new(),
            repaired_containers: Vec::new(),
            policy_reads: RecipientReads::default(),
            rollback: RollbackCheck::new(),
            phase,
        }
    }

    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        self.step_classified(deps, incoming, warmed_users)
            .map_err(RepairStepError::into_sync_error)
    }

    pub(super) fn step_classified<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<Value>, RepairStepError> {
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
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<Value>, RepairStepError> {
        loop {
            match std::mem::replace(&mut self.phase, RepairPhase::NextTarget) {
                RepairPhase::FindTargets { refetched } => self.find_targets(deps, refetched)?,
                RepairPhase::RefetchDocument { known, sub } => {
                    if let Some(req) =
                        self.step_refetch_document(deps, known, sub, incoming.take(), warmed_users)?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                RepairPhase::RefetchFolder { target, known, sub } => {
                    if let Some(req) = self.step_refetch_folder(
                        deps,
                        target,
                        known,
                        sub,
                        incoming.take(),
                        warmed_users,
                    )? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                RepairPhase::RefreshGroups { refresh, then } => {
                    if let Some(req) =
                        self.step_refresh_groups(deps, refresh, then, incoming.take())?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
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
        warmed_users: &mut StringSet,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RepairPhase::RefreshTarget { target, sub };
                Ok(Some(req))
            }
            SyncStepProgress::Done(refreshed) => {
                self.rollback.settle();
                target.projection = refreshed;
                target.refetched = true;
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

    fn inspect_target<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut target: Box<TargetRepairState>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        let groups = deps.exec.group_policies();
        let stale = match StaleLevels::of(deps.storage, &target.projection, groups) {
            Ok(stale) => stale,
            Err(err) => {
                self.read_groups_again(deps, err, RepairPhase::InspectTarget(target))?;
                return Ok(None);
            }
        };
        if !target.refetched && !stale.newer_group_keys.is_empty() {
            self.phase = RepairPhase::RefetchFolder {
                known: stale.newer_group_keys,
                sub: Box::new(FetchVerifiedProjectionStep::container(
                    target.container_id.clone(),
                )),
                target,
            };
            return Ok(None);
        }
        let Some(stale_level_id) = stale.container_ids.into_iter().next() else {
            if self.document_id.is_none() {
                self.result = Some(target.projection);
            }
            return Ok(None);
        };
        if target.iterations >= MAX_CONTAINER_PATH_LENGTH {
            return Err(SyncError::Protocol(format!(
                "ancestor KEK repair exceeded MAX_CONTAINER_PATH_LENGTH ({MAX_CONTAINER_PATH_LENGTH})"
            ))
            .into());
        }
        target.iterations = target.iterations.saturating_add(1);
        if !target.repaired_set.insert(stale_level_id.clone()) {
            return Err(SyncError::Protocol(format!(
                "ancestor KEK repair failed to advance stale container {stale_level_id}"
            ))
            .into());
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
    ) -> Result<Option<HttpRequest>, RepairStepError> {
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
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        // Its recipients may have been read meanwhile, and one of them removed.
        if !container_projection_is_current(deps.storage, &stale_proj)? {
            self.read_target_again(target, &stale_level_id);
            return Ok(None);
        }
        let (endpoint, plan, req) =
            build_primary_rekey_request(deps, &stale_proj).map_err(|err| {
                classify_rekey_error(deps.exec, &target.projection, &stale_level_id, err)
            })?;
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
