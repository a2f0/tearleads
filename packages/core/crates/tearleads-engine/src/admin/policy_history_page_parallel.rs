//! Bounded-parallel group verification for foreground [`PolicyHistoryPageReadStep`].
//!
//! When an organization policy history page cites multiple uncached groups,
//! `Admins` is still verified first (because other groups cite `Admins` as
//! `external_authority`). Once `Admins` is verified, remaining groups fan out
//! up to [`MAX_PARALLEL_GROUP_READS`] (`4`) concurrent requests, bounded by the
//! caller's available foreground HTTP slot budget.

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, StoragePort};
use tearleads_core::transparency::TransparencyTrustManifest;

use super::policy_history::parse::OrgHistoryPageWire;
use super::policy_history_catch_up::CaughtUpHistoryRead;
use super::policy_history_page_held::{entries_of, plan_directory_group_reads};
use super::policy_history_page_step::{
    GroupRead, GroupReads, GroupRoute, Phase, PolicyHistoryPageReadStep, is_unanswered,
};
use crate::sync::SyncError;
use crate::sync::verified_read::{
    MAX_VERIFIED_READ_RESTARTS, VerifiedReadProgress, VerifiedReadStep, take_read_response,
};

/// Maximum number of concurrent group policy-history HTTP requests issued by
/// one foreground organization policy-history page read.
pub const MAX_PARALLEL_GROUP_READS: usize = 4;

/// Slot identifier for one concurrent HTTP request inside a parallel page read.
pub type ParallelReadSlotId = u64;

/// Progress returned by [`PolicyHistoryPageReadStep::step_parallel`].
#[derive(Debug)]
pub enum PolicyHistoryParallelProgress {
    /// Dispatch new GET requests while waiting for in-flight slots to answer.
    Waiting {
        /// New HTTP GET requests to start immediately.
        dispatch: Vec<(ParallelReadSlotId, String)>,
        /// `true` whenever this step verified and persisted new history data to SQLite.
        progressed: bool,
        /// `true` when sync overtook `Admins` and restarted from `Phase::Start`.
        reset_siblings: bool,
    },
    /// Completed reading the full page; any sibling slots should be dropped.
    Done {
        /// Encoded page JSON.
        page: Value,
        /// `true` iff this step verified and persisted new history data to SQLite.
        progressed: bool,
    },
}

pub(super) struct InFlightGroupRead {
    read: GroupRead,
    step: CaughtUpHistoryRead,
    route: GroupRoute,
}

pub(super) struct ParallelGroupReads {
    pub(super) reads: GroupReads,
    in_flight: Vec<(ParallelReadSlotId, InFlightGroupRead)>,
    admins_in_flight: Option<ParallelReadSlotId>,
}

impl ParallelGroupReads {
    const fn new(reads: GroupReads) -> Self {
        Self {
            reads,
            in_flight: Vec::new(),
            admins_in_flight: None,
        }
    }

    fn has_admins_queued_next(&self) -> bool {
        self.reads
            .queue
            .front()
            .is_some_and(|next| self.reads.groups.is_admins(&next.source.head.principal_id))
    }
}

impl PolicyHistoryPageReadStep {
    /// Enables online transparency enforcement on unpinned signer identity fetches.
    #[must_use]
    pub fn with_transparency_manifest(
        mut self,
        manifest: Option<TransparencyTrustManifest>,
    ) -> Self {
        self.transparency_manifest = manifest;
        self
    }

    /// Extra protocol headers to attach to the outbound request for `slot_id`.
    #[must_use]
    pub fn slot_request_headers(&self, slot_id: ParallelReadSlotId) -> Vec<HttpHeader> {
        match &self.phase {
            Phase::ParallelGroups(parallel) => parallel
                .in_flight
                .iter()
                .find(|(id, _)| *id == slot_id)
                .map(|(_, entry)| entry.step.request_headers())
                .unwrap_or_default(),
            _ => self.request_headers(),
        }
    }

    /// Whether `answer` to `route` says that `group_id` was deleted: a 403 that
    /// names no other reason. Admins and Members are never deleted, so there it
    /// says that the reader has lost access.
    pub(super) fn is_group_deleted_by(
        reads: &GroupReads,
        group_id: &str,
        answer: Option<&Result<Value, SyncError>>,
        route: GroupRoute,
    ) -> bool {
        let refused = matches!(
            answer,
            Some(Err(SyncError::HttpStatus(http))) if http.status == 403 && http.code.is_none()
        );
        refused && route == GroupRoute::OwnPolicy && !reads.groups.is_built_in(group_id)
    }

    pub(super) fn is_front_group_deleted(
        reads: &GroupReads,
        answer: Option<&Result<Value, SyncError>>,
        route: GroupRoute,
    ) -> bool {
        reads.queue.front().is_some_and(|read| {
            Self::is_group_deleted_by(reads, &read.source.head.principal_id, answer, route)
        })
    }

    pub(super) fn leave_out_front_group(reads: &mut GroupReads) {
        if let Some(read) = reads.queue.pop_front() {
            let _ = reads
                .groups
                .unavailable
                .insert(read.source.head.principal_id);
        }
    }

    fn alloc_parallel_slot(&mut self) -> ParallelReadSlotId {
        let id = self.next_parallel_slot_id;
        self.next_parallel_slot_id = self.next_parallel_slot_id.saturating_add(1);
        id
    }

    /// Number of currently in-flight parallel group slots (0 in single-slot phases).
    #[must_use]
    pub fn parallel_in_flight_count(&self) -> usize {
        match &self.phase {
            Phase::ParallelGroups(parallel) => parallel.in_flight.len(),
            _ => 0,
        }
    }

    /// Whether additional queued groups can be started if foreground HTTP slots
    /// become free.
    #[must_use]
    pub fn has_queued_parallel_groups(&self) -> bool {
        match &self.phase {
            Phase::ParallelGroups(parallel) => {
                !parallel.reads.queue.is_empty()
                    && parallel.admins_in_flight.is_none()
                    && parallel.in_flight.len() < MAX_PARALLEL_GROUP_READS
            }
            _ => false,
        }
    }

    /// Advances a foreground policy-history page read, fanning out independent
    /// group policy fetches up to `max_new_slots.min(MAX_PARALLEL_GROUP_READS)`.
    ///
    /// Pass `incoming = None` both to begin the read (`Phase::Start`) and to
    /// top up queued groups when sibling foreground slots become free.
    ///
    /// # Errors
    /// Returns [`SyncError`] on protocol, storage, or cryptographic verification
    /// refusal.
    pub fn step_parallel<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        incoming: Option<(ParallelReadSlotId, Result<Value, SyncError>)>,
        max_new_slots: usize,
    ) -> Result<PolicyHistoryParallelProgress, SyncError> {
        let phase = std::mem::replace(&mut self.phase, Phase::Start);
        match phase {
            Phase::Start | Phase::History(_) => {
                let single_incoming = incoming.map(|(_, result)| result);
                let answered = single_incoming.as_ref().is_some_and(Result::is_ok);
                self.phase = phase;
                match self.step(storage, api_origin, now_iso, single_incoming)? {
                    VerifiedReadProgress::Get(path) => {
                        let slot_id = self.alloc_parallel_slot();
                        let entered_directories =
                            matches!(self.phase, Phase::AwaitDirectories { .. });
                        Ok(PolicyHistoryParallelProgress::Waiting {
                            dispatch: vec![(slot_id, path)],
                            progressed: answered && entered_directories,
                            reset_siblings: false,
                        })
                    }
                    VerifiedReadProgress::Done(page) => Ok(PolicyHistoryParallelProgress::Done {
                        page,
                        progressed: answered,
                    }),
                }
            }
            Phase::AwaitDirectories {
                window,
                cached_prefix,
                after_version,
            } => {
                let single_incoming = incoming.map(|(_, result)| result);
                if let Some(Err(err)) = single_incoming.as_ref()
                    && is_unanswered(err)
                {
                    return match self.read.before_version {
                        None => window.encode_organization(None).map(|page| {
                            PolicyHistoryParallelProgress::Done {
                                page,
                                progressed: false,
                            }
                        }),
                        Some(_) => Err(single_incoming
                            .and_then(Result::err)
                            .unwrap_or_else(|| SyncError::protocol("missing error"))),
                    };
                }
                let body = take_read_response(single_incoming)?;
                let w = OrgHistoryPageWire::from_wire(&body);
                let reads =
                    plan_directory_group_reads(storage, *window, &cached_prefix, after_version, w)?;
                let parallel = Box::new(ParallelGroupReads::new(reads));
                self.pump_parallel_groups(
                    storage,
                    api_origin,
                    now_iso,
                    parallel,
                    ParallelPumpState::fresh(true, max_new_slots),
                )
            }
            Phase::ParallelGroups(parallel) => self.step_parallel_groups(
                storage,
                api_origin,
                now_iso,
                parallel,
                incoming,
                max_new_slots,
            ),
            Phase::Groups(..) => Err(SyncError::protocol(
                "policy history page read is in sequential group mode",
            )),
        }
    }

    fn restart_from_start<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
    ) -> Result<PolicyHistoryParallelProgress, SyncError> {
        self.restarts += 1;
        self.phase = Phase::Start;
        let restarted = self.step_parallel(storage, api_origin, now_iso, None, 1)?;
        Ok(match restarted {
            PolicyHistoryParallelProgress::Waiting {
                dispatch,
                progressed,
                ..
            } => PolicyHistoryParallelProgress::Waiting {
                dispatch,
                progressed,
                reset_siblings: true,
            },
            done @ PolicyHistoryParallelProgress::Done { .. } => done,
        })
    }

    fn step_parallel_groups<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        mut parallel: Box<ParallelGroupReads>,
        incoming: Option<(ParallelReadSlotId, Result<Value, SyncError>)>,
        max_new_slots: usize,
    ) -> Result<PolicyHistoryParallelProgress, SyncError> {
        let Some((slot_id, answer)) = incoming else {
            return self.pump_parallel_groups(
                storage,
                api_origin,
                now_iso,
                parallel,
                ParallelPumpState::fresh(false, max_new_slots),
            );
        };
        let Some(pos) = parallel.in_flight.iter().position(|(id, _)| *id == slot_id) else {
            self.phase = Phase::ParallelGroups(parallel);
            return Ok(PolicyHistoryParallelProgress::Waiting {
                dispatch: Vec::new(),
                progressed: false,
                reset_siblings: false,
            });
        };
        let (_, mut flight) = parallel.in_flight.swap_remove(pos);
        let was_admins = parallel.admins_in_flight == Some(slot_id);
        if was_admins {
            parallel.admins_in_flight = None;
        }
        if let Err(err) = answer.as_ref()
            && is_unanswered(err)
        {
            return match self.read.before_version {
                None => parallel.reads.window.encode_organization(None).map(|page| {
                    PolicyHistoryParallelProgress::Done {
                        page,
                        progressed: false,
                    }
                }),
                Some(_) => Err(answer
                    .err()
                    .unwrap_or_else(|| SyncError::protocol("missing error"))),
            };
        }
        let group_id = flight.read.source.head.principal_id.clone();
        if Self::is_group_deleted_by(&parallel.reads, &group_id, Some(&answer), flight.route) {
            let _ = parallel.reads.groups.unavailable.insert(group_id);
            return self.pump_parallel_groups(
                storage,
                api_origin,
                now_iso,
                parallel,
                ParallelPumpState::fresh(false, max_new_slots),
            );
        }
        let mut dispatch = Vec::new();
        let mut progressed = false;
        match flight.step.step(storage, api_origin, now_iso, Some(answer)) {
            Ok(VerifiedReadProgress::Get(path)) => {
                let next_slot = self.alloc_parallel_slot();
                flight.route = GroupRoute::of(&path);
                parallel.in_flight.push((next_slot, flight));
                if was_admins {
                    parallel.admins_in_flight = Some(next_slot);
                }
                dispatch.push((next_slot, path));
            }
            Ok(VerifiedReadProgress::Done(summary)) => {
                if parallel.reads.groups.is_admins(&summary.head.principal_id) {
                    parallel.reads.authority = Some(summary.external_authority());
                }
                let found = entries_of(summary, &flight.read.needed).ok_or_else(|| {
                    SyncError::protocol("group policy history lacks a version its directory names")
                })?;
                parallel.reads.groups.states.extend(found);
                progressed = true;
            }
            Err(_)
                if self.restarts < MAX_VERIFIED_READ_RESTARTS
                    && flight.step.is_overtaken(storage)? =>
            {
                return self.restart_from_start(storage, api_origin, now_iso);
            }
            Err(err) => {
                self.unpinned_signers_only = flight.step.unpinned_signers_only();
                return Err(err);
            }
        }
        let remaining_budget = max_new_slots.saturating_sub(dispatch.len());
        self.pump_parallel_groups(
            storage,
            api_origin,
            now_iso,
            parallel,
            ParallelPumpState {
                dispatch,
                progressed,
                remaining_budget,
            },
        )
    }

    fn pump_parallel_groups<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        mut parallel: Box<ParallelGroupReads>,
        mut state: ParallelPumpState,
    ) -> Result<PolicyHistoryParallelProgress, SyncError> {
        loop {
            if parallel.reads.queue.is_empty() && parallel.in_flight.is_empty() {
                return parallel
                    .reads
                    .window
                    .encode_organization(Some(&parallel.reads.groups))
                    .map(|page| PolicyHistoryParallelProgress::Done {
                        page,
                        progressed: state.progressed,
                    });
            }
            if parallel.admins_in_flight.is_some()
                || parallel.reads.queue.is_empty()
                || parallel.in_flight.len() >= MAX_PARALLEL_GROUP_READS
            {
                break;
            }
            let wants_admins = parallel.has_admins_queued_next();
            if wants_admins && !parallel.in_flight.is_empty() {
                break;
            }
            // Guarantee at least 1 continuation slot when nothing else is in flight
            // for this workflow so an already-admitted read never stalls on drain.
            if state.remaining_budget == 0 {
                if parallel.in_flight.is_empty() {
                    state.remaining_budget = 1;
                } else {
                    break;
                }
            }
            let Some(next) = parallel.reads.queue.pop_front() else {
                break;
            };
            let is_admins = parallel
                .reads
                .groups
                .is_admins(&next.source.head.principal_id);
            let mut step = self.build_group_step(&parallel.reads, &next);
            match step.step(storage, api_origin, now_iso, None) {
                Ok(VerifiedReadProgress::Get(path)) => {
                    let slot_id = self.alloc_parallel_slot();
                    let route = GroupRoute::of(&path);
                    parallel.in_flight.push((
                        slot_id,
                        InFlightGroupRead {
                            read: next,
                            step,
                            route,
                        },
                    ));
                    if is_admins {
                        parallel.admins_in_flight = Some(slot_id);
                    }
                    state.dispatch.push((slot_id, path));
                    state.remaining_budget = state.remaining_budget.saturating_sub(1);
                    if is_admins {
                        break;
                    }
                }
                Ok(VerifiedReadProgress::Done(summary)) => {
                    if is_admins {
                        parallel.reads.authority = Some(summary.external_authority());
                    }
                    let found = entries_of(summary, &next.needed).ok_or_else(|| {
                        SyncError::protocol(
                            "group policy history lacks a version its directory names",
                        )
                    })?;
                    parallel.reads.groups.states.extend(found);
                    state.progressed = true;
                }
                Err(_)
                    if self.restarts < MAX_VERIFIED_READ_RESTARTS
                        && step.is_overtaken(storage)? =>
                {
                    return self.restart_from_start(storage, api_origin, now_iso);
                }
                Err(err) => {
                    self.unpinned_signers_only = step.unpinned_signers_only();
                    return Err(err);
                }
            }
        }
        self.phase = Phase::ParallelGroups(parallel);
        Ok(PolicyHistoryParallelProgress::Waiting {
            dispatch: state.dispatch,
            progressed: state.progressed,
            reset_siblings: false,
        })
    }
}

struct ParallelPumpState {
    dispatch: Vec<(ParallelReadSlotId, String)>,
    progressed: bool,
    remaining_budget: usize,
}

impl ParallelPumpState {
    const fn fresh(progressed: bool, remaining_budget: usize) -> Self {
        Self {
            dispatch: Vec::new(),
            progressed,
            remaining_budget,
        }
    }
}
