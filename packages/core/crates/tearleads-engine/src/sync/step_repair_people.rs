//! The part of [`RepairDocumentAncestorsStep`] that nobody depends on: new folder keys for
//! people who replaced theirs. See [`super::people_with_newer_keys`].

use std::sync::Arc;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::StringMap;

use super::SyncError;
use super::executor_peer_warmup::record_refusal;
use super::mutations::stale_levels::{container_id, path_states};
use super::people_with_newer_keys::{
    AskedPeopleEvent, Outcome, OwedFolderKey, PersonToRead, Question,
};
use super::recipient_checkpoints::RecipientCheckpoints;
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_projection_checkpoints::{container_projection_is_current, keying_incident_code};
use super::step_recipient_refresh::{OutdatedRecipients, RecipientRefreshStep};
use super::step_repair::{RepairDocumentAncestorsStep, RepairPhase, TargetRepairState};
use super::step_repair_targets::RepairStepError;
use super::verified_read::is_rollback_refusal;

/// Who needs a folder to be read, or to get a new key.
#[derive(Clone)]
pub(super) enum NeededBy {
    /// Nothing may be written without it.
    TheWrite,
    /// Only people who have a newer key. The write goes ahead without it.
    People(Arc<KeptKeys>),
}

/// Folders that keep their keys if they cannot get new ones.
pub(super) struct KeptKeys {
    folders: Vec<OwedFolderKey>,
    /// The target that this is done in.
    container_id: String,
    /// The target as this device had read it. The repair goes on with that then.
    target: Option<TargetRepairState>,
}

/// A folder on the path of a target that is to get a new key.
pub(super) struct Level {
    pub(super) id: String,
    pub(super) needed_by: NeededBy,
}

impl NeededBy {
    /// For a target that is only read because its path has the `folders`.
    pub(super) fn people_of(container_id: String, folders: Vec<OwedFolderKey>) -> Self {
        Self::People(Arc::new(KeptKeys {
            folders,
            container_id,
            target: None,
        }))
    }

    fn people_in(target: TargetRepairState, folders: Vec<OwedFolderKey>) -> Self {
        Self::People(Arc::new(KeptKeys {
            folders,
            container_id: target.container_id.clone(),
            target: Some(target),
        }))
    }

    fn on_failure(&self, unless_needed: fn(Arc<KeptKeys>) -> OnFailure) -> OnFailure {
        match self {
            Self::TheWrite => OnFailure::Stop,
            Self::People(kept) => unless_needed(Arc::clone(kept)),
        }
    }
}

/// What it means for the write if a phase of the repair fails.
pub(super) enum OnFailure {
    /// Nothing may be written.
    Stop,
    /// The folders keep their keys, wherever this device writes.
    KeepKeys(Arc<KeptKeys>),
    /// The folders keep their keys while this device writes in this target. Another one may
    /// not have what is in the way here.
    KeepKeysHere(Arc<KeptKeys>),
    /// The server may have taken the key although it answered with an error. Nothing may be
    /// written before that is known.
    ReadAgain(Arc<KeptKeys>),
}

impl RepairPhase {
    /// What it means if this phase fails. Only what is done for people alone may fail.
    pub(super) fn on_failure(&self) -> OnFailure {
        match self {
            Self::FetchTargetContainer { needed_by, .. } => {
                needed_by.on_failure(OnFailure::KeepKeysHere)
            }
            Self::FetchStaleLevelContainer { level, .. } => {
                level.needed_by.on_failure(OnFailure::KeepKeys)
            }
            Self::PlanRekey { level, .. } | Self::RefreshRecipients { level, .. } => {
                level.needed_by.on_failure(OnFailure::KeepKeysHere)
            }
            // The server refused the key so far, and said why.
            Self::AwaitCarriedDescendantProjections { ctx, .. }
            | Self::RefreshCarriedRecipients { ctx, .. }
            | Self::RefreshCitedPolicies { ctx, .. } => {
                ctx.level.needed_by.on_failure(OnFailure::KeepKeys)
            }
            Self::AwaitRekeyPost(ctx) | Self::AwaitCarriedRekeyPost { ctx, .. } => {
                ctx.level.needed_by.on_failure(OnFailure::ReadAgain)
            }
            Self::FindTargets { .. }
            | Self::RefetchDocument { .. }
            | Self::RefetchFolder { .. }
            | Self::RefreshGroups { .. }
            | Self::ReadPeople { .. }
            | Self::NextTarget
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

fn read_person(user_id: &str, named_states: Vec<String>) -> RecipientRefreshStep {
    let mut outdated = OutdatedRecipients::default();
    outdated.add_person(user_id, named_states);
    RecipientRefreshStep::new(outdated)
}

impl RepairDocumentAncestorsStep {
    /// Whom to read before the folders of the verified `paths` are compared, without those
    /// whom this repair has read. Nobody once it has asked for long enough.
    pub(super) fn people_to_ask<'p, P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        paths: impl IntoIterator<Item = &'p Value>,
    ) -> Result<Vec<PersonToRead>, SyncError> {
        let now_ms = deps.env.now_ms;
        if !self.asking.is_left(now_ms) {
            return Ok(Vec::new());
        }
        let mut people = deps.exec.people_to_read(deps.storage, paths, now_ms)?;
        people.retain(|person| !self.asked.contains(&person.user_id));
        Ok(people)
    }

    /// Reads `people` and goes on with `then`. One at a time, so that nobody is left out
    /// because of somebody else, and as long as [`AskingTime`] allows.
    pub(super) fn read_next_person<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        mut people: std::vec::IntoIter<PersonToRead>,
        then: RepairPhase,
    ) {
        let now_ms = deps.env.now_ms;
        let next = self.asking.is_left(now_ms).then(|| people.next());
        let Some(person) = next.flatten() else {
            self.phase = then;
            return;
        };
        self.asking = self.asking.asking(now_ms);
        let _ = self.asked.insert(person.user_id.clone());
        self.rollback.query_sent();
        let refresh = read_person(&person.user_id, person.named_states);
        let asked = &deps.exec.asked_people;
        self.phase = RepairPhase::ReadPeople {
            question: asked.question(person.user_id, person.named_epoch, now_ms),
            refresh,
            others: people,
            then: Box::new(then),
        };
    }

    /// Reads the devices that `question` asks for. If that fails, the folders keep their
    /// keys, and the write goes on.
    pub(super) fn step_read_people<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        question: Question,
        mut refresh: RecipientRefreshStep,
        others: std::vec::IntoIter<PersonToRead>,
        then: RepairPhase,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match refresh.step(deps, incoming) {
            Ok(SyncStepProgress::NeedHttp(request)) => {
                self.phase = RepairPhase::ReadPeople {
                    question,
                    refresh,
                    others,
                    then: Box::new(then),
                };
                return Ok(Some(request));
            }
            Ok(SyncStepProgress::Done(())) => {
                let answered = AskedPeopleEvent::Ended(question, Outcome::Answered);
                deps.exec.change_asked_people(answered);
            }
            Err(err @ SyncError::SessionActorChanged { .. }) => return Err(err),
            // Another operation has read them further meanwhile.
            Err(err) if self.rollback.excuses(&err) => {}
            Err(err) => {
                let outcome = match keying_incident_code(&err) {
                    Some(_) => Outcome::Refused,
                    None => Outcome::Failed,
                };
                // The read records every other refusal itself.
                let err = if is_rollback_refusal(&err) {
                    record_refusal(deps, &question.user_id, err)
                } else {
                    err
                };
                if outcome == Outcome::Refused {
                    self.refusal = Some(err);
                }
                let ended = AskedPeopleEvent::Ended(question, outcome);
                deps.exec.change_asked_people(ended);
            }
        }
        self.rollback.settle();
        self.read_next_person(deps, others, then);
        Ok(None)
    }

    /// The folders of `target` that can be given a key for people who replaced theirs, unless
    /// that was tried.
    fn owed_folders<P: StepPorts>(
        &self,
        deps: &StepRuntimeDeps<'_, P>,
        target: &TargetRepairState,
    ) -> Vec<OwedFolderKey> {
        let mut owed = deps.exec.folder_keys_owed_to_people(&target.projection);
        owed.retain(|folder| !self.tried.contains(&folder.container_id));
        owed
    }

    /// The topmost folder of `target` that needs a new key, or can be given one for people
    /// who replaced theirs. `outdated` are those that need one.
    pub(super) fn next_level<P: StepPorts>(
        &self,
        deps: &StepRuntimeDeps<'_, P>,
        target: &TargetRepairState,
        outdated: &[String],
    ) -> Option<Level> {
        let needed = |id: &str| Level {
            id: id.to_owned(),
            needed_by: NeededBy::TheWrite,
        };
        let mut owed = self.owed_folders(deps, target);
        for id in path_states(&target.projection).filter_map(container_id) {
            if outdated.iter().any(|it| it == id) {
                return Some(needed(id));
            }
            if let Some(at) = owed.iter().position(|folder| folder.container_id == id) {
                let folder = owed.swap_remove(at);
                return Some(Level {
                    id: id.to_owned(),
                    needed_by: NeededBy::people_in(target.clone(), vec![folder]),
                });
            }
        }
        outdated.first().map(|id| needed(id))
    }

    /// Reads a target that this device held before its folders get keys that nobody depends
    /// on. The server takes no key for a copy from before another change.
    pub(super) fn read_held_target<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        target: TargetRepairState,
    ) {
        let owed = self.owed_folders(deps, &target);
        let container_id = target.container_id.clone();
        self.phase = read_target(container_id, NeededBy::people_in(target, owed));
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
        on_failure: &OnFailure,
        failure: RepairStepError,
    ) -> Result<(), RepairStepError> {
        let (kept, only_in, may_have_key) = match on_failure {
            OnFailure::Stop => return Err(failure),
            OnFailure::KeepKeys(kept) => (kept, None, false),
            OnFailure::KeepKeysHere(kept) => (kept, Some(kept.container_id.as_str()), false),
            OnFailure::ReadAgain(kept) => (kept, None, true),
        };
        let err = failure.into_sync_error();
        if matches!(err, SyncError::SessionActorChanged { .. }) {
            return Err(err.into());
        }
        if !may_try_again(&err) {
            for folder in &kept.folders {
                deps.exec.kept_folder_keys.keep(only_in, folder.clone());
            }
        }
        self.refusal = Some(err);
        self.rollback.settle();
        // Without this target, another one of the document may still lead to these folders.
        let Some(target) = &kept.target else {
            self.phase = RepairPhase::NextTarget;
            return Ok(());
        };
        let ids = kept.folders.iter();
        self.tried
            .extend(ids.map(|folder| folder.container_id.clone()));
        let is_current = container_projection_is_current(deps.storage, &target.projection)?;
        self.phase = if is_current && !may_have_key {
            RepairPhase::InspectTarget(Box::new(target.clone()))
        } else {
            read_target(kept.container_id.clone(), NeededBy::TheWrite)
        };
        Ok(())
    }

    /// Whether `stale_proj`, the copy that `level` is to get a new key from, or the target is
    /// from before a change that this device has verified since.
    pub(super) fn is_overtaken<P: StepPorts>(
        deps: &mut StepRuntimeDeps<'_, P>,
        target: &TargetRepairState,
        level: &Level,
        stale_proj: &Value,
    ) -> Result<bool, SyncError> {
        if !container_projection_is_current(deps.storage, stale_proj)? {
            return Ok(true);
        }
        // The level may have been read after the target, and have its key by now.
        Ok(matches!(level.needed_by, NeededBy::People(_))
            && !container_projection_is_current(deps.storage, &target.projection)?)
    }
}

pub(super) fn read_target(container_id: String, needed_by: NeededBy) -> RepairPhase {
    RepairPhase::FetchTargetContainer {
        sub: Box::new(FetchVerifiedProjectionStep::container(container_id.clone())),
        container_id,
        needed_by,
    }
}
