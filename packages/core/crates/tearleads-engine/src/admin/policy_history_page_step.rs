//! Resumable read of one page of policy history for display.
//!
//! A principal's own versions come from its verified history. An organization's
//! versions also change its groups, which only the signed directory of each
//! version records: the read fetches the page's directories, binds each to the
//! version that signed it, and looks the group heads they name up in the groups'
//! own verified histories.
//!
//! The newest page leaves out what the server gives no answer about, and every
//! page the details of a deleted group whose history the server keeps to itself. A
//! history that fails verification always ends the read with the refusal.

use std::collections::{BTreeMap, VecDeque};

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringSet;

use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_catch_up::{
    CaughtUpHistoryRead, Reach, contains_head, false_group_policy, newer_checkpoint,
};
use super::policy_history_directory::{GroupHistoryReadStep, founder_of, is_false_policy};
use super::policy_history_org::{
    PolicyHistorySource as HistoryGrant, organization_policy_history_path,
    parse_organization_policy_history_page,
};
use super::policy_history_page::{PageGroups, PageWindow, encode_unavailable};
pub use super::policy_history_page_held::is_org_policy_window_warm;
use super::policy_history_page_held::{
    entries_of, held_history, held_index_entries, needed_group_heads,
    persist_verified_organization_directories,
};
pub use super::policy_history_step::{PolicyHistoryRead, PolicyHistorySource};
use super::policy_types::PrincipalHeadRef;
use crate::sync::SyncError;
use crate::sync::verified_read::{
    MAX_VERIFIED_READ_RESTARTS, VerifiedReadProgress, VerifiedReadStep, take_read_response,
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
struct GroupRead {
    /// Newest head of the group that the page's directories name.
    source: HistoryGrant,
    needed: Vec<PrincipalHeadRef>,
}

/// Group histories behind an organization page.
struct GroupReads {
    window: PageWindow,
    groups: PageGroups,
    /// Admins history that the other groups' states cite.
    authority: Option<Value>,
    /// Histories still to fetch, with Admins first.
    queue: VecDeque<GroupRead>,
}

/// The history that the page shows versions of.
enum HistoryRead {
    Organization(CaughtUpHistoryRead),
    Group(GroupHistoryReadStep),
}

enum Phase {
    Start,
    History(Box<HistoryRead>),
    AwaitDirectories(Box<PageWindow>),
    Groups(Box<GroupReads>, Box<CaughtUpHistoryRead>, GroupRoute),
}

/// What the server was asked about a group.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GroupRoute {
    /// The group's own policy, which is refused once the group is deleted.
    OwnPolicy,
    /// Anything else, such as the history up to a head that the page names.
    Other,
}

impl GroupRoute {
    fn of(path: &str) -> Self {
        if path.starts_with("/principals/group/") {
            Self::OwnPolicy
        } else {
            Self::Other
        }
    }
}

/// Reads one page of a principal's policy history.
pub struct PolicyHistoryPageReadStep {
    read: PolicyHistoryPageRead,
    /// How often sync has overtaken the read.
    restarts: u8,
    phase: Phase,
    unpinned_signers_only: bool,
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
            restarts: 0,
            phase: Phase::Start,
            unpinned_signers_only: false,
        }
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

    fn history(&self) -> Result<HistoryRead, SyncError> {
        let history = self.read.history.clone();
        let pinned = self.pinned_hash()?.to_owned();
        Ok(if history.principal_type == "group" {
            HistoryRead::Group(GroupHistoryReadStep::new(history))
        } else {
            HistoryRead::Organization(CaughtUpHistoryRead::new(history, pinned, Reach::Cited))
        })
    }

    /// The page without what the server did not answer.
    fn without_answer(&self, phase: Phase) -> Result<Progress, SyncError> {
        let window = match phase {
            Phase::AwaitDirectories(window) => *window,
            Phase::Groups(reads, ..) => reads.window,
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

    fn on_principal(
        &mut self,
        summary: &VerifiedPrincipalHistorySummary,
    ) -> Result<Progress, SyncError> {
        let window = PageWindow::new(summary, self.read.before_version)?;
        if summary.head.principal_type != "organization" {
            return window.encode().map(VerifiedReadProgress::Done);
        }
        let path = organization_policy_history_path(
            &window.head.principal_id,
            &window.head.state_hash,
            Some(window.before_version),
        );
        self.phase = Phase::AwaitDirectories(Box::new(window));
        Ok(VerifiedReadProgress::Get(path))
    }

    /// Finds the group versions that `body`'s directories name, locally if they
    /// are held.
    fn on_directories<S: StoragePort + ?Sized>(
        storage: &mut S,
        window: PageWindow,
        body: &Value,
    ) -> Result<GroupReads, SyncError> {
        let page = parse_organization_policy_history_page(
            body,
            &window.head.principal_id,
            &window.head.state_hash,
            Some(window.before_version),
        )?;
        let (directories, verified_payloads) =
            window.bind_directory_payloads(&page.organization_payloads)?;
        persist_verified_organization_directories(storage, &verified_payloads);
        let mut reads = GroupReads {
            window,
            groups: PageGroups {
                directories,
                states: BTreeMap::new(),
                unavailable: StringSet::new(),
            },
            authority: None,
            queue: VecDeque::new(),
        };
        let admins = reads.groups.directories.admins.clone();
        let admin_group_id = admins.principal_id.clone();
        let founder = founder_of(storage, &page.organization_id)?;
        let held_admins = held_history(storage, &admin_group_id)?;
        if held_admins
            .as_ref()
            .is_some_and(|held| is_false_policy(held, &admins, &admin_group_id, founder.as_deref()))
        {
            return Err(false_group_policy(&page.organization_id, &admin_group_id));
        }
        for (group_id, needed) in needed_group_heads(&reads.groups.directories) {
            let held = if group_id == admin_group_id {
                held_admins.clone()
            } else {
                held_history(storage, &group_id)?
            };
            if let Some(held) = held {
                if needed
                    .iter()
                    .any(|head| is_false_policy(&held, head, &admin_group_id, founder.as_deref()))
                {
                    return Err(false_group_policy(&page.organization_id, &group_id));
                }
                if let Some(entries) = entries_of(held, &needed) {
                    reads.groups.states.extend(entries);
                    continue;
                }
            }
            if let Some(entries) = held_index_entries(storage, &needed) {
                reads.groups.states.extend(entries);
                continue;
            }
            reads.queue.push_back(GroupRead {
                source: grant_for(&page.group_sources, &group_id)?,
                needed,
            });
        }
        let is_admins = |read: &GroupRead| read.source.head.principal_id == admin_group_id;
        if let Some(index) = reads.queue.iter().position(is_admins) {
            if let Some(admins) = reads.queue.remove(index) {
                reads.queue.push_front(admins);
            }
        } else if !reads.queue.is_empty() {
            let source = grant_for(&page.group_sources, &admin_group_id)?;
            let newest = newer_checkpoint(storage, "group", &admin_group_id, source.head.version)?;
            let newest = newest.as_ref().unwrap_or(&source.head.state_hash);
            match held_admins {
                Some(held)
                    if contains_head(&held, newest) && contains_head(&held, &admins.state_hash) =>
                {
                    reads.authority = Some(held.external_authority());
                }
                _ => reads.queue.push_front(GroupRead {
                    source,
                    // The server lists `source`, and only the directory is signed.
                    needed: vec![admins],
                }),
            }
        }
        Ok(reads)
    }

    /// Starts the next group history, or finishes the page.
    fn next_group<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        reads: GroupReads,
    ) -> Result<Progress, SyncError> {
        let Some(next) = reads.queue.front() else {
            return reads
                .window
                .encode_organization(Some(&reads.groups))
                .map(VerifiedReadProgress::Done);
        };
        let head = &next.source.head;
        let source = PolicyHistorySource::Projection {
            grant: next.source.grant.clone(),
        };
        let read = PolicyHistoryRead {
            external_authority: reads.authority.clone(),
            expected_references: next.needed.clone(),
            ..self.read.history.about("group", &head.principal_id, source)
        };
        let step = CaughtUpHistoryRead::new(
            read,
            head.state_hash.clone(),
            if reads.groups.is_admins(&head.principal_id) {
                Reach::Newest
            } else {
                Reach::Cited
            },
        );
        self.read_groups(storage, api_origin, now_iso, Box::new(reads), step, None)
    }

    fn read_history<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        mut read: Box<HistoryRead>,
        incoming: Option<Result<Value, SyncError>>,
    ) -> Result<Progress, SyncError> {
        use VerifiedReadProgress::{Done, Get};
        let progress = match read.as_mut() {
            HistoryRead::Organization(step) => {
                match step.step(storage, api_origin, now_iso, incoming) {
                    Ok(progress) => progress,
                    Err(err) => {
                        self.unpinned_signers_only = step.unpinned_signers_only();
                        return Err(err);
                    }
                }
            }
            HistoryRead::Group(step) => match step.step(storage, api_origin, now_iso, incoming) {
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
            Done(summary) => self.on_principal(&summary),
        }
    }

    fn read_groups<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        mut reads: Box<GroupReads>,
        mut step: CaughtUpHistoryRead,
        incoming: Option<Result<Value, SyncError>>,
    ) -> Result<Progress, SyncError> {
        let summary = match step.step(storage, api_origin, now_iso, incoming) {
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
                return self.step(storage, api_origin, now_iso, None);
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
        self.next_group(storage, api_origin, now_iso, *reads)
    }
}

impl GroupReads {
    /// Whether `answer` to `route` says that the group being read was deleted: a
    /// 403 that names no other reason. Admins and Members are never deleted, so
    /// there it says that the reader has lost access.
    fn is_deleted_by(&self, answer: Option<&Result<Value, SyncError>>, route: GroupRoute) -> bool {
        let refused = matches!(
            answer,
            Some(Err(SyncError::HttpStatus(http))) if http.status == 403 && http.code.is_none()
        );
        refused
            && route == GroupRoute::OwnPolicy
            && self
                .queue
                .front()
                .is_some_and(|read| !self.groups.is_built_in(&read.source.head.principal_id))
    }

    /// Goes on without the group being read.
    fn leave_out_group(&mut self) {
        if let Some(read) = self.queue.pop_front() {
            let _ = self
                .groups
                .unavailable
                .insert(read.source.head.principal_id);
        }
    }
}

impl VerifiedReadStep for PolicyHistoryPageReadStep {
    type Output = Value;

    fn step<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        incoming: Option<Result<Value, SyncError>>,
    ) -> Result<Progress, SyncError> {
        let phase = std::mem::replace(&mut self.phase, Phase::Start);
        let incoming = match incoming {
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
                let read = Box::new(self.history()?);
                self.read_history(storage, api_origin, now_iso, read, None)
            }
            Phase::History(read) => self.read_history(storage, api_origin, now_iso, read, incoming),
            Phase::AwaitDirectories(window) => {
                let body = take_read_response(incoming)?;
                let reads = Self::on_directories(storage, *window, &body)?;
                self.next_group(storage, api_origin, now_iso, reads)
            }
            // The server keeps a deleted group's own history to itself, so asking
            // again would not help.
            Phase::Groups(mut reads, _, route) if reads.is_deleted_by(incoming.as_ref(), route) => {
                reads.leave_out_group();
                self.next_group(storage, api_origin, now_iso, *reads)
            }
            Phase::Groups(reads, step, _) => {
                self.read_groups(storage, api_origin, now_iso, reads, *step, incoming)
            }
        }
    }
}

/// Whether the server gave no answer that a later try might not. An expired
/// session is one: the caller renews it and reads again.
const fn is_unanswered(err: &SyncError) -> bool {
    err.is_transient_failure() && !matches!(err, SyncError::HttpStatus(http) if http.status == 401)
}

fn grant_for(sources: &[HistoryGrant], group_id: &str) -> Result<HistoryGrant, SyncError> {
    sources
        .iter()
        .find(|source| source.head.principal_id == group_id)
        .cloned()
        .ok_or_else(|| SyncError::protocol("organization policy history is missing a group"))
}
