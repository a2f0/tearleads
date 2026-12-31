//! Reads the signed state of removed folders that a listing has named again
//! (`ContainerTombstoneRecovery.tla`).
//!
//! A listing is unsigned, and the server's mark for a returned folder is missing
//! exactly when access really came back. So neither lifts a fence: this step
//! reads the folder, verifies it like every other read, and shows it only if the
//! state gives the user access.

use std::{fmt, vec};

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::container_restorations::{
    ContainerRestoration, count_container_restoration_try, list_owed_container_restorations,
    settle_container_restoration,
};
use tearleads_core::canonical::{StringMap, StringSet};

use super::container_restore_answer::{
    Asked, Failure, FailureKind, Queried, SharedReads, answer_about, is_local_database_error,
};
pub use super::container_restore_answer::{ContainerRestorationOutcome, RestorationResult};
use super::containers_fence::listed_container;
use super::containers_restore::{
    RestorationVerdict, groups_on_path, judge_listed_container, show_restored_container,
};
use crate::sync::SyncError;
use crate::sync::crawl::places::restore_parse::{
    parse_path_group_refs, parse_verified_restored_folder,
};
use crate::sync::runner::executor_principal_signers::ReferencedGroupTarget;
use crate::sync::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use crate::sync::step_recipient_refresh::{OutdatedRecipients, RecipientRefreshStep};

/// Folders that one run reads, which is what one projection query may name.
const MAX_FOLDERS_PER_RUN: usize = 32;

type AskedFolder = Asked<ContainerRestoration>;

enum RestorationPhase {
    Start,
    /// The query for these folders is on its way.
    AwaitFolders(Vec<AskedFolder>),
    /// The answer is there, and each folder is verified on its own.
    Next,
    Verify {
        folder: Box<AskedFolder>,
        /// Subject of the in-flight HTTP request for this folder, if any.
        asking: Option<String>,
    },
    ReadGroup {
        reading: Box<GroupRead>,
        /// Subject of the in-flight HTTP request for this group read, if any.
        asking: Option<String>,
    },
}

/// A group is read before the folder that cites it is judged.
struct GroupRead {
    group_id: String,
    folder: VerifiedFolder,
    read: RecipientRefreshStep,
}

struct VerifiedFolder {
    owed: ContainerRestoration,
    projection: Value,
}

/// Reads the folders that are owed a read and shows those the user can reach.
pub struct ContainerRestorationStep {
    paused_org_ids: StringSet,
    revalidation_revision: String,
    phase: RestorationPhase,
    /// Folders to verify, each with its own part of the answer.
    answered: vec::IntoIter<(AskedFolder, HttpResponse)>,
    reads: SharedReads,
    /// The groups that this run asked for, and whether it holds their current state
    /// now. The server refused the others.
    groups_read: StringMap<bool>,
    /// Folders to ask for once more.
    overtaken: Vec<ContainerRestoration>,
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
    pub fn new(paused_org_ids: StringSet, revalidation_revision: String) -> Self {
        Self {
            paused_org_ids,
            revalidation_revision,
            phase: RestorationPhase::Start,
            answered: Vec::new().into_iter(),
            reads: SharedReads::default(),
            groups_read: StringMap::new(),
            overtaken: Vec::new(),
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
        self.reads.resume(deps.exec.trust_commit_epoch());
        let progress = self.advance(deps, incoming);
        self.reads.leave(deps.exec.trust_commit_epoch());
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
                    let Some((mut folder, answer)) = self.answered.next() else {
                        let batch = std::mem::take(&mut self.overtaken);
                        if let Some(request) = self.ask_for_folders(deps, batch, true)? {
                            return Ok(SyncStepProgress::NeedHttp(request));
                        }
                        return Ok(SyncStepProgress::Done(self.take_outcome()));
                    };
                    let epoch = deps.exec.trust_commit_epoch();
                    folder
                        .read
                        .rollback
                        .judge_from(epoch, self.reads.is_overtaken);
                    incoming = Some(Ok(answer));
                    self.phase = RestorationPhase::Verify {
                        folder: Box::new(folder),
                        asking: None,
                    };
                }
                RestorationPhase::Verify { mut folder, asking } => {
                    match folder.step(deps, incoming.take(), &mut self.reads.warmed_users) {
                        Ok(SyncStepProgress::NeedHttp(request))
                            if Queried::Folders.is_asked_by(&request) =>
                        {
                            self.ask_again(deps, *folder)?;
                        }
                        Ok(SyncStepProgress::NeedHttp(request)) => {
                            match self.reads.check_request(&request) {
                                Err(failure) => self.leave_owed(deps, &folder.owed, failure)?,
                                Ok(subject) => {
                                    self.phase = RestorationPhase::Verify {
                                        folder,
                                        asking: Some(subject),
                                    };
                                    return Ok(SyncStepProgress::NeedHttp(request));
                                }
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
                        Err(err) if is_local_database_error(&err) => return Err(err),
                        Err(err) => self.fail(deps, &folder.owed, asking, &err)?,
                    }
                }
                RestorationPhase::ReadGroup { reading, asking } => {
                    if let Some(request) =
                        self.read_group(deps, reading, asking, incoming.take())?
                    {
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

    /// The query of a run, and the one for what was overtaken in it.
    fn ask_for_folders<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        batch: Vec<ContainerRestoration>,
        is_repeat: bool,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let batch = batch.into_iter();
        let batch = batch
            .map(|owed| (owed.container_id.clone(), owed))
            .collect();
        let query = self.reads.ask(deps, Queried::Folders, batch, is_repeat)?;
        Ok(query.map(|(request, asked)| {
            self.phase = RestorationPhase::AwaitFolders(asked);
            request
        }))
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
                    self.fail(deps, &folder.owed, None, &err)?;
                }
                return Ok(());
            }
        };
        let mut answered = Vec::new();
        for folder in asked {
            match answer_about(&answer, Queried::Folders, &folder.owed.container_id) {
                Ok(part) => answered.push((folder, part)),
                Err(SyncError::HttpStatus(http)) if matches!(http.status, 403 | 404) => {
                    self.note(RestorationResult::TurnedDown);
                    let _ = settle_container_restoration(deps.storage, &folder.owed)?;
                }
                Err(err) => self.fail(deps, &folder.owed, None, &err)?,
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
            return self.fail(deps, &folder.owed, None, &err);
        }
        if !folder.is_repeat {
            self.overtaken.push(folder.owed);
            return Ok(());
        }
        self.leave_owed(deps, &folder.owed, Failure::overtaken())
    }

    /// Notes that a folder could not be read or verified.
    fn fail<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        owed: &ContainerRestoration,
        asking: Option<String>,
        err: &SyncError,
    ) -> Result<(), SyncError> {
        let failure = self.reads.remember(asking, err);
        self.leave_owed(deps, owed, failure)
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
        asking: Option<String>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let failure = match reading.read.step(deps, incoming) {
            Ok(SyncStepProgress::NeedHttp(request)) => match self.reads.check_request(&request) {
                Err(failure) => Some(failure),
                Ok(subject) => {
                    self.phase = RestorationPhase::ReadGroup {
                        reading,
                        asking: Some(subject),
                    };
                    return Ok(Some(request));
                }
            },
            Ok(SyncStepProgress::Done(())) => None,
            Err(err) if is_local_database_error(&err) => return Err(err),
            Err(err) => Some(self.reads.remember(asking, &err)),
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
        let groups = groups_on_path(parse_path_group_refs(&folder.projection));
        let is_current = |group: &ReferencedGroupTarget| {
            let id = group.head.principal_id.as_str();
            self.groups_read.get(id).copied()
        };
        let is_refused = groups.iter().any(|group| is_current(group) == Some(false));
        if let Some(group) = groups.into_iter().find(|group| is_current(group).is_none()) {
            let group_id = group.head.principal_id.clone();
            let mut outdated = OutdatedRecipients::default();
            outdated.groups.push(group);
            self.phase = RestorationPhase::ReadGroup {
                reading: Box::new(GroupRead {
                    group_id,
                    folder,
                    read: RecipientRefreshStep::new(outdated),
                }),
                asking: None,
            };
            return Ok(());
        }
        let VerifiedFolder { owed, projection } = folder;
        let listed = listed_container(&owed)?;
        let verdict = parse_verified_restored_folder(&projection).and_then(|parsed| {
            judge_listed_container(deps.exec, listed, parsed, &self.groups_read)
        });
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
