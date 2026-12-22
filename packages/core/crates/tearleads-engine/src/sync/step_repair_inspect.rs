//! How [`RepairDocumentAncestorsStep`] picks the next folder to give a new key, and asks
//! for it.

use serde_json::Value;
use tearleads_client::ports::HttpRequest;

use super::SyncError;
use super::mutations::stale_levels::StaleLevels;
use super::mutations::wire_types::MAX_CONTAINER_PATH_LENGTH;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_projection_checkpoints::container_projection_is_current;
use super::step_recipient_refresh::{OutdatedRecipients, RecipientRefreshStep};
use super::step_repair::{
    RekeyContext, RepairDocumentAncestorsStep, RepairPhase, TargetRepairState,
};
use super::step_repair_carried::build_primary_rekey_request;
use super::step_repair_people::{Level, NeededBy};
use super::step_repair_targets::{RepairStepError, classify_rekey_error};

impl RepairDocumentAncestorsStep {
    pub(super) fn inspect_target<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut target: Box<TargetRepairState>,
    ) -> Result<(), SyncError> {
        let groups = deps.exec.group_policies();
        let stale = match StaleLevels::of(deps.storage, &target.projection, groups) {
            Ok(stale) => stale,
            Err(err) => {
                return self.read_groups_again(deps, err, RepairPhase::InspectTarget(target));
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
            return Ok(());
        }
        let Some(level) = self.next_level(deps, &target, &stale.container_ids) else {
            if self.document_id.is_none() {
                self.result = Some(target.projection);
            }
            return Ok(());
        };
        if let NeededBy::People(kept) = &level.needed_by
            && !target.refetched
        {
            self.read_held_target(kept, target.projection, stale.container_ids.is_empty());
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
        if matches!(level.needed_by, NeededBy::People(_)) {
            let _ = self.tried.insert(level.id.clone());
        }
        self.phase = if level.id == target.container_id {
            RepairPhase::PlanRekey {
                stale_proj: target.projection.clone(),
                target,
                level,
            }
        } else {
            RepairPhase::FetchStaleLevelContainer {
                target,
                sub: Box::new(FetchVerifiedProjectionStep::container(level.id.clone())),
                level,
            }
        };
        Ok(())
    }

    pub(super) fn plan_rekey<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: Box<TargetRepairState>,
        level: Level,
        stale_proj: Value,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        // This folder may have been read after the target, and have its key by now.
        if matches!(level.needed_by, NeededBy::People(_))
            && !container_projection_is_current(deps.storage, &target.projection)?
        {
            self.read_target_again(target, &level);
            return Ok(None);
        }
        let mut outdated = OutdatedRecipients::of_folder(deps, &stale_proj)?;
        Self::add_people_below(deps, &target, &level, &mut outdated)?;
        if !outdated.is_empty() {
            self.rollback.query_sent();
            self.phase = RepairPhase::RefreshRecipients {
                target,
                level,
                stale_proj,
                refresh: RecipientRefreshStep::new(outdated),
            };
            return Ok(None);
        }
        self.submit_primary_rekey(deps, target, level, stale_proj)
    }

    pub(super) fn submit_primary_rekey<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: Box<TargetRepairState>,
        level: Level,
        stale_proj: Value,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        // Its recipients may have been read meanwhile, and one of them removed.
        if !container_projection_is_current(deps.storage, &stale_proj)? {
            self.read_target_again(target, &level);
            return Ok(None);
        }
        Self::check_people_below(deps, &target, &level)?;
        let (endpoint, plan, req) = build_primary_rekey_request(deps, &stale_proj)
            .map_err(|err| classify_rekey_error(deps.exec, &target.projection, &level.id, err))?;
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
    pub(super) fn read_target_again(&mut self, mut target: Box<TargetRepairState>, level: &Level) {
        let _ = target.repaired_set.remove(&level.id);
        let _ = self.tried.remove(&level.id);
        self.phase = RepairPhase::RefreshTarget {
            sub: Box::new(FetchVerifiedProjectionStep::container(
                target.container_id.clone(),
            )),
            target,
        };
    }
}
