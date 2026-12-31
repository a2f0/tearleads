//! How [`RepairDocumentAncestorsStep`] picks the next folder to give a new key, and asks
//! for it.

use serde_json::Value;
use tearleads_client::ports::HttpRequest;

use crate::sync::SyncError;
use crate::sync::mutations::stale_levels::StaleLevels;
use crate::sync::mutations::wire_types::MAX_CONTAINER_PATH_LENGTH;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_recipient_refresh::OutdatedRecipients;
use crate::sync::steps::repair::step_repair::{
    RekeyContext, RepairDocumentAncestorsStep, RepairPhase, TargetRepairState,
};
use crate::sync::steps::repair::step_repair_carried::build_primary_rekey_request;
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;
use crate::sync::steps::repair::step_repair_people::{Level, NeededBy};
use crate::sync::steps::repair::step_repair_post::RefreshRecipientsState;
use crate::sync::steps::repair::step_repair_targets::{
    FetchStaleLevelState, RefetchFolderState, RepairStepError, classify_rekey_error,
};
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};

impl RepairDocumentAncestorsStep {
    pub(in crate::sync) fn inspect_target<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut target: Box<TargetRepairState>,
    ) -> Result<(), SyncError> {
        let target_ref = VerifiedContainerProjectionRef::from_verified(&target.projection);
        if let Some(person) = self.person_to_ask(deps, [target_ref])? {
            self.ask(deps, person, RepairPhase::InspectTarget(target));
            return Ok(());
        }
        let groups = deps.exec.group_policies();
        let stale = match StaleLevels::of(deps.storage, &target.projection, groups) {
            Ok(stale) => stale,
            Err(err) => {
                return self.read_groups_again(deps, err, RepairPhase::InspectTarget(target));
            }
        };
        if !target.refetched && !stale.newer_group_keys.is_empty() {
            self.phase = RepairPhase::RefetchFolder(RefetchFolderState {
                known: stale.newer_group_keys,
                sub: Box::new(FetchVerifiedProjectionStep::container(
                    target.container_id.clone(),
                )),
                target,
            });
            return Ok(());
        }
        let Some(level) = self.next_level(deps, &target, &stale.container_ids) else {
            if self.document_id.is_none() {
                self.result = Some(target.projection);
            }
            return Ok(());
        };
        if !target.refetched && matches!(level.needed_by, NeededBy::People(_)) {
            self.read_held_target(deps, *target);
            return Ok(());
        }
        if target.iterations >= MAX_CONTAINER_PATH_LENGTH {
            return Err(SyncError::Protocol(format!(
                "ancestor KEK repair exceeded MAX_CONTAINER_PATH_LENGTH ({MAX_CONTAINER_PATH_LENGTH})"
            )));
        }
        target.iterations = target.iterations.saturating_add(1);
        if !target.repaired_set.insert(level.id.clone()) {
            return Err(SyncError::Protocol(format!(
                "ancestor KEK repair failed to advance stale container {}",
                level.id
            )));
        }
        self.phase = if level.id == target.container_id {
            RepairPhase::PlanRekey {
                stale_proj: target.projection.clone(),
                target,
                level,
            }
        } else {
            RepairPhase::FetchStaleLevelContainer(FetchStaleLevelState {
                target,
                sub: Box::new(FetchVerifiedProjectionStep::container(level.id.clone())),
                level,
            })
        };
        Ok(())
    }

    pub(in crate::sync) fn plan_rekey<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: Box<TargetRepairState>,
        level: Level,
        stale_proj: Value,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        let stale_ref = VerifiedContainerProjectionRef::from_verified(&stale_proj);
        let mut outdated = OutdatedRecipients::of_folder(deps, stale_ref)?;
        Self::add_people_below(deps, &target, &level, &mut outdated)?;
        if !outdated.is_empty() {
            self.rollback.query_sent();
            let people = self.people_for_key(deps, (&target, &level), outdated)?;
            self.phase = RepairPhase::RefreshRecipients(RefreshRecipientsState {
                target,
                level,
                stale_proj,
                people,
            });
            return Ok(None);
        }
        self.submit_primary_rekey(deps, target, level, stale_proj)
    }

    pub(in crate::sync) fn submit_primary_rekey<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: Box<TargetRepairState>,
        level: Level,
        stale_proj: Value,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        let stale_ref = VerifiedContainerProjectionRef::from_verified(&stale_proj);
        // Its recipients may have been read meanwhile, and one of them removed.
        if Self::is_overtaken(deps, &target, &level, stale_ref)? {
            self.read_target_again(target, &level);
            return Ok(None);
        }
        Self::check_people_below(deps, &target, &level)?;
        let target_ref = VerifiedContainerProjectionRef::from_verified(&target.projection);
        let (endpoint, plan, req) = build_primary_rekey_request(deps, stale_ref)
            .map_err(|err| classify_rekey_error(deps.exec, target_ref, &level.id, err))?;
        self.phase = RepairPhase::AwaitRekeyPost(Box::new(RekeyContext {
            target,
            level,
            stale_proj,
            endpoint,
            primary_plan: Box::new(plan),
        }));
        Ok(Some(req))
    }

    /// Starts over with a folder, as the copy of `level` is outdated.
    pub(in crate::sync) fn read_target_again(
        &mut self,
        mut target: Box<TargetRepairState>,
        level: &Level,
    ) {
        let _ = target.repaired_set.remove(&level.id);
        self.phase = RepairPhase::RefreshTarget {
            sub: Box::new(FetchVerifiedProjectionStep::container(
                target.container_id.clone(),
            )),
            target,
        };
    }
}
