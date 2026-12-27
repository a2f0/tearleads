//! Resumable parent-first ancestor container KEK repair sub-machine
//! (matching `repair_and_refresh_document_projection` + `rekey_container` +
//! `submit_rotation_carrying_descendants` with zero HTTP replay).

use std::collections::{BTreeMap, VecDeque};
use std::fmt;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};

use super::SyncError;
use super::mutations::{ContainerRotationAck, ContainerRotationPlan};
use super::people_with_newer_keys::{Question, SpentOnKeys};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_projection_checkpoints::document_projection_is_current;
use super::step_recipient_refresh::{
    DeferredSignerRefreshStep, RecipientReads, RecipientRefreshStep,
};
use super::step_repair_people::{Level, NeededBy, PeopleForAKey, read_target};
use super::step_repair_recite::ReciteDescendantsStep;
use super::step_repair_targets::{RepairStepError, has_outdated_folders};
use super::verified_read::RollbackCheck;

#[derive(Clone)]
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
    pub(super) level: Level,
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
    People(PeopleForAKey),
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
    ReciteDescendants(Box<ReciteDescendantsStep>),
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
    /// The folders to go through, and what for.
    pub(super) targets: VecDeque<(String, NeededBy)>,
    pub(super) visited_targets: StringSet,
    repaired_containers: Vec<String>,
    /// `(organization_id, container_id)` pairs mutated during this repair pass
    /// (primary + carried rekeys), drained once into [`RepairPhase::ReciteDescendants`].
    pub(super) repaired_changes: Vec<(String, String)>,
    /// Optional subtree root excluded from best-effort descendant recitation
    /// when the caller is about to mutate and recite that container itself.
    pub(super) skip_recite_subtree: Option<String>,
    /// Repair error deferred until already-committed ancestor rekeys finish
    /// their best-effort descendant recitation pass.
    pub(super) pending_error: Option<RepairStepError>,
    /// Policies read again because the server refused a request over them.
    pub(super) policy_reads: RecipientReads,
    /// Judges the folders that a rekey carries. Other steps fetch the rest.
    pub(super) rollback: RollbackCheck,
    /// Folders that got a key, or could not be given one for people who have a newer one.
    /// They get no further one for people.
    pub(super) tried: StringSet,
    /// What the write has sent so far, in this repair and in others.
    pub(super) spent: SpentOnKeys,
    /// Whether this is a change of the page, which may only send so many requests. A key that it
    /// does not depend on waits if that takes too many.
    pub(super) keys_can_wait: bool,
    /// Why the last of these folders could not be given one, or what this device refused when
    /// it asked for somebody's devices.
    pub(super) refusal: Option<SyncError>,
    /// Whether this repair pass fetched a fresh document projection from the server.
    pub(super) did_refetch_document: bool,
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
        let target = TargetRepairState::held(container_id, projection);
        Self::at(RepairPhase::InspectTarget(Box::new(target)))
    }

    /// Reads and verifies `container_id` first.
    #[must_use]
    pub(super) fn of_unread_folder(container_id: String) -> Self {
        Self::at(read_target(container_id, NeededBy::TheWrite))
    }

    /// Defers best-effort recitation of `container_id`'s own subtree when the
    /// caller is about to submit a follow-up mutation + recite on that folder.
    #[must_use]
    pub(super) fn skip_recite_subtree(mut self, container_id: String) -> Self {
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
            pending_error: None,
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

    pub(super) const fn did_refetch_document(&self) -> bool {
        self.did_refetch_document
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
    ) -> Result<SyncStepProgress<Value>, RepairStepError> {
        loop {
            let phase = std::mem::replace(&mut self.phase, RepairPhase::NextTarget);
            let on_failure = phase.on_failure();
            match self.run(phase, deps, incoming.take(), warmed_users) {
                Ok(Some(progress)) => return Ok(progress),
                Ok(None) => {}
                Err(failure) => match self.go_on_after(deps, &on_failure, failure) {
                    Ok(()) => {}
                    Err(err) => {
                        if !self.repaired_changes.is_empty()
                            && !err.as_sync_error().is_temporary()
                            && let Ok(Some(recite)) = self.start_recite(deps, true)
                        {
                            self.pending_error = Some(err);
                            self.phase = RepairPhase::ReciteDescendants(Box::new(recite));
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
            RepairPhase::NextTarget => return Ok(self.enter_next_target(deps)?),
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
    ) -> Result<Option<ReciteDescendantsStep>, SyncError> {
        let changes = std::mem::take(&mut self.repaired_changes);
        let skip = (!on_error)
            .then_some(self.skip_recite_subtree.as_deref())
            .flatten();
        ReciteDescendantsStep::start(deps.storage, changes, skip, self.spent.left_for_recites())
    }

    fn enter_next_target<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        let Some((cid, needed_by)) = self.targets.pop_front() else {
            if !self.repaired_changes.is_empty()
                && let Some(recite) = self.start_recite(deps, false)?
            {
                self.phase = RepairPhase::ReciteDescendants(Box::new(recite));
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

    /// Keeps that the folder has a new key, which leaves those below it outdated.
    pub(super) fn record_repaired(&mut self, cid: &str) {
        let _ = self.tried.insert(cid.to_owned());
        if !self.repaired_containers.iter().any(|c| c == cid) {
            self.repaired_containers.push(cid.to_owned());
        }
    }

    /// Records every container mutated by `ack` (primary + carried rekeys) so
    /// their locally pinned descendants are recited once repair completes.
    pub(super) fn record_repaired_ack(&mut self, ack: &ContainerRotationAck) {
        self.record_repaired(&ack.primary.container_id);
        for item in std::iter::once(&ack.primary).chain(ack.carried_rekeys.iter()) {
            let pair = (item.organization_id.clone(), item.container_id.clone());
            if !self.repaired_changes.contains(&pair) {
                self.repaired_changes.push(pair);
            }
        }
    }
}
