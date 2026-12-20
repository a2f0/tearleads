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
use super::policy_history_catch_up::{CaughtUpHistoryRead, Reach, contains_head, newer_checkpoint};
use super::policy_history_org::{
    OrganizationGroupHeadDiff, PolicyHistorySource as HistoryGrant,
    organization_policy_history_path, parse_organization_policy_history_page,
};
use super::policy_history_page::{EntriesByHash, PageDirectories, PageWindow, encode_unavailable};
use super::policy_history_proof::load_verified_principal_history_entry;
use super::policy_history_step::{PolicyHistoryRead, PolicyHistorySource};
use super::policy_types::PrincipalHeadRef;
use crate::sync::SyncError;
use crate::sync::verified_read::{VerifiedReadProgress, VerifiedReadStep, take_read_response};

/// A head of the group whose members may sign for a principal.
#[derive(Debug, Clone)]
pub struct PolicyAuthorityHead {
    /// The Admins group.
    pub group_id: String,
    /// State hash of its newest known state.
    pub state_hash: String,
}

/// Owned parameters of one [`PolicyHistoryPageReadStep`].
#[derive(Debug, Clone)]
pub struct PolicyHistoryPageRead {
    /// The principal's history, pinned to the head the page belongs to.
    pub history: PolicyHistoryRead,
    /// Admins, if the principal's states cite them. Their history is read first.
    pub authority: Option<PolicyAuthorityHead>,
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

/// Whose history is being read before the page's versions are known.
#[derive(Debug, Clone, Copy)]
enum HistoryOf {
    /// Admins, whom the principal's states cite.
    Authority,
    Principal,
}

enum Phase {
    Start,
    History(HistoryOf, Box<CaughtUpHistoryRead>),
    AwaitDirectories(Box<PageWindow>),
    Groups(Box<GroupReads>, Box<CaughtUpHistoryRead>),
}

/// Reads one page of a principal's policy history.
pub struct PolicyHistoryPageReadStep {
    read: PolicyHistoryPageRead,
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
            phase: Phase::Start,
        }
    }

    /// Parameters for one of the organization's groups with the page's signers.
    fn group_read(&self, group_id: &str, source: PolicyHistorySource) -> PolicyHistoryRead {
        let history = &self.read.history;
        PolicyHistoryRead {
            organization_id: history.organization_id.clone(),
            principal_type: "group".to_owned(),
            principal_id: group_id.to_owned(),
            source,
            signers: history.signers.clone(),
            external_authority: None,
            expected_references: Vec::new(),
            now_epoch_ms: history.now_epoch_ms,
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

    /// The first history to read. One that is held whole needs no Admins.
    fn first_history<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<(HistoryOf, CaughtUpHistoryRead), SyncError> {
        let history = &self.read.history;
        let pinned = self.pinned_hash()?;
        if let Some(admins) = &self.read.authority
            && try_load_cached_principal_history(
                storage,
                &history.principal_type,
                &history.principal_id,
                pinned,
            )?
            .is_none()
        {
            let source = PolicyHistorySource::Principal {
                pinned_state_hash: Some(admins.state_hash.clone()),
                stage_id: None,
            };
            let read = self.group_read(&admins.group_id, source);
            let step = CaughtUpHistoryRead::new(read, admins.state_hash.clone(), Reach::Newest);
            return Ok((HistoryOf::Authority, step));
        }
        let step = CaughtUpHistoryRead::new(history.clone(), pinned.to_owned(), Reach::Cited);
        Ok((HistoryOf::Principal, step))
    }

    /// The page without what the server did not answer.
    fn without_answer(&self, phase: Phase) -> Result<Progress, SyncError> {
        let window = match phase {
            Phase::AwaitDirectories(window) => *window,
            Phase::Groups(reads, _) => reads.window,
            Phase::Start | Phase::History(..) => {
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
        for (group_id, needed) in needed_group_heads(&reads.directories) {
            if let Some(held) = held_entries(storage, &needed)? {
                reads.states.extend(held);
                continue;
            }
            reads.queue.push_back(GroupRead {
                source: grant_for(&page.group_sources, &group_id)?,
                needed,
            });
        }
        let admin_group_id = reads.directories.admin_group_id.clone();
        let is_admins = |read: &GroupRead| read.source.head.principal_id == admin_group_id;
        if let Some(index) = reads.queue.iter().position(is_admins) {
            if let Some(admins) = reads.queue.remove(index) {
                reads.queue.push_front(admins);
            }
        } else if !reads.queue.is_empty() {
            let source = grant_for(&page.group_sources, &admin_group_id)?;
            let held = held_history(storage, &admin_group_id)?;
            let newest = newer_checkpoint(storage, "group", &admin_group_id, source.head.version)?;
            let newest = newest.as_ref().unwrap_or(&source.head.state_hash);
            match held {
                Some(held) if contains_head(&held, newest) => {
                    reads.authority = Some(held.external_authority());
                }
                _ => reads.queue.push_front(GroupRead {
                    source,
                    needed: Vec::new(),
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
            ..self.group_read(&head.principal_id, source)
        };
        let step = CaughtUpHistoryRead::new(
            read,
            head.state_hash.clone(),
            if head.principal_id == reads.directories.admin_group_id {
                Reach::Newest
            } else {
                Reach::Cited
            },
        );
        self.read_groups(storage, api_origin, now_iso, Box::new(reads), step, None)
    }

    /// Reads the Admins history, if `of` is it, and then the principal's with it.
    fn read_history<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        mut of: HistoryOf,
        mut step: CaughtUpHistoryRead,
        mut incoming: Option<Result<Value, SyncError>>,
    ) -> Result<Progress, SyncError> {
        loop {
            let summary = match step.step(storage, api_origin, now_iso, incoming.take())? {
                VerifiedReadProgress::Get(path) => {
                    self.phase = Phase::History(of, Box::new(step));
                    return Ok(VerifiedReadProgress::Get(path));
                }
                VerifiedReadProgress::Done(summary) => summary,
            };
            match of {
                HistoryOf::Principal => return self.on_principal(&summary),
                HistoryOf::Authority => {
                    let mut history = self.read.history.clone();
                    history.external_authority = Some(summary.external_authority());
                    let pinned = self.pinned_hash()?.to_owned();
                    of = HistoryOf::Principal;
                    step = CaughtUpHistoryRead::new(history, pinned, Reach::Cited);
                }
            }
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
        let summary = match step.step(storage, api_origin, now_iso, incoming)? {
            VerifiedReadProgress::Get(path) => {
                self.phase = Phase::Groups(reads, Box::new(step));
                return Ok(VerifiedReadProgress::Get(path));
            }
            VerifiedReadProgress::Done(summary) => summary,
        };
        if summary.head.principal_id == reads.directories.admin_group_id {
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
                let (of, step) = self.first_history(storage)?;
                self.read_history(storage, api_origin, now_iso, of, step, None)
            }
            Phase::History(of, step) => {
                self.read_history(storage, api_origin, now_iso, of, *step, incoming)
            }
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
fn needed_group_heads(directories: &PageDirectories) -> BTreeMap<String, Vec<PrincipalHeadRef>> {
    let mut needed: BTreeMap<String, Vec<PrincipalHeadRef>> = BTreeMap::new();
    let updated = |diff: &OrganizationGroupHeadDiff| {
        diff.updated
            .iter()
            .flat_map(|(previous, head)| [previous.clone(), head.clone()])
            .collect::<Vec<_>>()
    };
    for diff in &directories.changes {
        for head in diff.added.iter().cloned().chain(updated(diff)) {
            let heads = needed.entry(head.principal_id.clone()).or_default();
            if !heads.contains(&head) {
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

/// Entries of `heads`, which belong to one group, if this device holds them all.
fn held_entries<S: StoragePort + ?Sized>(
    storage: &mut S,
    heads: &[PrincipalHeadRef],
) -> Result<Option<EntriesByHash>, SyncError> {
    let Some(first) = heads.first() else {
        return Ok(Some(BTreeMap::new()));
    };
    if let Some(held) = held_history(storage, &first.principal_id)?
        && let Some(entries) = entries_of(held, heads)
    {
        return Ok(Some(entries));
    }
    // A history read through a grant leaves only its index, which may be partial
    // or damaged: whatever it cannot prove is read again.
    let mut found = BTreeMap::new();
    for head in heads {
        let Ok(entry) = load_verified_principal_history_entry(storage, head, None, None) else {
            return Ok(None);
        };
        let _ = found.insert(head.state_hash.clone(), entry);
    }
    Ok(Some(found))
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
