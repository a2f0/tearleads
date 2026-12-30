//! Optional folder rekeys for people who replaced their keys. See [`crate::sync::trust::people_with_newer_keys`].
use std::sync::Arc;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::identity_pins::get_effective_user_identity_pin;
use tearleads_core::canonical::{StringMap, StringSet};

use super::super::{
    policy::step_projection_checkpoints::{container_projection_is_current, keying_incident_code},
    step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress},
};
use super::step_recipient_refresh::{OutdatedRecipients, RecipientRefreshStep};
use super::step_repair::{RepairDocumentAncestorsStep, RepairPhase, TargetRepairState};
use super::step_repair_staged::StageRetryState;
use super::step_repair_targets::{RepairStepError, read_target};
use crate::sync::SyncError;
use crate::sync::mutations::stale_levels::{container_id, path_states};
use crate::sync::runner::{executor::projection_org_id, executor_peer_warmup::record_refusal};
use crate::sync::transport::verified_read::is_rollback_refusal;
use crate::sync::trust::{
    people_with_newer_keys::{AskedPeopleEvent, Outcome, OwedFolderKey, PersonToRead, Question},
    recipient_checkpoints::RecipientCheckpoints,
    vouched_users::refused_devices,
};

/// Who needs a folder to be read, or to get a new key.
#[derive(Clone)]
pub(in crate::sync) enum NeededBy {
    /// Nothing may be written without it.
    TheWrite,
    /// Only people who have a newer key. The write goes ahead without it.
    People(Arc<KeptKeys>),
}

/// Folders that keep their keys if they cannot get new ones.
#[derive(Default)]
pub(in crate::sync) struct KeptKeys {
    folders: Vec<OwedFolderKey>,
    container_id: String,
    target: Option<TargetRepairState>,
}

/// A folder on the path of a target that is to get a new key.
pub(in crate::sync) struct Level {
    pub(super) id: String,
    pub(super) needed_by: NeededBy,
    pub(super) stage_retry: StageRetryState,
}

impl Level {
    fn new(id: &str, needed_by: NeededBy) -> Self {
        Self {
            id: id.to_owned(),
            needed_by,
            stage_retry: StageRetryState::default(),
        }
    }
}

/// The people whom a new key for a folder needs.
pub(in crate::sync) struct PeopleForAKey {
    refresh: RecipientRefreshStep,
    /// What this read answers, so that no write asks them again.
    questions: Vec<Question>,
    /// Whether the write may not read them all.
    leaves_some: bool,
}

impl PeopleForAKey {
    /// Reads them for the new key of `level`, which waits if some are left after that.
    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        level: &Level,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        let progress = self.refresh.step(deps, incoming)?;
        if matches!(progress, SyncStepProgress::NeedHttp(_)) {
            return Ok(progress);
        }
        for question in std::mem::take(&mut self.questions) {
            deps.exec.note_answer(question);
        }
        if self.leaves_some {
            let container_id = level.id.clone();
            return Err(SyncError::ContainerKekRepairRequired { container_id });
        }
        Ok(progress)
    }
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

    pub(super) fn on_failure(&self, unless_needed: fn(Arc<KeptKeys>) -> OnFailure) -> OnFailure {
        match self {
            Self::TheWrite => OnFailure::Stop,
            Self::People(kept) => unless_needed(Arc::clone(kept)),
        }
    }
}

/// What it means for the write if a phase of the repair fails.
#[derive(Clone)]
pub(in crate::sync) enum OnFailure {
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
            Self::CarriedStage(staged) => staged.on_failure(),
            Self::AwaitRekeyPost(ctx) | Self::AwaitCarriedRekeyPost { ctx, .. } => {
                ctx.level.needed_by.on_failure(OnFailure::ReadAgain)
            }
            Self::FindTargets { .. }
            | Self::RefetchDocument { .. }
            | Self::RefetchFolder { .. }
            | Self::RefreshGroups { .. }
            | Self::AskPerson { .. }
            | Self::NextTarget
            | Self::InspectTarget(_)
            | Self::RefreshTarget { .. }
            | Self::ReciteDescendants { .. }
            | Self::RefreshDocumentProjection(_) => OnFailure::Stop,
        }
    }
}

/// Whether the next write may ask for the key again. What else fails would fail again, and
/// cost each write a few requests.
fn may_try_again(err: &SyncError) -> bool {
    if crate::sync::mutations::is_retryable_stage_conflict(err) {
        return true;
    }
    let is_about_people = matches!(
        err,
        SyncError::RecipientBehind(_) | SyncError::PeopleUnread(_) | SyncError::SignersUnread(_)
    ) || err.is_http_status(409);
    !is_about_people && err.is_temporary()
}

fn read_person(org_id: &str, user_id: &str, named_states: Vec<String>) -> RecipientRefreshStep {
    let mut outdated = OutdatedRecipients::for_org(Some(org_id));
    outdated.add_person(user_id, named_states);
    RecipientRefreshStep::new(outdated)
}

impl TargetRepairState {
    /// How many folders need a key after `container_id` on this path got one, with that.
    fn folders_from(&self, folder_id: &str) -> usize {
        let from =
            path_states(&self.projection).skip_while(|it| container_id(it) != Some(folder_id));
        from.count()
    }
}

impl RepairDocumentAncestorsStep {
    /// Whom to read next before the folders of the verified `paths` are compared. Nobody once
    /// the write has asked enough.
    pub(super) fn person_to_ask<'p, P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        paths: impl IntoIterator<Item = &'p Value>,
    ) -> Result<Option<PersonToRead>, SyncError> {
        let now_ms = deps.env.now_ms;
        if !self.spent.may_ask(now_ms) {
            return Ok(None);
        }
        let people = deps.exec.people_to_read(deps.storage, paths, now_ms)?;
        Ok(people.into_iter().next())
    }

    /// Reads `person`, and goes on with `then`, which looks for the next one.
    pub(super) fn ask<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        person: PersonToRead,
        then: RepairPhase,
    ) {
        self.rollback.query_sent();
        let refresh = read_person(
            &person.organization_id,
            &person.user_id,
            person.named_states,
        );
        let asked = &deps.exec.asked_people;
        let question = asked.question(
            person.organization_id,
            person.user_id,
            person.named_epoch,
            deps.env.now_ms,
        );
        self.phase = RepairPhase::AskPerson {
            question,
            refresh,
            then: Box::new(then),
        };
    }

    /// Reads the devices that `question` asks for. If that fails, the folders keep their
    /// keys, and the write goes on.
    pub(in crate::sync) fn step_ask_person<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        question: Question,
        mut refresh: RecipientRefreshStep,
        then: RepairPhase,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match refresh.step(deps, incoming) {
            Ok(SyncStepProgress::NeedHttp(request)) => {
                self.spent = self.spent.after_question(deps.env.now_ms);
                self.phase = RepairPhase::AskPerson {
                    question,
                    refresh,
                    then: Box::new(then),
                };
                return Ok(Some(request));
            }
            Ok(SyncStepProgress::Done(())) => deps.exec.note_answer(question),
            Err(err @ SyncError::SessionActorChanged(_)) => return Err(err),
            // Another operation has read them further meanwhile.
            Err(err) if self.rollback.excuses(&err) => {}
            Err(err) => {
                let refused =
                    keying_incident_code(&err).is_some() || err.is_transparency_violation();
                // The read records every other refusal itself, and names the user in it.
                let err = if is_rollback_refusal(&err) && refused_devices(&err).is_none() {
                    record_refusal(deps, &question.user_id, err)
                } else {
                    err
                };
                let outcome = if refused {
                    self.refusal = Some(err);
                    Outcome::Refused
                } else {
                    Outcome::Failed
                };
                let ended = AskedPeopleEvent::Ended(question, outcome);
                deps.exec.change_asked_people(ended);
            }
        }
        self.rollback.settle();
        self.phase = then;
        Ok(None)
    }

    /// How many requests this write has left to read people for a key that nothing depends on,
    /// if so many `folders` need one then.
    pub(super) const fn left_for_people(&self, folders: usize) -> usize {
        if self.keys_can_wait {
            self.spent.left_for_people(folders)
        } else {
            usize::MAX
        }
    }

    /// The folders of `target` that can be given a key for people who replaced theirs, unless
    /// that was tried or has to wait.
    fn owed_folders<P: StepPorts>(
        &self,
        deps: &StepRuntimeDeps<'_, P>,
        target: &TargetRepairState,
    ) -> Vec<OwedFolderKey> {
        let mut owed = deps.exec.folder_keys_owed_to_people(&target.projection);
        owed.retain(|folder| {
            let folders = target.folders_from(&folder.container_id);
            !self.tried.contains(&folder.container_id) && self.left_for_people(folders) > 0
        });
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
        let mut owed = self.owed_folders(deps, target);
        for id in path_states(&target.projection).filter_map(container_id) {
            if outdated.iter().any(|it| it == id) {
                return Some(Level::new(id, NeededBy::TheWrite));
            }
            if let Some(at) = owed.iter().position(|folder| folder.container_id == id) {
                let folder = owed.swap_remove(at);
                return Some(Level::new(
                    id,
                    NeededBy::people_in(target.clone(), vec![folder]),
                ));
            }
        }
        outdated
            .first()
            .map(|id| Level::new(id, NeededBy::TheWrite))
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

    /// Whom to read for the new key of `level`: the `outdated` ones, or as many of them as a
    /// change of the page may read. Whoever it reads stays known, and the next one goes on.
    pub(super) fn people_for_key<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        (target, level): (&TargetRepairState, &Level),
        mut outdated: OutdatedRecipients,
    ) -> Result<PeopleForAKey, SyncError> {
        let everybody = outdated.users.len();
        let org_id = outdated
            .organization_id
            .clone()
            .or_else(|| projection_org_id(&target.projection).map(str::to_owned));
        outdated.organization_id.clone_from(&org_id);
        let org = org_id.as_deref();
        if matches!(level.needed_by, NeededBy::People(_)) {
            let left = self.left_for_people(target.folders_from(&level.id));
            let others = outdated.groups.len() + outdated.folders.len();
            let mut left = left.saturating_sub(others);
            let mut fitting = StringSet::new();
            for user_id in &outdated.users {
                // One request says who they are, if this device has never met them.
                let pin = get_effective_user_identity_pin(
                    deps.storage,
                    deps.env.api_origin,
                    org,
                    user_id,
                )?;
                let takes = if pin.is_some() { 1 } else { 2 };
                if takes > left {
                    break;
                }
                // Several folders can name the same person.
                if fitting.insert(user_id.clone()) {
                    left -= takes;
                }
            }
            outdated.users.retain(|user_id| fitting.contains(user_id));
        }
        let asked = &deps.exec.asked_people;
        let org_str = org.unwrap_or_default();
        let q =
            |uid: &String| asked.question(org_str.to_owned(), uid.clone(), None, deps.env.now_ms);
        Ok(PeopleForAKey {
            questions: outdated.users.iter().map(q).collect(),
            leaves_some: outdated.users.len() < everybody,
            refresh: RecipientRefreshStep::new(outdated),
        })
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
        Err(SyncError::people_unread(StringMap::from_pairs(missing)))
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
        if matches!(err, SyncError::SessionActorChanged(_)) || err.is_step_http_yield() {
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
        self.tried
            .extend(kept.folders.iter().map(|f| f.container_id.clone()));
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
