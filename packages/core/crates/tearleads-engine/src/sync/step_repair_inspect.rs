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
use super::step_repair_targets::{RepairStepError, classify_rekey_error};

impl RepairDocumentAncestorsStep {
    pub(super) fn inspect_target<P: StepPorts>(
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
        let Some(stale_level_id) = self.next_level(deps, &target, &stale.container_ids) else {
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

    pub(super) fn plan_and_start_rekey<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: Box<TargetRepairState>,
        stale_level_id: String,
        stale_proj: Value,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        let mut outdated = OutdatedRecipients::of_folder(deps, &stale_proj)?;
        self.add_people_below(deps, &target, &stale_level_id, &mut outdated)?;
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
        self.check_people_below(deps, &target, &stale_level_id)?;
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
