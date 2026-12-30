//! Resumable parent-first ancestor container KEK repair sub-machine
//! (matching `repair_and_refresh_document_projection` + `rekey_container` +
//! `submit_rotation_carrying_descendants` with zero HTTP replay).

use std::collections::{BTreeMap, VecDeque};
use std::fmt;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};

use super::super::policy::step_projection::FetchVerifiedProjectionStep;
use super::super::policy::step_projection_checkpoints::document_projection_is_current;
use super::super::step_http::{ReciteSnapshotTape, StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_recipient_refresh::{
    DeferredSignerRefreshStep, RecipientReads, RecipientRefreshStep,
};
use super::step_repair_people::{Level, NeededBy, PeopleForAKey};
use super::step_repair_recite::ReciteDescendantsStep;
use super::step_repair_staged::{StagedRepairPhase, StagedRepairUpload};
use super::step_repair_targets::{RepairStepError, has_outdated_folders, read_target};
use crate::sync::SyncError;
use crate::sync::mutations::ContainerRotationPlan;
use crate::sync::transport::verified_read::RollbackCheck;
use crate::sync::trust::people_with_newer_keys::{Question, SpentOnKeys};

#[derive(Clone)]
pub(in crate::sync) struct TargetRepairState {
    pub(in crate::sync) container_id: String,
    pub(in crate::sync) projection: Value,
    pub(in crate::sync) refetched: bool,
    pub(in crate::sync) repaired_set: StringSet,
    pub(in crate::sync) iterations: usize,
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

    pub(in crate::sync) const fn fetched(container_id: String, projection: Value) -> Self {
        Self {
            container_id,
            projection,
            refetched: true,
            repaired_set: StringSet::new(),
            iterations: 0,
        }
    }
}

pub(in crate::sync) struct RekeyContext {
    pub(in crate::sync) target: Box<TargetRepairState>,
    pub(in crate::sync) level: Level,
    /// The folder that the rekey was planned from.
    pub(in crate::sync) stale_proj: Value,
    pub(in crate::sync) endpoint: String,
    pub(in crate::sync) primary_plan: Box<ContainerRotationPlan>,
}

/// What is read for the folders that a rekey carries, in this order.
pub(in crate::sync) enum CarriedReads {
    /// Whoever signed them, and the groups that they are shared with.
    Signers(DeferredSignerRefreshStep),
    /// The people that they are shared with. The folders are verified by then, so they
    /// say which devices are whose.
    People(PeopleForAKey),
}

/// What `RepairDocumentAncestorsStep` does once best-effort recitation finishes.
pub(in crate::sync) enum AfterRecite {
    Continue,
    Fail(RepairStepError),
}

pub(in crate::sync) enum RepairPhase {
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
    /// Somebody may have a newer key. Nothing depends on that.
    AskPerson {
        question: Question,
        refresh: RecipientRefreshStep,
        then: Box<RepairPhase>,
    },
    NextTarget,
    FetchTargetContainer {
        container_id: String,
        sub: Box<FetchVerifiedProjectionStep>,
        needed_by: NeededBy,
    },
    InspectTarget(Box<TargetRepairState>),
    FetchStaleLevelContainer {
        target: Box<TargetRepairState>,
        level: Level,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    PlanRekey {
        target: Box<TargetRepairState>,
        level: Level,
        stale_proj: Value,
    },
    RefreshRecipients {
        target: Box<TargetRepairState>,
        level: Level,
        stale_proj: Value,
        people: PeopleForAKey,
    },
    AwaitRekeyPost(Box<RekeyContext>),
    AwaitCarriedDescendantProjections {
        ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
        fetched_count: usize,
        served_by_id: BTreeMap<String, Value>,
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
    CarriedStage(StagedRepairPhase),
    AwaitCarriedRekeyPost {
        ctx: Box<RekeyContext>,
        carried_plans: Vec<ContainerRotationPlan>,
        stage: Option<StagedRepairUpload>,
    },
    RefreshTarget {
        target: Box<TargetRepairState>,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    ReciteDescendants {
        sub: Box<ReciteDescendantsStep>,
        then: AfterRecite,
    },
    RefreshDocumentProjection(Box<FetchVerifiedProjectionStep>),
}

/// Resumable step sub-machine repairing stale container KEK paths named by a
/// document projection and returning the refreshed verified document projection.
/// [`Self::of_folder`] does so for one folder, and returns that one.
pub(in crate::sync) struct RepairDocumentAncestorsStep {
    /// `None` for a folder.
    pub(in crate::sync) document_id: Option<String>,
    /// App kind and local id of the document, see [`Self::stored_as`].
    pub(in crate::sync) stored_as: Option<[String; 2]>,
    /// What it ends with, unless the document has to be read again.
    pub(in crate::sync) result: Option<Value>,
    pub(in crate::sync) was_stale: bool,
    /// The folders to go through, and what for.
    pub(in crate::sync) targets: VecDeque<(String, NeededBy)>,
    pub(in crate::sync) visited_targets: StringSet,
    pub(in crate::sync) repaired_containers: Vec<String>,
    /// `(org_id, container_id)` pairs mutated during repair, drained once into `ReciteDescendants`.
    pub(in crate::sync) repaired_changes: Vec<(String, String)>,
    /// Subtree root skipped during best-effort recitation when the caller mutates it next.
    pub(in crate::sync) skip_recite_subtree: Option<String>,
    /// Policies read again because the server refused a request over them.
    pub(in crate::sync) policy_reads: RecipientReads,
    /// Judges the folders that a rekey carries. Other steps fetch the rest.
    pub(in crate::sync) rollback: RollbackCheck,
    /// Folders that got a key, or could not be given one for people who have a newer one.
    /// They get no further one for people.
    pub(in crate::sync) tried: StringSet,
    /// What the write has sent so far, in this repair and in others.
    pub(in crate::sync) spent: SpentOnKeys,
    /// Whether this is a change of the page, which may only send so many requests. A key that it
    /// does not depend on waits if that takes too many.
    pub(in crate::sync) keys_can_wait: bool,
    /// Why the last of these folders could not be given one, or what this device refused when
    /// it asked for somebody's devices.
    pub(in crate::sync) refusal: Option<SyncError>,
    /// Whether this repair pass fetched a fresh document projection from the server.
    pub(in crate::sync) did_refetch_document: bool,
    pub(in crate::sync) phase: RepairPhase,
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
    pub(in crate::sync) fn new(document_id: String, doc_projection: Value) -> Self {
        Self {
            document_id: Some(document_id),
            result: Some(doc_projection),
            ..Self::at(RepairPhase::FindTargets { refetched: false })
        }
    }

    /// Starts with the verified `projection` of `container_id`.
    #[must_use]
    pub(in crate::sync) fn of_folder(container_id: String, projection: Value) -> Self {
        let target = TargetRepairState::held(container_id, projection);
        Self::at(RepairPhase::InspectTarget(Box::new(target)))
    }

    /// Reads and verifies `container_id` first.
    #[must_use]
    pub(in crate::sync) fn of_unread_folder(container_id: String) -> Self {
        Self::at(read_target(container_id, NeededBy::TheWrite))
    }

    /// Skips reciting `container_id`'s own subtree when the caller mutates + recites it next.
    #[must_use]
    pub(in crate::sync) fn skip_recite_subtree(mut self, container_id: String) -> Self {
        self.skip_recite_subtree = Some(container_id);
        self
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
            repaired_changes: Vec::new(),
            skip_recite_subtree: None,
            policy_reads: RecipientReads::default(),
            rollback: RollbackCheck::new(),
            tried: StringSet::new(),
            spent: SpentOnKeys::default(),
            keys_can_wait: false,
            refusal: None,
            did_refetch_document: false,
            phase,
        }
    }

    pub(in crate::sync) const fn did_refetch_document(&self) -> bool {
        self.did_refetch_document
    }

    #[cfg(test)]
    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        self.step_with_recite_tape(deps, incoming, warmed_users, None)
    }

    pub(in crate::sync) fn step_with_recite_tape<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
        recite_tape: Option<&mut (dyn ReciteSnapshotTape + '_)>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        self.step_classified_with_tape(deps, incoming, warmed_users, recite_tape)
            .map_err(RepairStepError::into_sync_error)
    }

    pub(in crate::sync) fn step_classified<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<Value>, RepairStepError> {
        self.step_classified_with_tape(deps, incoming, warmed_users, None)
    }

    fn step_classified_with_tape<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
        recite_tape: Option<&mut (dyn ReciteSnapshotTape + '_)>,
    ) -> Result<SyncStepProgress<Value>, RepairStepError> {
        self.rollback.resume(deps.exec.trust_commit_epoch());
        let progress = self.advance(deps, incoming, warmed_users, recite_tape);
        if matches!(
            self.phase,
            RepairPhase::AwaitRekeyPost(_) | RepairPhase::AwaitCarriedRekeyPost { .. }
        ) {
            self.rollback.settle();
        }
        self.rollback.pause(deps.exec.trust_commit_epoch());
        if matches!(progress, Ok(SyncStepProgress::NeedHttp(_))) {
            self.spent = self.spent.after_request();
        }
        progress
    }

    #[inline(never)]
    fn advance<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
        mut recite_tape: Option<&mut (dyn ReciteSnapshotTape + '_)>,
    ) -> Result<SyncStepProgress<Value>, RepairStepError> {
        loop {
            let phase = std::mem::replace(&mut self.phase, RepairPhase::NextTarget);
            let on_failure = phase.on_failure();
            let res = self.run(
                phase,
                deps,
                incoming.take(),
                warmed_users,
                recite_tape.as_deref_mut(),
            );
            match res {
                Ok(Some(progress)) => return Ok(progress),
                Ok(None) => {}
                Err(failure) => match self.go_on_after(deps, &on_failure, failure) {
                    Ok(()) => {}
                    Err(err) => {
                        if !self.repaired_changes.is_empty()
                            && !err.as_sync_error().blocks_best_effort_followup()
                            && let Ok(Some(recite)) =
                                self.start_recite(deps, true, recite_tape.as_deref_mut())
                        {
                            self.phase = RepairPhase::ReciteDescendants {
                                sub: Box::new(recite),
                                then: AfterRecite::Fail(err),
                            };
                            continue;
                        }
                        return Err(err);
                    }
                },
            }
        }
    }

    /// Runs `phase` until it needs an answer or enters the next one.
    #[inline(never)]
    fn run<P: StepPorts>(
        &mut self,
        phase: RepairPhase,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
        recite_tape: Option<&mut (dyn ReciteSnapshotTape + '_)>,
    ) -> Result<Option<SyncStepProgress<Value>>, RepairStepError> {
        let request = match phase {
            RepairPhase::FindTargets { refetched } => {
                self.find_targets(deps, refetched)?;
                None
            }
            RepairPhase::RefetchDocument { known, sub } => {
                self.step_refetch_document(deps, known, sub, incoming, warmed_users)?
            }
            RepairPhase::RefetchFolder { target, known, sub } => {
                self.step_refetch_folder(deps, target, known, sub, incoming, warmed_users)?
            }
            RepairPhase::RefreshGroups { refresh, then } => {
                self.step_refresh_groups(deps, refresh, then, incoming)?
            }
            RepairPhase::AskPerson {
                question,
                refresh,
                then,
            } => self.step_ask_person(deps, question, refresh, *then, incoming)?,
            RepairPhase::NextTarget => return Ok(self.enter_next_target(deps, recite_tape)?),
            RepairPhase::FetchTargetContainer {
                container_id,
                sub,
                needed_by,
            } => self.step_fetch_target_container(
                deps,
                (container_id, needed_by),
                sub,
                incoming,
                warmed_users,
            )?,
            RepairPhase::InspectTarget(target) => {
                self.inspect_target(deps, target)?;
                None
            }
            RepairPhase::FetchStaleLevelContainer { target, level, sub } => {
                self.step_fetch_stale_level(deps, target, level, sub, incoming, warmed_users)?
            }
            RepairPhase::PlanRekey {
                target,
                level,
                stale_proj,
            } => self.plan_rekey(deps, target, level, stale_proj)?,
            RepairPhase::RefreshRecipients {
                target,
                level,
                stale_proj,
                people,
            } => self.step_refresh_recipients(deps, target, level, stale_proj, people, incoming)?,
            other => return self.step_post_rekey_phase(other, deps, incoming, warmed_users),
        };
        Ok(request.map(SyncStepProgress::NeedHttp))
    }

    /// Whether the document is still as this device has verified it and its folders.
    fn document_is_current<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<bool, SyncError> {
        if self.was_stale || !self.repaired_containers.is_empty() {
            return Ok(false);
        }
        self.result.as_ref().map_or(Ok(true), |document| {
            document_projection_is_current(deps.storage, document)
        })
    }

    fn start_recite<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        on_error: bool,
        recite_tape: Option<&mut (dyn ReciteSnapshotTape + '_)>,
    ) -> Result<Option<ReciteDescendantsStep>, SyncError> {
        let changes = std::mem::take(&mut self.repaired_changes);
        let skip = (!on_error)
            .then_some(self.skip_recite_subtree.as_deref())
            .flatten();
        ReciteDescendantsStep::start(
            deps.storage,
            changes,
            skip,
            self.spent.left_for_recites(),
            recite_tape,
        )
    }

    fn enter_next_target<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        recite_tape: Option<&mut (dyn ReciteSnapshotTape + '_)>,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        let Some((cid, needed_by)) = self.targets.pop_front() else {
            if !self.repaired_changes.is_empty()
                && let Some(recite) = self.start_recite(deps, false, recite_tape)?
            {
                self.phase = RepairPhase::ReciteDescendants {
                    sub: Box::new(recite),
                    then: AfterRecite::Continue,
                };
                return Ok(None);
            }
            if let Some(document_id) = &self.document_id
                && !self.document_is_current(deps)?
            {
                self.phase = RepairPhase::RefreshDocumentProjection(Box::new(
                    FetchVerifiedProjectionStep::document(document_id.clone()),
                ));
                return Ok(None);
            }
            // Groups may have changed while folders were only read for people.
            if let (Some(_), Some(document)) = (&self.document_id, &self.result)
                && has_outdated_folders(deps, document)?
            {
                self.phase = RepairPhase::FindTargets { refetched: false };
                return Ok(None);
            }
            let result = self.result.take();
            return result
                .map(|result| Some(SyncStepProgress::Done(result)))
                .ok_or_else(|| SyncError::protocol("repair ended without a projection"));
        };
        let has_requests = matches!(needed_by, NeededBy::TheWrite) || self.left_for_people(1) > 0;
        if has_requests && self.visited_targets.insert(cid.clone()) {
            self.phase = read_target(cid, needed_by);
        }
        Ok(None)
    }
}
