//! The part of [`RepairDocumentAncestorsStep`] that nobody depends on: new folder keys for
//! people who replaced theirs. See [`super::people_with_newer_keys`].

use std::sync::Arc;

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use super::SyncError;
use super::mutations::stale_levels::{container_id, path_states};
use super::people_with_newer_keys::OwedFolderKey;
use super::recipient_checkpoints::RecipientCheckpoints;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_projection_checkpoints::container_projection_is_current;
use super::step_recipient_refresh::OutdatedRecipients;
use super::step_repair::{RepairDocumentAncestorsStep, RepairPhase, TargetRepairState};
use super::step_repair_targets::RepairStepError;

/// Who needs a folder to be read, or to get a new key.
#[derive(Debug, Clone)]
pub(super) enum NeededBy<T> {
    /// Nothing may be written without it.
    TheWrite,
    /// Only people who have a newer key. The write goes ahead without it.
    People(T),
}

/// A folder on the path of a target that is to get a new key.
pub(super) struct Level {
    pub(super) id: String,
    pub(super) needed_by: NeededBy<Arc<KeptKey>>,
}

/// A folder that keeps its key if it cannot get a new one.
pub(super) struct KeptKey {
    folder: OwedFolderKey,
    /// What the repair goes on with then.
    target: TargetRepairState,
}

impl Level {
    pub(super) const fn needed(id: String) -> Self {
        Self {
            id,
            needed_by: NeededBy::TheWrite,
        }
    }

    fn on_failure(&self, unless_needed: fn(Arc<KeptKey>) -> OnFailure) -> OnFailure {
        match &self.needed_by {
            NeededBy::TheWrite => OnFailure::Stop,
            NeededBy::People(kept) => unless_needed(Arc::clone(kept)),
        }
    }
}

/// What it means for the write if a phase of the repair fails.
pub(super) enum OnFailure {
    /// Nothing may be written.
    Stop,
    /// The target was only read for these folders. They keep their keys.
    LeaveOut {
        container_id: String,
        owed: Vec<OwedFolderKey>,
    },
    /// The folder keeps its key, wherever this device writes.
    KeepKey(Arc<KeptKey>),
    /// The folder keeps its key while this device writes in this target. Another one may
    /// not have what is in the way here.
    KeepKeyHere(Arc<KeptKey>),
    /// The server may have taken the key although it answered with an error. Nothing may be
    /// written before that is known.
    ReadAgain(Arc<KeptKey>),
}

impl RepairPhase {
    /// What it means if this phase fails. Only what is done for people alone may fail.
    pub(super) fn on_failure(&self) -> OnFailure {
        match self {
            Self::FetchTargetContainer {
                container_id,
                needed_by: NeededBy::People(owed),
                ..
            } => OnFailure::LeaveOut {
                container_id: container_id.clone(),
                owed: owed.clone(),
            },
            Self::FetchStaleLevelContainer { level, .. } => level.on_failure(OnFailure::KeepKey),
            Self::PlanRekey { level, .. } | Self::RefreshRecipients { level, .. } => {
                level.on_failure(OnFailure::KeepKeyHere)
            }
            // The server refused the key so far, and said why.
            Self::AwaitCarriedDescendantProjections { ctx, .. }
            | Self::RefreshCarriedRecipients { ctx, .. }
            | Self::RefreshCitedPolicies { ctx, .. } => ctx.level.on_failure(OnFailure::KeepKey),
            Self::AwaitRekeyPost(ctx) | Self::AwaitCarriedRekeyPost { ctx, .. } => {
                ctx.level.on_failure(OnFailure::ReadAgain)
            }
            Self::FindTargets { .. }
            | Self::RefetchDocument { .. }
            | Self::RefetchFolder { .. }
            | Self::RefreshGroups { .. }
            | Self::NextTarget
            | Self::FetchTargetContainer { .. }
            | Self::InspectTarget(_)
            | Self::RefreshTarget { .. }
            | Self::RefreshDocumentProjection(_) => OnFailure::Stop,
        }
    }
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
        &self,
        deps: &StepRuntimeDeps<'_, P>,
        target: &TargetRepairState,
        outdated: &[String],
    ) -> Option<Level> {
        let mut owed = deps.exec.folder_keys_owed_to_people(&target.projection);
        owed.retain(|folder| !self.tried.contains(&folder.container_id));
        for id in path_states(&target.projection).filter_map(container_id) {
            if outdated.iter().any(|it| it == id) {
                return Some(Level::needed(id.to_owned()));
            }
            if let Some(at) = owed.iter().position(|folder| folder.container_id == id) {
                let kept = KeptKey {
                    folder: owed.swap_remove(at),
                    target: target.clone(),
                };
                return Some(Level {
                    id: id.to_owned(),
                    needed_by: NeededBy::People(Arc::new(kept)),
                });
            }
        }
        outdated.first().cloned().map(Level::needed)
    }

    /// Reads the folder that this device held as `projection` before it gets a key that nobody
    /// depends on. The server takes no key for a copy from before another change. Without that
    /// key the copy is good enough, if it `is_current` otherwise.
    pub(super) fn read_held_target(&mut self, kept: &KeptKey, projection: Value, is_current: bool) {
        self.result = Some(projection);
        self.phase = kept.read_target(if is_current {
            NeededBy::People(vec![kept.folder.clone()])
        } else {
            NeededBy::TheWrite
        });
    }

    /// Adds the people of the folders below `level` before that gets a key that nobody
    /// depends on. It leaves those folders outdated, and nothing could be written there if
    /// one of these people cannot be verified. The other folders of a document need no such
    /// check: the server takes the key only together with one for each of them.
    pub(super) fn add_people_below<P: StepPorts>(
        deps: &mut StepRuntimeDeps<'_, P>,
        target: &TargetRepairState,
        level: &Level,
        outdated: &mut OutdatedRecipients,
    ) -> Result<(), SyncError> {
        if matches!(level.needed_by, NeededBy::TheWrite) {
            return Ok(());
        }
        let checkpoints = RecipientCheckpoints::load(deps.storage)?;
        let levels = target.projection.get("path").and_then(Value::as_array);
        let levels = levels.map_or(&[][..], Vec::as_slice);
        let is_level = |state: &Value| container_id(state) == Some(level.id.as_str());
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
        deps: &mut StepRuntimeDeps<'_, P>,
        target: &TargetRepairState,
        level: &Level,
    ) -> Result<(), SyncError> {
        let mut missing = OutdatedRecipients::default();
        Self::add_people_below(deps, target, level, &mut missing)?;
        if missing.users.is_empty() {
            return Ok(());
        }
        let missing = missing.users.into_iter().map(|id| (id, Vec::new()));
        Err(SyncError::PeopleUnread(StringMap::from_pairs(missing)))
    }

    /// Goes on after the `failure` of a phase if nothing depends on it, and returns it
    /// otherwise. `on_failure` is what [`RepairPhase::on_failure`] says of that phase.
    pub(super) fn go_on_after<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        on_failure: OnFailure,
        failure: RepairStepError,
    ) -> Result<(), RepairStepError> {
        let (kept, only_in, next) = match on_failure {
            OnFailure::Stop => return Err(failure),
            OnFailure::LeaveOut { container_id, owed } => {
                (owed, Some(container_id), RepairPhase::NextTarget)
            }
            OnFailure::KeepKey(kept) => (vec![kept.folder.clone()], None, kept.go_on(deps)?),
            OnFailure::KeepKeyHere(kept) => {
                let only_in = kept.target.container_id.clone();
                (vec![kept.folder.clone()], Some(only_in), kept.go_on(deps)?)
            }
            OnFailure::ReadAgain(kept) => {
                let next = kept.read_target(NeededBy::TheWrite);
                (vec![kept.folder.clone()], None, next)
            }
        };
        let err = failure.into_sync_error();
        if matches!(err, SyncError::SessionActorChanged { .. }) {
            return Err(err.into());
        }
        if !may_try_again(&err) {
            for folder in kept {
                deps.exec.kept_folder_keys.keep(only_in.as_deref(), folder);
            }
        }
        self.rollback.settle();
        self.phase = next;
        Ok(())
    }
}

impl KeptKey {
    /// Goes on with the target as it was, unless this device has verified a newer state since.
    fn go_on<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<RepairPhase, SyncError> {
        if container_projection_is_current(deps.storage, &self.target.projection)? {
            return Ok(RepairPhase::InspectTarget(Box::new(self.target.clone())));
        }
        Ok(self.read_target(NeededBy::TheWrite))
    }

    fn read_target(&self, needed_by: NeededBy<Vec<OwedFolderKey>>) -> RepairPhase {
        let container_id = self.target.container_id.clone();
        RepairPhase::FetchTargetContainer {
            sub: Box::new(FetchVerifiedProjectionStep::container(container_id.clone())),
            container_id,
            needed_by,
        }
    }
}
