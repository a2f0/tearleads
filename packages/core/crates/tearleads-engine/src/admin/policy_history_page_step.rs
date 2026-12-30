//! Resumable read of one page of policy history for display.
//!
//! A principal's own versions come from its verified history. An organization's
//! versions also change its groups, which only the signed directory of each
//! version records: when all directories and cited group versions for the page
//! are already cached and cryptographically bound in SQLite, the page resolves
//! with zero HTTP; when a contiguous cached prefix has all its group heads held
//! locally, only the missing suffix directories are fetched via `afterVersion`;
//! otherwise the full page of directories is fetched and bound.
//!
//! The newest page leaves out what the server gives no answer about, and every
//! page the details of a deleted group whose history the server keeps to itself. A
//! history that fails verification always ends the read with the refusal.

use std::collections::VecDeque;

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, StoragePort};
use tearleads_core::transparency::TransparencyTrustManifest;

use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_catch_up::{CaughtUpHistoryRead, Reach};
use super::policy_history_directory::GroupHistoryReadStep;
use super::policy_history_org::{
    PolicyHistorySource as HistoryGrant, VerifiedOrganizationDirectoryPayload,
    organization_policy_history_path,
};
use super::policy_history_page::{PageGroups, PageWindow, encode_unavailable};
pub use super::policy_history_page_cache::is_org_policy_window_warm;
use super::policy_history_page_cache::{load_pinned_local_org_summary, resolve_local_page_groups};
use super::policy_history_page_held::{
    entries_of, load_cached_directory_prefix, longest_held_cached_directory_prefix,
    plan_directory_group_reads,
};
use super::policy_history_page_parallel::ParallelGroupReads;
pub use super::policy_history_step::{PolicyHistoryRead, PolicyHistorySource};
use super::policy_types::PrincipalHeadRef;
use crate::sync::SyncError;
use crate::sync::verified_read::{
    MAX_VERIFIED_READ_RESTARTS, VerifiedReadCall, VerifiedReadProgress, VerifiedReadStep,
    take_read_response,
};

/// Owned parameters of one [`PolicyHistoryPageReadStep`].
#[derive(Debug, Clone)]
pub struct PolicyHistoryPageRead {
    /// The principal's history, pinned to the head the page belongs to.
    pub history: PolicyHistoryRead,
    /// Version after the newest one wanted, or `None` for the newest page.
    pub before_version: Option<u64>,
}

/// A group's history still to fetch, and the heads the page needs from it.
pub(super) struct GroupRead {
    /// Newest head of the group that the page's directories name.
    pub(super) source: HistoryGrant,
    pub(super) needed: Vec<PrincipalHeadRef>,
}

/// Group histories behind an organization page.
pub(super) struct GroupReads {
    pub(super) window: PageWindow,
    pub(super) groups: PageGroups,
    /// Admins history that the other groups' states cite.
    pub(super) authority: Option<Value>,
    /// Histories still to fetch, with Admins first.
    pub(super) queue: VecDeque<GroupRead>,
}

/// The history that the page shows versions of.
pub(super) enum HistoryRead {
    Organization(Box<CaughtUpHistoryRead>),
    Group(Box<GroupHistoryReadStep>),
}

pub(super) enum Phase {
    Start,
    History(Box<HistoryRead>),
    AwaitDirectories {
        window: Box<PageWindow>,
        cached_prefix: Vec<VerifiedOrganizationDirectoryPayload>,
        after_version: Option<u64>,
    },
    Groups(Box<GroupReads>, Box<CaughtUpHistoryRead>, GroupRoute),
    ParallelGroups(Box<ParallelGroupReads>),
}

/// What the server was asked about a group.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum GroupRoute {
    /// The group's own policy, which is refused once the group is deleted.
    OwnPolicy,
    /// Anything else, such as the history up to a head that the page names.
    Other,
}

impl GroupRoute {
    pub(super) fn of(path: &str) -> Self {
        if path.starts_with("/principals/group/") {
            Self::OwnPolicy
        } else {
            Self::Other
        }
    }
}

/// Reads one page of a principal's policy history.
pub struct PolicyHistoryPageReadStep {
    pub(super) read: PolicyHistoryPageRead,
    pub(super) transparency_manifest: Option<TransparencyTrustManifest>,
    /// How often sync has overtaken the read.
    pub(super) restarts: u8,
    pub(super) phase: Phase,
    pub(super) unpinned_signers_only: bool,
    pub(super) next_parallel_slot_id: u64,
}

impl std::fmt::Debug for PolicyHistoryPageReadStep {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PolicyHistoryPageReadStep")
            .field("principal_id", &self.read.history.principal_id)
            .field("before_version", &self.read.before_version)
            .finish_non_exhaustive()
    }
}

type Progress = VerifiedReadProgress<Value>;

impl PolicyHistoryPageReadStep {
    /// Prepares a read of `read`.
    #[must_use]
    pub const fn new(read: PolicyHistoryPageRead) -> Self {
        Self {
            read,
            transparency_manifest: None,
            restarts: 0,
            phase: Phase::Start,
            unpinned_signers_only: false,
            next_parallel_slot_id: 1,
        }
    }

    /// Whether online transparency enforcement is configured for this page read.
    #[must_use]
    pub const fn has_transparency_manifest(&self) -> bool {
        self.transparency_manifest.is_some()
    }

    /// Whether the last refusal failed solely because signer identities are not pinned yet.
    #[must_use]
    pub const fn is_unpinned_signers_only(&self) -> bool {
        self.unpinned_signers_only
    }

    /// Where the page's history ends: the head it was asked for.
    fn pinned_hash(&self) -> Result<&str, SyncError> {
        match &self.read.history.source {
            PolicyHistorySource::Principal {
                pinned_state_hash: Some(hash),
                ..
            } => Ok(hash),
            _ => Err(SyncError::protocol("policy history page names no head")),
        }
    }

    pub(super) fn history(&self) -> Result<HistoryRead, SyncError> {
        let history = self.read.history.clone();
        let pinned = self.pinned_hash()?.to_owned();
        Ok(if history.principal_type == "group" {
            HistoryRead::Group(Box::new(
                GroupHistoryReadStep::new(history)
                    .with_transparency_manifest(self.transparency_manifest.clone()),
            ))
        } else {
            HistoryRead::Organization(Box::new(CaughtUpHistoryRead::new(
                history,
                pinned,
                Reach::Cited,
                self.transparency_manifest.clone(),
            )))
        })
    }

    /// Fast local org history hit when local verified history already matches
    /// the pinned state hash (even on non-admin devices without a policy bundle).
    pub(super) fn try_local_org_summary<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<Option<VerifiedPrincipalHistorySummary>, SyncError> {
        if self.read.history.principal_type != "organization" {
            return Ok(None);
        }
        let PolicyHistorySource::Principal {
            pinned_state_hash: Some(pin),
            stage_id: None,
        } = &self.read.history.source
        else {
            return Ok(None);
        };
        load_pinned_local_org_summary(storage, &self.read.history.organization_id, pin)
    }

    /// The page without what the server did not answer.
    pub(super) fn without_answer(&self, phase: Phase) -> Result<Progress, SyncError> {
        let window = match phase {
            Phase::AwaitDirectories { window, .. } => *window,
            Phase::Groups(reads, ..) => reads.window,
            Phase::ParallelGroups(parallel) => parallel.reads.window,
            Phase::Start | Phase::History(_) => {
                let history = &self.read.history;
                return Ok(VerifiedReadProgress::Done(encode_unavailable(
                    &history.principal_type,
                    &history.principal_id,
                )));
            }
        };
        window
            .encode_organization(None)
            .map(VerifiedReadProgress::Done)
    }

    /// Resolves an organization page from local cache (0 HTTP) when warm, asks
    /// for only the missing directory suffix via `afterVersion` when safe, or
    /// falls back to the full directory window.
    pub(super) fn on_principal<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        summary: &VerifiedPrincipalHistorySummary,
    ) -> Result<Progress, SyncError> {
        let window = PageWindow::new(summary, self.read.before_version)?;
        if summary.head.principal_type != "organization" {
            return window.encode().map(VerifiedReadProgress::Done);
        }
        let org_id = window.head.principal_id.clone();
        let state_hash = window.head.state_hash.clone();
        let cached = load_cached_directory_prefix(storage, &org_id, &window)?;
        if cached.is_complete {
            let directories = window.directories_from_bound(&cached.bound)?;
            let (groups, is_complete) = resolve_local_page_groups(storage, &org_id, directories)?;
            if is_complete {
                return window
                    .encode_organization(Some(&groups))
                    .map(VerifiedReadProgress::Done);
            }
        }
        let (cached_prefix, after_version) =
            longest_held_cached_directory_prefix(storage, &org_id, &window, &cached.bound)?;
        let path = organization_policy_history_path(
            &org_id,
            &state_hash,
            Some(window.before_version),
            after_version,
        );
        self.phase = Phase::AwaitDirectories {
            window: Box::new(window),
            cached_prefix,
            after_version,
        };
        Ok(VerifiedReadProgress::Get(path))
    }

    /// Finds the group versions that `body`'s directories name, locally if they
    /// are held, merging any cryptographically bound `cached_prefix`.
    pub(super) fn on_directories<S: StoragePort + ?Sized>(
        storage: &mut S,
        window: PageWindow,
        cached_prefix: &[VerifiedOrganizationDirectoryPayload],
        after_version: Option<u64>,
        body: &Value,
    ) -> Result<GroupReads, SyncError> {
        plan_directory_group_reads(storage, window, cached_prefix, after_version, body)
    }

    pub(super) fn build_group_step(
        &self,
        reads: &GroupReads,
        next: &GroupRead,
    ) -> CaughtUpHistoryRead {
        let head = &next.source.head;
        let source = PolicyHistorySource::Projection {
            grant: next.source.grant.clone(),
        };
        let read = PolicyHistoryRead {
            external_authority: reads.authority.clone(),
            expected_references: next.needed.clone(),
            ..self.read.history.about("group", &head.principal_id, source)
        };
        CaughtUpHistoryRead::new(
            read,
            head.state_hash.clone(),
            if reads.groups.is_admins(&head.principal_id) {
                Reach::Newest
            } else {
                Reach::Cited
            },
            self.transparency_manifest.clone(),
        )
    }

    /// Starts the next group history, or finishes the page.
    fn next_group<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        reads: GroupReads,
        call: VerifiedReadCall<'_>,
    ) -> Result<Progress, SyncError> {
        let Some(next) = reads.queue.front() else {
            return reads
                .window
                .encode_organization(Some(&reads.groups))
                .map(VerifiedReadProgress::Done);
        };
        let step = self.build_group_step(&reads, next);
        self.read_groups(
            storage,
            Box::new(reads),
            step,
            VerifiedReadCall {
                incoming: None,
                ..call
            },
        )
    }

    fn read_history<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        mut read: Box<HistoryRead>,
        call: VerifiedReadCall<'_>,
    ) -> Result<Progress, SyncError> {
        use VerifiedReadProgress::{Done, Get};
        let progress = match read.as_mut() {
            HistoryRead::Organization(step) => match step.step_with_tape(
                storage,
                call.api_origin,
                call.now_iso,
                call.incoming,
                call.tape,
            ) {
                Ok(progress) => progress,
                Err(err) => {
                    self.unpinned_signers_only = step.unpinned_signers_only();
                    return Err(err);
                }
            },
            HistoryRead::Group(step) => match step.step_with_tape(storage, call) {
                Ok(Get(path)) => Get(path),
                Ok(Done(group)) => Done(group.summary),
                Err(err) => {
                    self.unpinned_signers_only = step.unpinned_signers_only();
                    return Err(err);
                }
            },
        };
        match progress {
            Get(path) => {
                self.phase = Phase::History(read);
                Ok(Get(path))
            }
            Done(summary) => self.on_principal(storage, &summary),
        }
    }

    fn read_groups<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        mut reads: Box<GroupReads>,
        mut step: CaughtUpHistoryRead,
        mut call: VerifiedReadCall<'_>,
    ) -> Result<Progress, SyncError> {
        let summary = match step.step_with_tape(
            storage,
            call.api_origin,
            call.now_iso,
            call.incoming.take(),
            call.tape.as_deref_mut(),
        ) {
            Ok(VerifiedReadProgress::Get(path)) => {
                self.phase = Phase::Groups(reads, Box::new(step), GroupRoute::of(&path));
                return Ok(VerifiedReadProgress::Get(path));
            }
            Ok(VerifiedReadProgress::Done(summary)) => summary,
            Err(_)
                if self.restarts < MAX_VERIFIED_READ_RESTARTS && step.is_overtaken(storage)? =>
            {
                self.restarts += 1;
                self.phase = Phase::Start;
                return self.step_with_tape(storage, call);
            }
            Err(err) => {
                self.unpinned_signers_only = step.unpinned_signers_only();
                return Err(err);
            }
        };
        if reads.groups.is_admins(&summary.head.principal_id) {
            reads.authority = Some(summary.external_authority());
        }
        if let Some(read) = reads.queue.pop_front() {
            let found = entries_of(summary, &read.needed).ok_or_else(|| {
                SyncError::protocol("group policy history lacks a version its directory names")
            })?;
            reads.groups.states.extend(found);
        }
        self.next_group(storage, *reads, call)
    }
}

impl VerifiedReadStep for PolicyHistoryPageReadStep {
    type Output = Value;

    fn request_headers(&self) -> Vec<HttpHeader> {
        match &self.phase {
            Phase::History(read) => match read.as_ref() {
                HistoryRead::Organization(step) => step.request_headers(),
                HistoryRead::Group(step) => step.request_headers(),
            },
            Phase::Groups(_, step, _) => step.request_headers(),
            Phase::Start | Phase::AwaitDirectories { .. } | Phase::ParallelGroups(_) => Vec::new(),
        }
    }

    fn manages_own_savepoint(&self) -> bool {
        self.transparency_manifest.is_some()
    }

    fn step_with_tape<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        mut call: VerifiedReadCall<'_>,
    ) -> Result<Progress, SyncError> {
        let phase = std::mem::replace(&mut self.phase, Phase::Start);
        call.incoming = match call.incoming {
            // An older page fails instead, so that it can be asked for again.
            Some(Err(err)) if is_unanswered(&err) => {
                return match self.read.before_version {
                    None => self.without_answer(phase),
                    Some(_) => Err(err),
                };
            }
            answered => answered,
        };
        match phase {
            Phase::Start => {
                if let Some(summary) = self.try_local_org_summary(storage)? {
                    return self.on_principal(storage, &summary);
                }
                let read = Box::new(self.history()?);
                self.read_history(
                    storage,
                    read,
                    VerifiedReadCall {
                        incoming: None,
                        ..call
                    },
                )
            }
            Phase::History(read) => self.read_history(storage, read, call),
            Phase::AwaitDirectories {
                window,
                cached_prefix,
                after_version,
            } => {
                let body = take_read_response(call.incoming.take())?;
                let reads =
                    Self::on_directories(storage, *window, &cached_prefix, after_version, &body)?;
                self.next_group(storage, reads, call)
            }
            // The server keeps a deleted group's own history to itself, so asking
            // again would not help.
            Phase::Groups(mut reads, _, route)
                if Self::is_front_group_deleted(&reads, call.incoming.as_ref(), route) =>
            {
                Self::leave_out_front_group(&mut reads);
                self.next_group(storage, *reads, call)
            }
            Phase::Groups(reads, step, _) => self.read_groups(storage, reads, *step, call),
            Phase::ParallelGroups(_) => Err(SyncError::protocol(
                "policy history page read is in parallel group mode",
            )),
        }
    }
}

/// Whether the server gave no answer that a later try might not. An expired
/// session is one: the caller renews it and reads again.
pub(super) const fn is_unanswered(err: &SyncError) -> bool {
    err.is_transient_failure() && !matches!(err, SyncError::HttpStatus(http) if http.status == 401)
}
