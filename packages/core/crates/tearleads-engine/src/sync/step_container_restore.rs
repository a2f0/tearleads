//! Reads the signed state of removed folders that a listing has named again
//! (`ContainerTombstoneRecovery.tla`).
//!
//! A listing is unsigned, and the server's mark for a returned folder is missing
//! exactly when access really came back. So neither lifts a fence: this step
//! reads the folder, verifies it like every other read, and shows it only if the
//! state gives the user access.

use std::collections::BTreeSet;
use std::{fmt, vec};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::container_restorations::{
    ContainerRestoration, count_container_restoration_try, list_owed_container_restorations,
    settle_container_restoration,
};
use tearleads_core::canonical::StringMap;

use super::container_restore_answer::{Failure, FailureKind, answer_about, subject_of};
use super::containers_fence::listed_container;
use super::containers_restore::{
    RestorationVerdict, groups_on_path, judge_listed_container, show_restored_container,
};
use crate::sync::SyncError;
use crate::sync::containers_types::ParentLaneCrawlOutcome;
use crate::sync::executor_principal_signers::ReferencedGroupTarget;
use crate::sync::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use crate::sync::step_projection::FetchVerifiedProjectionStep;
use crate::sync::step_recipient_refresh::{OutdatedRecipients, RecipientRefreshStep};

/// Folders that one run reads, which is what one projection query may name.
const MAX_FOLDERS_PER_RUN: usize = 32;
const FOLDER_QUERY: &str = "/containers/writer-projections/query";

/// The best that the server's answers in one run came to.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
pub enum RestorationResult {
    /// It said nothing about any folder.
    #[default]
    Unanswered,
    /// It answered, and every such folder stays hidden.
    TurnedDown,
    /// A folder was shown.
    Shown,
}

/// What one run of [`ContainerRestorationStep`] did.
#[derive(Debug, Default)]
pub struct ContainerRestorationOutcome {
    /// What the folders shown owe next, as after a listing.
    pub listed: ParentLaneCrawlOutcome,
    /// What the answers came to.
    pub result: RestorationResult,
    /// Whether a folder waits for its organization's sync to resume.
    pub paused: bool,
    /// Whether more folders are waiting than one run reads.
    pub more_owed: bool,
    /// Why a folder has to be read again later, if one has to.
    pub retry: Option<String>,
}

enum RestorationPhase {
    Start,
    /// The query for these folders is on its way.
    AwaitFolders(Vec<AskedFolder>),
    /// The answer is there, and each folder is verified on its own.
    Next,
    Verify(Box<AskedFolder>),
    ReadGroup(Box<GroupRead>),
}

/// A group is read before the folder that cites it is judged.
struct GroupRead {
    group_id: String,
    folder: VerifiedFolder,
    read: RecipientRefreshStep,
}

struct AskedFolder {
    owed: ContainerRestoration,
    /// Whether another operation overtook the first answer in this run.
    is_repeat: bool,
    /// It starts before the query is sent, so it notices what other operations
    /// commit while the answer is on its way.
    read: FetchVerifiedProjectionStep,
}

struct VerifiedFolder {
    owed: ContainerRestoration,
    projection: Value,
}

/// Reads the folders that are owed a read and shows those the user can reach.
pub struct ContainerRestorationStep {
    paused_org_ids: BTreeSet<String>,
    revalidation_revision: String,
    phase: RestorationPhase,
    /// Folders to verify, each with its own part of the answer.
    answered: vec::IntoIter<(AskedFolder, HttpResponse)>,
    warmed_users: BTreeSet<String>,
    /// What the last request for a group or a signer reads.
    asking: Option<String>,
    /// What the server did not hand out in this run.
    unread: StringMap<Failure>,
    /// The groups that this run asked for, and whether it holds their current state
    /// now. The server refused the others.
    groups_read: StringMap<bool>,
    /// Folders to ask for once more.
    overtaken: Vec<ContainerRestoration>,
    /// The executor's trust epoch when the run last returned.
    left_at: u64,
    /// Whether another operation has committed something since the query was sent.
    is_overtaken: bool,
    outcome: ContainerRestorationOutcome,
}

impl fmt::Debug for ContainerRestorationStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerRestorationStep")
            .field("answered", &self.answered.len())
            .field("outcome", &self.outcome)
            .finish_non_exhaustive()
    }
}

impl ContainerRestorationStep {
    /// Leaves out the folders of `paused_org_ids`, which wait for the resume.
    #[must_use]
    pub fn new(paused_org_ids: BTreeSet<String>, revalidation_revision: String) -> Self {
        Self {
            paused_org_ids,
            revalidation_revision,
            phase: RestorationPhase::Start,
            answered: Vec::new().into_iter(),
            warmed_users: BTreeSet::new(),
            asking: None,
            unread: StringMap::new(),
            groups_read: StringMap::new(),
            overtaken: Vec::new(),
            left_at: 0,
            is_overtaken: false,
            outcome: ContainerRestorationOutcome::default(),
        }
    }

    /// What was done so far, for a host whose run was cut short.
    pub fn take_outcome(&mut self) -> ContainerRestorationOutcome {
        std::mem::take(&mut self.outcome)
    }

    /// Advances the reads to the next request.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the local database fails. A folder that cannot be
    /// read or verified stays owed and is named in the outcome instead.
    pub fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<ContainerRestorationOutcome>, SyncError> {
        self.is_overtaken |= deps.exec.trust_commit_epoch() != self.left_at;
        let progress = self.advance(deps, incoming);
        self.left_at = deps.exec.trust_commit_epoch();
        progress
    }

    fn advance<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<ContainerRestorationOutcome>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, RestorationPhase::Next) {
                RestorationPhase::Start => {
                    let batch = self.load_owed(deps)?;
                    if let Some(request) = self.ask_for_folders(deps, batch, false)? {
                        return Ok(SyncStepProgress::NeedHttp(request));
                    }
                }
                RestorationPhase::AwaitFolders(asked) => {
                    let raw = require_incoming_response(incoming.take(), "container_restorations")?;
                    self.take_answer(deps, asked, raw)?;
                }
                RestorationPhase::Next => {
                    self.asking = None;
                    let Some((mut folder, answer)) = self.answered.next() else {
                        let batch = std::mem::take(&mut self.overtaken);
                        if let Some(request) = self.ask_for_folders(deps, batch, true)? {
                            return Ok(SyncStepProgress::NeedHttp(request));
                        }
                        return Ok(SyncStepProgress::Done(self.take_outcome()));
                    };
                    let epoch = deps.exec.trust_commit_epoch();
                    folder.read.rollback.judge_from(epoch, self.is_overtaken);
                    incoming = Some(Ok(answer));
                    self.phase = RestorationPhase::Verify(Box::new(folder));
                }
                RestorationPhase::Verify(mut folder) => {
                    match folder
                        .read
                        .step(deps, incoming.take(), &mut self.warmed_users)
                    {
                        Ok(SyncStepProgress::NeedHttp(request))
                            if request.url.ends_with(FOLDER_QUERY) =>
                        {
                            self.ask_again(deps, *folder)?;
                        }
                        Ok(SyncStepProgress::NeedHttp(request)) => {
                            if let Some(failure) = self.known_failure(&request) {
                                self.leave_owed(deps, &folder.owed, failure)?;
                            } else {
                                self.phase = RestorationPhase::Verify(folder);
                                return Ok(SyncStepProgress::NeedHttp(request));
                            }
                        }
                        Ok(SyncStepProgress::Done(projection)) => {
                            let owed = folder.owed;
                            deps.exec.prime_verified_container_projection(
                                owed.container_id.clone(),
                                projection.clone(),
                            );
                            self.judge(deps, VerifiedFolder { owed, projection })?;
                        }
                        Err(err) => self.fail(deps, &folder.owed, &err)?,
                    }
                }
                RestorationPhase::ReadGroup(reading) => {
                    if let Some(request) = self.read_group(deps, reading, incoming.take())? {
                        return Ok(SyncStepProgress::NeedHttp(request));
                    }
                }
            }
        }
    }

    fn load_owed<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Vec<ContainerRestoration>, SyncError> {
        let mut batch = Vec::new();
        for owed in list_owed_container_restorations(deps.storage)? {
            let Ok(listed) = listed_container(&owed) else {
                let _ = settle_container_restoration(deps.storage, &owed)?;
                continue;
            };
            if self.paused_org_ids.contains(&listed.organization_id) {
                self.outcome.paused = true;
            } else if batch.len() < MAX_FOLDERS_PER_RUN {
                batch.push(owed);
            } else {
                self.outcome.more_owed = true;
            }
        }
        Ok(batch)
    }

    /// The query of a run, and the one for what was overtaken in it. It names no
    /// held bundles, so each part of the answer is complete.
    fn ask_for_folders<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        batch: Vec<ContainerRestoration>,
        is_repeat: bool,
    ) -> Result<Option<HttpRequest>, SyncError> {
        if batch.is_empty() {
            return Ok(None);
        }
        let ids: Vec<&str> = batch
            .iter()
            .map(|owed| owed.container_id.as_str())
            .collect();
        let body = json!({ "containerIds": ids });
        let request =
            deps.env
                .build_json_request(HttpMethod::Post, FOLDER_QUERY, Some(&body), true)?;
        let mut asked = Vec::with_capacity(batch.len());
        for owed in batch {
            // What was read before the removal says nothing about the time after it.
            deps.exec
                .remove_verified_container_projection(&owed.container_id);
            let mut read = FetchVerifiedProjectionStep::container(owed.container_id.clone());
            // The query above stands for the one that this starts with.
            let _ = read.step(deps, None, &mut self.warmed_users)?;
            asked.push(AskedFolder {
                owed,
                is_repeat,
                read,
            });
        }
        self.is_overtaken = false;
        self.phase = RestorationPhase::AwaitFolders(asked);
        Ok(Some(request))
    }

    fn take_answer<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        asked: Vec<AskedFolder>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
        let answer = match decode_step_json_response(raw) {
            Ok(answer) => answer,
            Err(err) => {
                // This is about the query. It refuses none of the folders.
                for folder in &asked {
                    self.fail(deps, &folder.owed, &err)?;
                }
                return Ok(());
            }
        };
        let mut answered = Vec::new();
        for folder in asked {
            match answer_about(&answer, &folder.owed.container_id) {
                Ok(part) => answered.push((folder, part)),
                Err(SyncError::HttpStatus {
                    status: 403 | 404, ..
                }) => {
                    self.note(RestorationResult::TurnedDown);
                    let _ = settle_container_restoration(deps.storage, &folder.owed)?;
                }
                Err(err) => self.fail(deps, &folder.owed, &err)?,
            }
        }
        self.answered = answered.into_iter();
        Ok(())
    }

    /// Asks for a folder once more if another operation overtook the answer. If
    /// that happens twice, the folder waits for the next run without losing a try.
    fn ask_again<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        folder: AskedFolder,
    ) -> Result<(), SyncError> {
        if !folder.read.rollback.was_overtaken() {
            let err = SyncError::protocol("the answer about the folder is incomplete");
            return self.fail(deps, &folder.owed, &err);
        }
        if !folder.is_repeat {
            self.overtaken.push(folder.owed);
            return Ok(());
        }
        let failure = Failure {
            why: "the folder changed twice while it was read".to_owned(),
            kind: FailureKind::Temporary,
        };
        self.leave_owed(deps, &folder.owed, failure)
    }

    /// The failure if this run could not read what `request` asks for. Each group
    /// and each signer is asked for once, however many folders need it.
    fn known_failure(&mut self, request: &HttpRequest) -> Option<Failure> {
        let subject = subject_of(&request.url);
        let failure = self.unread.get(subject).cloned();
        if failure.is_some() {
            self.warmed_users.clear();
        } else {
            self.asking = Some(subject.to_owned());
        }
        failure
    }

    /// Notes that a folder could not be read or verified.
    fn fail<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        owed: &ContainerRestoration,
        err: &SyncError,
    ) -> Result<(), SyncError> {
        let failure = self.remember(err);
        self.leave_owed(deps, owed, failure)
    }

    /// What `err` means, also for the next folder that needs the same answer.
    fn remember(&mut self, err: &SyncError) -> Failure {
        let failure = Failure::of(err);
        // Any other error is about this folder, and not about the last answer.
        let is_answer =
            failure.kind == FailureKind::Temporary || matches!(err, SyncError::HttpStatus { .. });
        if is_answer && let Some(subject) = self.asking.take() {
            let _ = self.unread.insert(subject, failure.clone());
            // A signer whose keys did not arrive is not known, or the next folder
            // would look as if nobody had signed it.
            self.warmed_users.clear();
        }
        failure
    }

    fn leave_owed<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        owed: &ContainerRestoration,
        failure: Failure,
    ) -> Result<(), SyncError> {
        if failure.kind != FailureKind::Temporary {
            count_container_restoration_try(deps.storage, owed)?;
            self.note(RestorationResult::TurnedDown);
        }
        self.outcome.retry = Some(failure.why);
        Ok(())
    }

    fn read_group<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut reading: Box<GroupRead>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let failure = match reading.read.step(deps, incoming) {
            Ok(SyncStepProgress::NeedHttp(request)) => {
                let known = self.known_failure(&request);
                if known.is_none() {
                    self.phase = RestorationPhase::ReadGroup(reading);
                    return Ok(Some(request));
                }
                known
            }
            Ok(SyncStepProgress::Done(())) => None,
            Err(err) => Some(self.remember(&err)),
        };
        let is_current = match failure {
            None => true,
            // Unsigned, so it takes away only what this group gives.
            Some(failure) if failure.kind == FailureKind::Refused => false,
            Some(failure) => {
                self.leave_owed(deps, &reading.folder.owed, failure)?;
                return Ok(None);
            }
        };
        let _ = self.groups_read.insert(reading.group_id, is_current);
        self.judge(deps, reading.folder)?;
        Ok(None)
    }

    fn judge<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        folder: VerifiedFolder,
    ) -> Result<(), SyncError> {
        let groups = groups_on_path(&folder.projection);
        let is_current = |group: &ReferencedGroupTarget| {
            let id = group.head.principal_id.as_str();
            self.groups_read.get(id).copied()
        };
        let is_refused = groups.iter().any(|group| is_current(group) == Some(false));
        if let Some(group) = groups.into_iter().find(|group| is_current(group).is_none()) {
            let group_id = group.head.principal_id.clone();
            let mut outdated = OutdatedRecipients::default();
            outdated.groups.push(group);
            self.phase = RestorationPhase::ReadGroup(Box::new(GroupRead {
                group_id,
                folder,
                read: RecipientRefreshStep::new(outdated),
            }));
            return Ok(());
        }
        let VerifiedFolder { owed, projection } = folder;
        let listed = listed_container(&owed)?;
        let verdict = judge_listed_container(deps.exec, listed, &projection, &self.groups_read);
        let why = match verdict {
            Ok(RestorationVerdict::Reachable(verified)) => {
                let is_shown = show_restored_container(
                    deps.storage,
                    &owed,
                    &verified,
                    &self.paused_org_ids,
                    &self.revalidation_revision,
                    deps.env.now_iso,
                    &mut self.outcome.listed,
                )?;
                if is_shown {
                    self.note(RestorationResult::Shown);
                }
                return Ok(());
            }
            // Only signed states settle the question.
            Ok(RestorationVerdict::NoAccess) if is_refused => {
                "the server refused a group of the folder".to_owned()
            }
            Ok(RestorationVerdict::NoAccess) => {
                self.note(RestorationResult::TurnedDown);
                let _ = settle_container_restoration(deps.storage, &owed)?;
                return Ok(());
            }
            Ok(RestorationVerdict::Contradicted(why)) => why.to_owned(),
            Err(err) => err.to_string(),
        };
        // The folder may have moved, and its next listing says so.
        let kind = FailureKind::Wrong;
        self.leave_owed(deps, &owed, Failure { why, kind })
    }

    fn note(&mut self, result: RestorationResult) {
        self.outcome.result = self.outcome.result.max(result);
    }
}
