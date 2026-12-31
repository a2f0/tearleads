//! Reads the signed heads of notes that a listing says have left a folder.
//!
//! The listing only hides such a note there. This step reads its head, verifies it
//! like every other read, and only that head removes the note from the folder or
//! shows it again. It reads no content.

use std::{fmt, vec};

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{
    DocumentRecord, find_document_by_server_id, get_document_projection,
};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, HELD_TOMBSTONE_RETRY_INTERVAL_MS,
    delete_tombstone_holds_of_document, list_tombstone_holds_below, prune_unlinked_tombstone_holds,
};
use tearleads_core::canonical::StringSet;

use super::evidence::MAX_REFUSED_HEAD_READS;
use super::parse::{VerifiedDocumentHeadRef, note_known_holds};
use super::places::wait_for_next_read_ms;
use super::settle::{
    count_refused_read, make_way_for_waiting_move, settle_document_by_verified_head,
    waits_for_own_move,
};
use crate::sync::SyncError;
use crate::sync::container_restorations::container_restore_answer::{
    Asked, Failure, FailureKind, Queried, SharedReads, answer_about, is_local_database_error,
};
use crate::sync::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};

/// Notes that one run reads, which is what one projection query may name.
const MAX_HEADS_PER_RUN: usize = 32;

/// What one run did.
#[derive(Debug, Default)]
pub struct HeldPlacementOutcome {
    /// Notes whose folders a head has decided.
    pub settled_document_ids: Vec<String>,
    /// Whether a note waits for its organization's sync to resume.
    pub paused: bool,
    /// Milliseconds until the next head is due, if one is held.
    pub next_due_in_ms: Option<u64>,
    /// Why a head has to be read again soon, if one has to.
    pub retry: Option<String>,
}

/// A note whose head is due, and the holds that the read is made for.
struct HeldHead {
    document_id: String,
    local_id: String,
    holds: Vec<ContainerDocumentTombstoneHold>,
}

type AskedHead = Asked<HeldHead>;

enum HeldPhase {
    Start,
    /// The query for these heads is on its way.
    AwaitHeads(Vec<AskedHead>),
    /// The answer is there, and each head is verified on its own.
    Next,
    Verify {
        head: Box<AskedHead>,
        /// Subject of the in-flight HTTP request for this head, if any.
        asking: Option<String>,
    },
}

/// Reads the heads that are due and settles the places of their notes.
pub struct HeldPlacementStep {
    paused_org_ids: StringSet,
    phase: HeldPhase,
    /// Heads to verify, each with its own part of the answer.
    answered: vec::IntoIter<(AskedHead, HttpResponse)>,
    reads: SharedReads,
    /// Heads to ask for once more.
    overtaken: Vec<HeldHead>,
    outcome: HeldPlacementOutcome,
}

impl fmt::Debug for HeldPlacementStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "HeldPlacementStep({:?})", self.outcome)
    }
}

impl HeldPlacementStep {
    /// Leaves out the notes of `paused_org_ids`, which wait for the resume.
    #[must_use]
    pub fn new(paused_org_ids: StringSet) -> Self {
        Self {
            paused_org_ids,
            phase: HeldPhase::Start,
            answered: Vec::new().into_iter(),
            reads: SharedReads::default(),
            overtaken: Vec::new(),
            outcome: HeldPlacementOutcome::default(),
        }
    }

    /// Advances the reads to the next request.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the local database fails. A head that cannot be
    /// read or verified leaves its note as it is.
    pub fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<HeldPlacementOutcome>, SyncError> {
        self.reads.resume(deps.exec.trust_commit_epoch());
        let request = self.next_request(deps, incoming)?;
        self.reads.leave(deps.exec.trust_commit_epoch());
        if let Some(request) = request {
            return Ok(SyncStepProgress::NeedHttp(request));
        }
        self.outcome.next_due_in_ms = self.next_due_in_ms(deps)?;
        Ok(SyncStepProgress::Done(self.take_outcome()))
    }

    /// What was done so far, for a host whose run was cut short.
    pub fn take_outcome(&mut self) -> HeldPlacementOutcome {
        std::mem::take(&mut self.outcome)
    }

    fn next_request<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        loop {
            let request = match std::mem::replace(&mut self.phase, HeldPhase::Next) {
                HeldPhase::Start => self.ask(deps, false)?,
                HeldPhase::AwaitHeads(asked) => {
                    let raw = require_incoming_response(incoming.take(), "held_placements")?;
                    self.take_answer(deps, asked, raw)?;
                    None
                }
                HeldPhase::Next => match self.answered.next() {
                    Some((mut head, answer)) => {
                        let epoch = deps.exec.trust_commit_epoch();
                        head.read
                            .rollback
                            .judge_from(epoch, self.reads.is_overtaken);
                        self.verify(deps, Box::new(head), None, Some(Ok(answer)))?
                    }
                    None if self.overtaken.is_empty() => return Ok(None),
                    None => self.ask(deps, true)?,
                },
                HeldPhase::Verify { head, asking } => {
                    self.verify(deps, head, asking, incoming.take())?
                }
            };
            if request.is_some() {
                return Ok(request);
            }
        }
    }

    /// The notes to read now. A hold that nothing can decide any more is deleted.
    fn load_due<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Vec<HeldHead>, SyncError> {
        let _ = prune_unlinked_tombstone_holds(deps.storage)?;
        let mut due: Vec<HeldHead> = Vec::new();
        for hold in list_tombstone_holds_below(deps.storage, MAX_REFUSED_HEAD_READS)? {
            if wait_for_next_read_ms(&hold, deps.env.now_iso) != Some(0) {
                continue;
            }
            if let Some(head) = due
                .iter_mut()
                .find(|head| head.document_id == hold.document_id)
            {
                head.holds.push(hold);
                continue;
            }
            if due.len() >= MAX_HEADS_PER_RUN {
                continue;
            }
            let app_kind = deps.exec.default_app_kind();
            let doc = find_document_by_server_id(deps.storage, app_kind, &hold.document_id)?;
            let Some(doc) = doc else {
                delete_tombstone_holds_of_document(deps.storage, &hold.document_id)?;
                continue;
            };
            if waits_for_own_move(deps.storage, &hold.document_id)? {
                make_way_for_waiting_move(deps.storage, &hold.document_id, deps.env.now_iso)?;
            } else if was_never_read(&doc) {
                // That read is owed already, and decides the hold as well.
            } else if self.is_paused(deps.storage, &doc.local_id, &hold)? {
                self.outcome.paused = true;
            } else {
                due.push(HeldHead {
                    document_id: hold.document_id.clone(),
                    local_id: doc.local_id,
                    holds: vec![hold],
                });
            }
        }
        Ok(due)
    }

    /// Whether the sync of the note's organization is paused. An unknown one counts
    /// as paused while any is.
    fn is_paused<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        local_id: &str,
        hold: &ContainerDocumentTombstoneHold,
    ) -> Result<bool, SyncError> {
        if self.paused_org_ids.is_empty() {
            return Ok(false);
        }
        let of_note = get_document_projection(storage, local_id)?
            .and_then(|note| note.organization_id)
            .filter(|id| !id.is_empty());
        let organization_id = match of_note {
            Some(id) => Some(id),
            None => get_container(storage, &hold.container_id)?.map(|row| row.organization_id),
        };
        Ok(organization_id.is_none_or(|id| self.paused_org_ids.contains(&id)))
    }

    /// The query of a run, or the one for what was overtaken in it.
    fn ask<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        is_repeat: bool,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let heads = if is_repeat {
            std::mem::take(&mut self.overtaken)
        } else {
            self.load_due(deps)?
        };
        let named = heads
            .into_iter()
            .map(|head| (head.document_id.clone(), head));
        let query = self
            .reads
            .ask(deps, Queried::Documents, named.collect(), is_repeat)?;
        let Some((request, asked)) = query else {
            return Ok(None);
        };
        self.phase = HeldPhase::AwaitHeads(asked);
        Ok(Some(request))
    }

    fn take_answer<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        asked: Vec<AskedHead>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
        let answer = decode_step_json_response(raw);
        let mut answered = Vec::new();
        for head in asked {
            let part = match &answer {
                Ok(answer) => answer_about(answer, Queried::Documents, &head.owed.document_id),
                Err(err) => {
                    self.fail(deps, &head.owed, Failure::of(err))?;
                    continue;
                }
            };
            match part {
                Ok(part) => answered.push((head, part)),
                Err(err) => self.fail(deps, &head.owed, Failure::of(&err))?,
            }
        }
        self.answered = answered.into_iter();
        Ok(())
    }

    fn verify<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut head: Box<AskedHead>,
        asking: Option<String>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let failure = match head.step(deps, incoming, &mut self.reads.warmed_users) {
            Ok(SyncStepProgress::Done(projection)) => {
                self.settle(deps, head.owed, projection)?;
                return Ok(None);
            }
            Ok(SyncStepProgress::NeedHttp(request)) if Queried::Documents.is_asked_by(&request) => {
                // It asks again if another operation has verified a newer head meanwhile.
                match (head.read.rollback.was_overtaken(), head.is_repeat) {
                    (true, false) => {
                        self.overtaken.push(head.owed);
                        return Ok(None);
                    }
                    (true, true) => Failure::overtaken(),
                    (false, _) => Failure::of(&SyncError::protocol(
                        "the answer about a note is incomplete",
                    )),
                }
            }
            Ok(SyncStepProgress::NeedHttp(request)) => match self.reads.check_request(&request) {
                Ok(subject) => {
                    let asking = Some(subject);
                    self.phase = HeldPhase::Verify { head, asking };
                    return Ok(Some(request));
                }
                Err(failure) => failure,
            },
            Err(err) if is_local_database_error(&err) => return Err(err),
            Err(err) => self.reads.remember(asking, &err),
        };
        self.fail(deps, &head.owed, failure)?;
        Ok(None)
    }

    fn settle<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        head: HeldHead,
        mut projection: Value,
    ) -> Result<(), SyncError> {
        // Whatever the clock says: it may have been set back since they were stored.
        note_known_holds(&mut projection, &head.holds);
        let app_kind = deps.exec.default_app_kind();
        let is_settled = settle_document_by_verified_head(
            deps.storage,
            app_kind,
            &head.local_id,
            &head.document_id,
            VerifiedDocumentHeadRef::from_verified(&projection),
            deps.env.now_iso,
        )?;
        // The user has deleted or moved the note meanwhile, or a newer head was verified.
        if !is_settled {
            return Ok(());
        }
        // A hold that is still the same was not decided, for example because the head
        // names no folder at all. It would otherwise be due again at once, for ever.
        count_refused_read(deps.storage, &head.holds, deps.env.now_iso)?;
        deps.exec
            .prime_verified_doc_projection(head.document_id.clone(), projection);
        self.outcome.settled_document_ids.push(head.document_id);
        Ok(())
    }

    /// Notes that a head could not be read. Only a refusal counts: without an
    /// answer, the note waits as it is and the lane runs again.
    fn fail<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        head: &HeldHead,
        failure: Failure,
    ) -> Result<(), SyncError> {
        if failure.kind == FailureKind::Temporary {
            self.outcome.retry = Some(failure.why);
            return Ok(());
        }
        count_refused_read(deps.storage, &head.holds, deps.env.now_iso)
    }

    /// When the lane has to run again. A note of a paused organization waits for
    /// the resume instead.
    fn next_due_in_ms<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<u64>, SyncError> {
        let app_kind = deps.exec.default_app_kind();
        let mut soonest = None;
        for hold in list_tombstone_holds_below(deps.storage, MAX_REFUSED_HEAD_READS)? {
            let Some(wait) = wait_for_next_read_ms(&hold, deps.env.now_iso) else {
                continue;
            };
            let mut wait = u64::try_from(wait).unwrap_or(0);
            if soonest.is_some_and(|soonest| soonest <= wait) {
                continue;
            }
            let doc = find_document_by_server_id(deps.storage, app_kind, &hold.document_id)?;
            if doc.as_ref().is_some_and(was_never_read)
                || waits_for_own_move(deps.storage, &hold.document_id)?
            {
                // What comes first may have been asked for before the tombstone.
                wait = wait.max(HELD_TOMBSTONE_RETRY_INTERVAL_MS.unsigned_abs());
            }
            let local_id = doc.map_or_else(String::new, |doc| doc.local_id);
            if self.is_paused(deps.storage, &local_id, &hold)? {
                self.outcome.paused = true;
                continue;
            }
            soonest = Some(soonest.map_or(wait, |soonest: u64| soonest.min(wait)));
        }
        Ok(soonest)
    }
}

/// Whether the first read of a note is still to come.
const fn was_never_read(doc: &DocumentRecord) -> bool {
    doc.snapshot_end_version.is_empty()
}
