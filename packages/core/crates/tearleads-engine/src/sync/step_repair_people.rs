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

/// A new key that a folder gets if possible.
pub(super) struct OptionalRekey {
    owed: OwedFolderKey,
    /// The folder whose path it is on.
    target_id: String,
}

/// Whether the next write may try again. What else fails would fail again, and cost each
/// write a few requests.
const fn says_nothing_of_the_key(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::Port(_)
            | SyncError::Repo(_)
            | SyncError::HttpStatus {
                status: 401 | 402 | 408 | 429 | 500..=599,
                ..
            }
    )
}

impl RepairDocumentAncestorsStep {
    /// The topmost folder of `target` that needs a new key, or can be given one for people
    /// who replaced theirs. `outdated` are those that need one.
    pub(super) fn next_level<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: &TargetRepairState,
        outdated: &[String],
    ) -> Option<String> {
        if let Some(done) = self.optional.take() {
            // Also if the server took the key and still has the old one.
            let _ = self.tried.insert(done.owed.container_id);
        }
        let mut owed = deps.exec.folder_keys_owed_to_people(&target.projection);
        owed.retain(|folder| !self.tried.contains(&folder.container_id));
        for id in path_states(&target.projection).filter_map(container_id) {
            if outdated.iter().any(|it| it == id) {
                return Some(id.to_owned());
            }
            if let Some(at) = owed.iter().position(|folder| folder.container_id == id) {
                self.optional = Some(OptionalRekey {
                    owed: owed.swap_remove(at),
                    target_id: target.container_id.clone(),
                });
                return Some(id.to_owned());
            }
        }
        outdated.first().cloned()
    }

    /// Adds the people of the folders below `level_id` before that gets an optional key. It
    /// leaves those folders outdated, and nothing could be written there if one of these
    /// people cannot be verified.
    pub(super) fn add_people_below<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: &TargetRepairState,
        level_id: &str,
        outdated: &mut OutdatedRecipients,
    ) -> Result<(), SyncError> {
        if self.optional.is_none() {
            return Ok(());
        }
        let checkpoints = RecipientCheckpoints::load(deps.storage)?;
        let levels = target.projection.get("path").and_then(Value::as_array);
        let levels = levels.map_or(&[][..], Vec::as_slice);
        let is_level = |state: &Value| container_id(state) == Some(level_id);
        let below = path_states(&target.projection).position(is_level);
        for depth in below.map_or(levels.len(), |at| at + 2)..=levels.len() {
            let path = levels.get(..depth).unwrap_or(levels);
            let folder = crate::json_obj! { "path": path };
            outdated.add_people(&folder, deps.exec, &checkpoints);
        }
        Ok(())
    }

    /// Refuses the optional key if somebody is missing whom [`Self::add_people_below`] added.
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

    /// Goes on without the optional key if that is what failed. Returns `err` otherwise.
    pub(super) fn keep_key_after<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        err: RepairStepError,
    ) -> Result<(), RepairStepError> {
        let Some(OptionalRekey { owed, target_id }) = self.optional.take() else {
            return Err(err);
        };
        let _ = self.tried.insert(owed.container_id.clone());
        if !says_nothing_of_the_key(&err.into_sync_error()) {
            deps.exec
                .kept_folder_keys
                .keep(owed.container_id, owed.people);
        }
        self.rollback.settle();
        // The server may have taken the key although the answer was lost.
        self.was_stale = true;
        self.phase = RepairPhase::FetchTargetContainer {
            sub: Box::new(FetchVerifiedProjectionStep::container(target_id.clone())),
            container_id: target_id,
        };
        Ok(())
    }
}
