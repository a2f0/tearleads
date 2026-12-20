//! Reads the signed state of removed folders that a listing has named again
//! (`ContainerTombstoneRecovery.tla`).
//!
//! A listing is unsigned, and the server's mark for a returned folder is missing
//! exactly when access really came back. So neither lifts a fence: this step
//! reads the folder, verifies it like every other read, and shows it only if the
//! state gives the user access.

use std::collections::{BTreeSet, VecDeque};
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::container_restorations::{
    ContainerRestoration, count_container_restoration_try, list_owed_container_restorations,
    settle_container_restoration,
};

use super::containers_fence::listed_container;
use super::containers_restore::{
    RestorationVerdict, groups_on_path, judge_listed_container, show_restored_container,
};
use crate::sync::SyncError;
use crate::sync::containers_types::ParentLaneCrawlOutcome;
use crate::sync::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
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

/// Whose answer an error is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LastAnswer {
    /// The folder query was answered, so the error is about one folder.
    Folder,
    /// The folder query itself failed, for every folder in it.
    FolderQueryFailed,
    /// A device chain or a group policy that a folder needs.
    Other,
}

enum RestorationPhase {
    Start,
    Next,
    ReadFolders {
        batch: Vec<ContainerRestoration>,
        read: Box<FetchVerifiedProjectionStep>,
    },
    ReadGroups {
        folder: Box<VerifiedFolder>,
        read: Box<RecipientRefreshStep>,
    },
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
    batches: VecDeque<Vec<ContainerRestoration>>,
    verified: VecDeque<VerifiedFolder>,
    warmed_users: BTreeSet<String>,
    asked_for_folders: bool,
    outcome: ContainerRestorationOutcome,
}

impl fmt::Debug for ContainerRestorationStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerRestorationStep")
            .field("batches", &self.batches.len())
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
            batches: VecDeque::new(),
            verified: VecDeque::new(),
            warmed_users: BTreeSet::new(),
            asked_for_folders: false,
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
        let last_answer = self.classify_answer(incoming.as_ref());
        loop {
            match std::mem::replace(&mut self.phase, RestorationPhase::Next) {
                RestorationPhase::Start => self.load_owed(deps)?,
                RestorationPhase::Next => {
                    if let Some(folder) = self.verified.pop_front() {
                        self.judge(deps, folder, false)?;
                    } else if let Some(batch) = self.batches.pop_front() {
                        self.read_folders(deps, batch);
                    } else {
                        return Ok(SyncStepProgress::Done(self.take_outcome()));
                    }
                }
                RestorationPhase::ReadFolders { batch, mut read } => {
                    match read.step(deps, incoming.take(), &mut self.warmed_users) {
                        Ok(SyncStepProgress::NeedHttp(request)) => {
                            self.asked_for_folders = request.url.ends_with(FOLDER_QUERY);
                            self.phase = RestorationPhase::ReadFolders { batch, read };
                            return Ok(SyncStepProgress::NeedHttp(request));
                        }
                        Ok(SyncStepProgress::Done(projection)) => {
                            self.accept_folders(deps, batch, projection);
                        }
                        Err(err) => self.refuse_folders(deps, batch, last_answer, &err)?,
                    }
                }
                RestorationPhase::ReadGroups { folder, mut read } => {
                    match read.step(deps, incoming.take()) {
                        Ok(SyncStepProgress::NeedHttp(request)) => {
                            self.asked_for_folders = false;
                            self.phase = RestorationPhase::ReadGroups { folder, read };
                            return Ok(SyncStepProgress::NeedHttp(request));
                        }
                        Ok(SyncStepProgress::Done(())) => self.judge(deps, *folder, true)?,
                        Err(err) => {
                            self.refuse_folders(deps, vec![folder.owed], LastAnswer::Other, &err)?;
                        }
                    }
                }
            }
        }
    }

    fn classify_answer(&self, incoming: Option<&Result<HttpResponse, PortError>>) -> LastAnswer {
        if !self.asked_for_folders {
            return LastAnswer::Other;
        }
        match incoming {
            Some(Ok(answer)) if (200..300).contains(&answer.status) && answer.status != 202 => {
                LastAnswer::Folder
            }
            _ => LastAnswer::FolderQueryFailed,
        }
    }

    fn load_owed<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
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
        if !batch.is_empty() {
            self.batches.push_back(batch);
        }
        Ok(())
    }

    fn read_folders<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        batch: Vec<ContainerRestoration>,
    ) {
        let mut ids: Vec<String> = batch.iter().map(|owed| owed.container_id.clone()).collect();
        for id in &ids {
            // What was read before the removal says nothing about the time after it.
            deps.exec.remove_verified_container_projection(id);
        }
        if ids.is_empty() {
            return;
        }
        let first = ids.remove(0);
        self.phase = RestorationPhase::ReadFolders {
            batch,
            read: Box::new(FetchVerifiedProjectionStep::container_batch(first, ids)),
        };
    }

    /// Takes what a query verified. A folder that it left out is read alone, so
    /// its own refusal is known.
    fn accept_folders<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        batch: Vec<ContainerRestoration>,
        first: Value,
    ) {
        let mut first = Some(first);
        for owed in batch {
            let projection = first.take().or_else(|| {
                deps.exec
                    .cached_verified_container_projection(&owed.container_id)
                    .cloned()
            });
            match projection {
                Some(projection) => self.verified.push_back(VerifiedFolder { owed, projection }),
                None => self.batches.push_back(vec![owed]),
            }
        }
    }

    /// Decides what the failed read of `batch` means for its folders.
    fn refuse_folders<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        batch: Vec<ContainerRestoration>,
        answer: LastAnswer,
        err: &SyncError,
    ) -> Result<(), SyncError> {
        let is_temporary = err.is_transient_failure();
        let concerns_all = answer == LastAnswer::FolderQueryFailed;
        // What one folder needs may fail without the others, which go on alone.
        if !concerns_all && batch.len() > 1 {
            self.batches
                .extend(batch.into_iter().map(|owed| vec![owed]));
            return Ok(());
        }
        let is_refused = answer == LastAnswer::Folder
            && matches!(
                err,
                SyncError::HttpStatus {
                    status: 403 | 404,
                    ..
                }
            );
        for owed in &batch {
            if is_refused {
                let _ = settle_container_restoration(deps.storage, owed)?;
            } else if !is_temporary {
                count_container_restoration_try(deps.storage, owed)?;
            }
        }
        if is_refused || !is_temporary {
            self.note(RestorationResult::TurnedDown);
        }
        if !is_refused {
            self.outcome.retry = Some(err.to_string());
        }
        if concerns_all {
            self.batches.clear();
        }
        Ok(())
    }

    fn judge<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        folder: VerifiedFolder,
        groups_are_current: bool,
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
                let groups = if groups_are_current {
                    Vec::new()
                } else {
                    groups_on_path(&projection)
                };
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
