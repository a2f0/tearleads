//! Resumable read of one page of policy history for display.
//!
//! A principal's own versions come from its verified history. An organization's
//! versions also change its groups, which only the signed directory of each
//! version records: the read fetches the page's directories, binds each to the
//! version that signed it, and looks the group heads they name up in the groups'
//! own verified histories.
//!
//! The newest page leaves out what the server gives no answer about. A history
//! that fails verification always ends the read with the refusal.

use std::collections::{BTreeMap, VecDeque};

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;

use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_bundle::try_load_cached_principal_history;
use super::policy_history_catch_up::{
    CaughtUpHistoryRead, Reach, contains_head, false_group_policy, newer_checkpoint,
};
use super::policy_history_directory::{GroupHistoryReadStep, founder_of, is_false_policy};
use super::policy_history_org::{
    OrganizationGroupHeadDiff, PolicyHistorySource as HistoryGrant,
    organization_policy_history_path, parse_organization_policy_history_page,
};
use super::policy_history_page::{EntriesByHash, PageDirectories, PageWindow, encode_unavailable};
use super::policy_history_proof::load_verified_principal_history_entry;
use super::policy_history_step::{PolicyHistoryRead, PolicyHistorySource};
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
    directories: PageDirectories,
    /// Entries of the group versions the page compares.
    states: EntriesByHash,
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
    Groups(Box<GroupReads>, Box<CaughtUpHistoryRead>),
}

/// Reads one page of a principal's policy history.
pub struct PolicyHistoryPageReadStep {
    read: PolicyHistoryPageRead,
    /// How often sync has overtaken the read.
    restarts: u8,
    phase: Phase,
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
        }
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
            Phase::Groups(reads, _) => reads.window,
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
        let directories = window.bind_directories(&page)?;
        let mut reads = GroupReads {
            window,
            directories,
            states: BTreeMap::new(),
            authority: None,
            queue: VecDeque::new(),
        };
        let admins = reads.directories.admins.clone();
        let admin_group_id = admins.principal_id.clone();
        let founder = founder_of(storage, &page.organization_id)?;
        let held_admins = held_history(storage, &admin_group_id)?;
        if held_admins
            .as_ref()
            .is_some_and(|held| is_false_policy(held, &admins, &admin_group_id, founder.as_deref()))
        {
            return Err(false_group_policy(&page.organization_id, &admin_group_id));
        }
        for (group_id, needed) in needed_group_heads(&reads.directories) {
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
                    reads.states.extend(entries);
                    continue;
                }
            }
            if let Some(entries) = held_index_entries(storage, &needed) {
                reads.states.extend(entries);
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
                .encode_organization(Some((&reads.directories, &reads.states)))
                .map(VerifiedReadProgress::Done);
        };
        let head = &next.source.head;
        let source = PolicyHistorySource::Projection {
            grant: next.source.grant.clone(),
            known_current_state: None,
        };
        let read = PolicyHistoryRead {
            external_authority: reads.authority.clone(),
            expected_references: next.needed.clone(),
            ..self.read.history.about("group", &head.principal_id, source)
        };
        let step = CaughtUpHistoryRead::new(
            read,
            head.state_hash.clone(),
            if head.principal_id == reads.directories.admins.principal_id {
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
            HistoryRead::Organization(step) => step.step(storage, api_origin, now_iso, incoming)?,
            HistoryRead::Group(step) => match step.step(storage, api_origin, now_iso, incoming)? {
                Get(path) => Get(path),
                Done(group) => Done(group.summary),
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
                self.phase = Phase::Groups(reads, Box::new(step));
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
            Err(err) => return Err(err),
        };
        if summary.head.principal_id == reads.directories.admins.principal_id {
            reads.authority = Some(summary.external_authority());
        }
        if let Some(read) = reads.queue.pop_front() {
            let found = entries_of(summary, &read.needed).ok_or_else(|| {
                SyncError::protocol("group policy history lacks a version its directory names")
            })?;
            reads.states.extend(found);
        }
        self.next_group(storage, api_origin, now_iso, *reads)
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
            // The server keeps a deleted group's own history to itself, so asking
            // again would not help.
            Some(Err(SyncError::HttpStatus { status: 403, .. }))
                if matches!(phase, Phase::Groups(..)) =>
            {
                return self.without_answer(phase);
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
            Phase::Groups(reads, step) => {
                self.read_groups(storage, api_origin, now_iso, reads, *step, incoming)
            }
        }
    }
}

/// Whether the server gave no answer that a later try might not. An expired
/// session is one: the caller renews it and reads again.
const fn is_unanswered(err: &SyncError) -> bool {
    err.is_transient_failure() && !matches!(err, SyncError::HttpStatus { status: 401, .. })
}

/// Heads whose states the page compares, by group.
fn needed_group_heads(
    directories: &PageDirectories,
) -> tearleads_core::canonical::StringMap<Vec<PrincipalHeadRef>> {
    let mut needed: tearleads_core::canonical::StringMap<Vec<PrincipalHeadRef>> =
        tearleads_core::canonical::StringMap::new();
    let updated = |diff: &OrganizationGroupHeadDiff| {
        diff.updated
            .iter()
            .flat_map(|(previous, head)| [previous.clone(), head.clone()])
            .collect::<Vec<_>>()
    };
    for diff in &directories.changes {
        for head in diff.added.iter().cloned().chain(updated(diff)) {
            if let Some(heads) = needed.get_or_insert_default(&head.principal_id)
                && !heads.contains(&head)
            {
                heads.push(head);
            }
        }
    }
    needed
}

fn grant_for(sources: &[HistoryGrant], group_id: &str) -> Result<HistoryGrant, SyncError> {
    sources
        .iter()
        .find(|source| source.head.principal_id == group_id)
        .cloned()
        .ok_or_else(|| SyncError::protocol("organization policy history is missing a group"))
}

/// The newest verified history of a group that this device holds whole.
fn held_history<S: StoragePort + ?Sized>(
    storage: &mut S,
    group_id: &str,
) -> Result<Option<VerifiedPrincipalHistorySummary>, SyncError> {
    match get_current_principal_policy_bundle(storage, "group", group_id)? {
        Some(held) => {
            try_load_cached_principal_history(storage, "group", group_id, &held.state_hash)
        }
        None => Ok(None),
    }
}

/// Entries of `heads` from the verified-history index, if this device holds
/// them all. A history read through a grant leaves only its index, which may be
/// partial or damaged: whatever it cannot prove is read again.
fn held_index_entries<S: StoragePort + ?Sized>(
    storage: &mut S,
    heads: &[PrincipalHeadRef],
) -> Option<EntriesByHash> {
    let mut found = BTreeMap::new();
    for head in heads {
        let Ok(entry) = load_verified_principal_history_entry(storage, head, None, None) else {
            return None;
        };
        let _ = found.insert(head.state_hash.clone(), entry);
    }
    Some(found)
}

/// Entries of `heads` in `summary`, or `None` if it lacks one.
fn entries_of(
    summary: VerifiedPrincipalHistorySummary,
    heads: &[PrincipalHeadRef],
) -> Option<EntriesByHash> {
    let mut entries: EntriesByHash = tearleads_core::canonical::collect_btree_map(
        summary.entries.into_iter().filter_map(|entry| {
            let hash = entry.pointer("/state/stateHash")?.as_str()?.to_owned();
            Some((hash, entry))
        }),
    );
    let mut found = BTreeMap::new();
    for head in heads {
        let (hash, entry) = entries.remove_entry(&head.state_hash)?;
        let _ = found.insert(hash, entry);
    }
    Some(found)
}
