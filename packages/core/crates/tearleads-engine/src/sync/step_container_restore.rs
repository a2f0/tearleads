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

use super::container_restore_answer::answer_about;
use super::containers_fence::listed_container;
use super::containers_restore::{
    RestorationVerdict, groups_on_path, judge_listed_container, show_restored_container,
};
use crate::sync::SyncError;
use crate::sync::containers_types::ParentLaneCrawlOutcome;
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
    ReadGroups {
        folder: Box<VerifiedFolder>,
        read: Box<RecipientRefreshStep>,
    },
}

struct AskedFolder {
    owed: ContainerRestoration,
    /// It starts before the query is sent, so it notices what other operations
    /// commit while the answer is on its way.
    read: FetchVerifiedProjectionStep,
}

struct VerifiedFolder {
    owed: ContainerRestoration,
    projection: Value,
}

/// Why a folder stays owed.
#[derive(Debug, Clone)]
struct Failure {
    why: String,
    /// Not for what may pass by itself.
    uses_try: bool,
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
    /// The groups whose current state this run has read.
    current_groups: BTreeSet<String>,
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
            current_groups: BTreeSet::new(),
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
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<ContainerRestorationOutcome>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, RestorationPhase::Next) {
                RestorationPhase::Start => {
                    let batch = self.load_owed(deps)?;
                    if let Some(request) = self.ask_for_folders(deps, batch)? {
                        return Ok(SyncStepProgress::NeedHttp(request));
                    }
                }
                RestorationPhase::AwaitFolders(asked) => {
                    let raw = require_incoming_response(incoming.take(), "container_restorations")?;
                    self.take_answer(deps, asked, raw)?;
                }
                RestorationPhase::Next => {
                    let Some((folder, answer)) = self.answered.next() else {
                        return Ok(SyncStepProgress::Done(self.take_outcome()));
                    };
                    incoming = Some(Ok(answer));
                    self.phase = RestorationPhase::Verify(Box::new(folder));
                }
                RestorationPhase::Verify(mut folder) => {
                    match folder
                        .read
                        .step(deps, incoming.take(), &mut self.warmed_users)
                    {
                        // Another operation overtook the answer. One run asks for
                        // folders once, whatever the server answers.
                        Ok(SyncStepProgress::NeedHttp(request))
                            if request.url.ends_with(FOLDER_QUERY) =>
                        {
                            let err = SyncError::protocol("the folder has to be read again");
                            self.fail(deps, &folder.owed, &err)?;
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
                RestorationPhase::ReadGroups { folder, mut read } => {
                    match read.step(deps, incoming.take()) {
                        Ok(SyncStepProgress::NeedHttp(request)) => {
                            if let Some(failure) = self.known_failure(&request) {
                                self.leave_owed(deps, &folder.owed, failure)?;
                            } else {
                                self.phase = RestorationPhase::ReadGroups { folder, read };
                                return Ok(SyncStepProgress::NeedHttp(request));
                            }
                        }
                        Ok(SyncStepProgress::Done(())) => {
                            let groups = groups_on_path(&folder.projection).into_iter();
                            self.current_groups
                                .extend(groups.map(|group| group.head.principal_id));
                            self.judge(deps, *folder)?;
                        }
                        Err(err) => self.fail(deps, &folder.owed, &err)?,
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

    /// The one query of a run. It names no held bundles, so each part of the
    /// answer is complete.
    fn ask_for_folders<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        batch: Vec<ContainerRestoration>,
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
            asked.push(AskedFolder { owed, read });
        }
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
        let failure = Failure {
            why: err.to_string(),
            uses_try: !err.is_transient_failure(),
        };
        // Any other error is about this folder, and not about the last answer.
        let is_answer = !failure.uses_try || matches!(err, SyncError::HttpStatus { .. });
        if is_answer && let Some(subject) = self.asking.take() {
            let _ = self.unread.insert(subject, failure.clone());
            // A signer whose keys did not arrive is not known, or the next folder
            // would look as if nobody had signed it.
            self.warmed_users.clear();
        }
        self.leave_owed(deps, owed, failure)
    }

    fn leave_owed<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        owed: &ContainerRestoration,
        failure: Failure,
    ) -> Result<(), SyncError> {
        if failure.uses_try {
            count_container_restoration_try(deps.storage, owed)?;
            self.note(RestorationResult::TurnedDown);
        }
        self.outcome.retry = Some(failure.why);
        Ok(())
    }

    fn judge<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        folder: VerifiedFolder,
    ) -> Result<(), SyncError> {
        let VerifiedFolder { owed, projection } = folder;
        let listed = listed_container(&owed)?;
        let contradiction = match judge_listed_container(deps.exec, listed, &projection) {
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
            Ok(RestorationVerdict::NoAccess) => {
                // A group cited by the folder may have taken the user in since.
                let mut groups = groups_on_path(&projection);
                groups.retain(|group| !self.current_groups.contains(&group.head.principal_id));
                if groups.is_empty() {
                    self.note(RestorationResult::TurnedDown);
                    let _ = settle_container_restoration(deps.storage, &owed)?;
                } else {
                    let outdated = OutdatedRecipients {
                        users: Vec::new(),
                        groups,
                    };
                    self.phase = RestorationPhase::ReadGroups {
                        folder: Box::new(VerifiedFolder { owed, projection }),
                        read: Box::new(RecipientRefreshStep::new(outdated)),
                    };
                }
                return Ok(());
            }
            Ok(RestorationVerdict::Contradicted(why)) => why.to_owned(),
            Err(err) => err.to_string(),
        };
        // The folder may have moved, and its next listing says so.
        count_container_restoration_try(deps.storage, &owed)?;
        self.note(RestorationResult::TurnedDown);
        self.outcome.retry = Some(contradiction);
        Ok(())
    }

    fn note(&mut self, result: RestorationResult) {
        self.outcome.result = self.outcome.result.max(result);
    }
}

/// What a request to `url` reads, whichever page or earlier key of it.
fn subject_of(url: &str) -> &str {
    let path = url.split_once('?').map_or(url, |(path, _)| path);
    path.trim_end_matches("/member-envelopes")
}
