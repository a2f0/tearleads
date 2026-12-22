//! The part of [`RepairDocumentAncestorsStep`] that nobody depends on: new folder keys for
//! people who replaced theirs. See [`super::people_with_newer_keys`].

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use super::SyncError;
use super::mutations::stale_levels::{container_id, path_states};
use super::people_with_newer_keys::OwedFolderKey;
use super::recipient_checkpoints::RecipientCheckpoints;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_recipient_refresh::OutdatedRecipients;
use super::step_repair::{RepairDocumentAncestorsStep, RepairPhase, TargetRepairState};
use super::step_repair_targets::RepairStepError;

/// What it means for the write if the present part of the repair fails.
#[derive(Debug, Default)]
pub(super) enum OnFailure {
    /// Nothing may be written without it.
    #[default]
    Stop,
    /// It is only for people who have a newer key. The write goes ahead without it.
    WriteAnyway {
        /// The folders that keep their keys then.
        owed: Vec<OwedFolderKey>,
        /// What to do first.
        then: BeforeWriting,
    },
}

#[derive(Debug)]
pub(super) enum BeforeWriting {
    /// Nothing was sent, so what this device has read is still right.
    Nothing,
    /// The server may have taken a key although the answer was lost.
    ReadAgain {
        container_id: String,
        /// Whether another folder on its path needs a new key before the write.
        is_outdated: bool,
    },
}

/// Whether the next write may ask for the key again. What else fails would fail again, and
/// cost each write a few requests.
fn may_try_again(err: &SyncError) -> bool {
    let is_about_people = matches!(
        err,
        SyncError::RecipientBehind(_)
            | SyncError::PeopleUnread(_)
            | SyncError::SignersUnread(_)
            | SyncError::HttpStatus { status: 409, .. }
    );
    !is_about_people && err.is_temporary()
}

impl RepairDocumentAncestorsStep {
    /// The topmost folder of `target` that needs a new key, or can be given one for people
    /// who replaced theirs. `outdated` are those that need one.
    pub(super) fn next_level<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        target: &TargetRepairState,
        outdated: &[String],
    ) -> Option<String> {
        self.on_failure = OnFailure::Stop;
        let mut owed = deps.exec.folder_keys_owed_to_people(&target.projection);
        owed.retain(|folder| !self.tried.contains(&folder.container_id));
        for id in path_states(&target.projection).filter_map(container_id) {
            if outdated.iter().any(|it| it == id) {
                return Some(id.to_owned());
            }
            if let Some(at) = owed.iter().position(|folder| folder.container_id == id) {
                self.on_failure = OnFailure::WriteAnyway {
                    owed: vec![owed.swap_remove(at)],
                    then: BeforeWriting::ReadAgain {
                        container_id: target.container_id.clone(),
                        is_outdated: !outdated.is_empty(),
                    },
                };
                return Some(id.to_owned());
            }
        }
        outdated.first().cloned()
    }

    /// Adds the people of the folders below `level_id` before that gets a key that nobody
    /// depends on. It leaves those folders outdated, and nothing could be written there if
    /// one of these people cannot be verified.
    pub(super) fn add_people_below<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: &TargetRepairState,
        level_id: &str,
        outdated: &mut OutdatedRecipients,
    ) -> Result<(), SyncError> {
        if matches!(self.on_failure, OnFailure::Stop) {
            return Ok(());
        }
        let checkpoints = RecipientCheckpoints::load(deps.storage)?;
        let levels = target.projection.get("path").and_then(Value::as_array);
        let levels = levels.map_or(&[][..], Vec::as_slice);
        let is_level = |state: &Value| container_id(state) == Some(level_id);
        let level = path_states(&target.projection).position(is_level);
        for depth in level.map_or(levels.len(), |at| at + 2)..=levels.len() {
            let path = levels.get(..depth).unwrap_or(levels);
            let folder = crate::json_obj! { "path": path };
            outdated.add_people(&folder, deps.exec, &checkpoints);
        }
        Ok(())
    }

    /// Refuses that key if somebody is missing whom [`Self::add_people_below`] added.
    pub(super) fn check_people_below<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: &TargetRepairState,
        level_id: &str,
    ) -> Result<(), SyncError> {
        let mut missing = OutdatedRecipients::default();
        self.add_people_below(deps, target, level_id, &mut missing)?;
        if missing.users.is_empty() {
            return Ok(());
        }
        let missing = missing.users.into_iter().map(|id| (id, Vec::new()));
        Err(SyncError::PeopleUnread(StringMap::from_pairs(missing)))
    }

    /// Goes on after `failure` if nothing depends on what failed, and returns it otherwise.
    pub(super) fn go_on_after<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        failure: RepairStepError,
    ) -> Result<(), RepairStepError> {
        let OnFailure::WriteAnyway { owed, then } = std::mem::take(&mut self.on_failure) else {
            return Err(failure);
        };
        let err = failure.into_sync_error();
        if matches!(err, SyncError::SessionActorChanged { .. }) {
            return Err(err.into());
        }
        for folder in owed {
            let _ = self.tried.insert(folder.container_id.clone());
            if !may_try_again(&err) {
                let kept = &mut deps.exec.kept_folder_keys;
                kept.keep(folder.container_id, folder.people);
            }
        }
        self.rollback.settle();
        self.phase = RepairPhase::NextTarget;
        if let BeforeWriting::ReadAgain {
            container_id,
            is_outdated,
        } = then
        {
            self.was_stale = true;
            if !is_outdated {
                self.on_failure = OnFailure::WriteAnyway {
                    owed: Vec::new(),
                    then: BeforeWriting::Nothing,
                };
            }
            self.phase = RepairPhase::FetchTargetContainer {
                sub: Box::new(FetchVerifiedProjectionStep::container(container_id.clone())),
                container_id,
            };
        }
        Ok(())
    }
}
