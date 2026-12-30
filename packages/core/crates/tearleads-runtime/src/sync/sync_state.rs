//! Explicit closed state machine governing `WasmSyncRuntime`'s in-flight HTTP
//! operations, reconciled wakeup timer, and WebSocket state.

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError, WebSocketState};
use tearleads_client::sync::http_slots::{
    BackgroundPass, ExclusiveDrainEvent, ExclusiveDrainState, HttpSlotClass, HttpSlotContext,
    HttpSlotOccupancy, HttpSlotRefusal, HttpSlotUse, SessionGate, admit_http_slot,
    drain_after_request, transition_exclusive_drain,
};
use tearleads_client::sync::workflow_policy::{WorkflowExecutionPolicy, admit_workflow};

pub(crate) use crate::sync::recovery::sync_root_refresh::{
    RootListingRefreshEvent, RootListingRefreshState, transition_root_listing_refresh,
};
pub(crate) use crate::sync::sync_effects::TakenHttpOp;
use crate::sync::sync_effects::{CancelledLiveSync, InFlightHttp, PendingHttpOp};

#[path = "sync_state_timer.rs"]
mod timer;
pub(crate) use timer::WakeupTimerState;

/// Typed events transitioning [`WasmSyncDriverState`].
pub(crate) enum DriverEvent {
    WsStateChanged(WebSocketState),
    StartHttp(PendingHttpOp),
    ReconcileTimer {
        now_ms: u64,
        desired_at_ms: Option<u64>,
    },
    SuspendOffline,
    ResetForLogout,
}

/// Closed wait state governing when local-intent replay wakes up.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum IntentReplayWaitState {
    #[default]
    Idle,
    WaitingCredentials,
    WaitingParentListing,
}

/// Explicit driver state for `WasmSyncRuntime` I/O effects.
#[derive(Debug)]
pub(crate) struct WasmSyncDriverState {
    http_ops: Vec<InFlightHttp>,
    drain: ExclusiveDrainState,
    /// Latest clock reading, for status reports that carry none of their own.
    last_now_ms: u64,
    timer: WakeupTimerState,
    ws_state: WebSocketState,
    next_request_id: u64,
    next_timer_id: u64,
}

impl WasmSyncDriverState {
    #[must_use]
    pub(crate) const fn new() -> Self {
        Self {
            http_ops: Vec::new(),
            drain: ExclusiveDrainState::Inactive,
            last_now_ms: 0,
            timer: WakeupTimerState::Idle,
            ws_state: WebSocketState::Closed,
            next_request_id: 1,
            next_timer_id: 1,
        }
    }

    #[must_use]
    pub(crate) fn is_http_in_flight(&self) -> bool {
        !self.http_ops.is_empty()
    }

    pub(crate) fn ops(&self) -> impl Iterator<Item = &PendingHttpOp> {
        self.http_ops.iter().map(|flight| &flight.op)
    }

    fn slot_context(
        &self,
        slot: HttpSlotUse<'_>,
        session: SessionGate,
        now_ms: u64,
    ) -> HttpSlotContext {
        HttpSlotContext {
            occupancy: HttpSlotOccupancy::count(
                self.ops().map(PendingHttpOp::slot_use),
                slot.read_model_organization,
            ),
            drain: self.drain,
            session,
            now_ms,
        }
    }

    /// Decides whether an operation may start, without asking for its slot.
    pub(crate) fn admit_slot(
        &self,
        slot: HttpSlotUse<'_>,
        authenticated: bool,
        session: SessionGate,
        now_ms: u64,
    ) -> Result<(), HttpSlotRefusal> {
        admit_http_slot(
            &self.slot_context(slot, session, now_ms),
            slot.class,
            authenticated,
        )
    }

    /// Asks whether a caller's workflow may go on, which may start or end a drain.
    pub(crate) fn request_workflow(
        &mut self,
        policy: WorkflowExecutionPolicy,
        read_model_organization: Option<&str>,
        sends_request: bool,
        session: SessionGate,
        now_ms: u64,
    ) -> Result<(), HttpSlotRefusal> {
        let Some(class) = policy.slot_class() else {
            return Ok(());
        };
        self.last_now_ms = now_ms;
        let slot = HttpSlotUse {
            class,
            read_model_organization,
        };
        let context = self.slot_context(slot, session, now_ms);
        let admission = admit_workflow(&context, policy, sends_request);
        self.drain = drain_after_request(&context, class, admission);
        admission
    }

    pub(crate) const fn last_now_ms(&self) -> u64 {
        self.last_now_ms
    }

    /// When the drain lease held at `now_ms` runs out.
    pub(crate) fn drain_deadline_ms(&self, now_ms: u64) -> Option<u64> {
        self.drain
            .holds(now_ms)
            .then(|| self.drain.deadline_ms())
            .flatten()
    }

    /// Whether a workflow in flight replays its steps against local rows.
    pub(crate) fn has_open_replay(&self) -> bool {
        self.has_intent_replay()
            || self.ops().any(|op| {
                matches!(
                    op.slot_use().class,
                    HttpSlotClass::ForegroundExclusive
                        | HttpSlotClass::SessionRenewal
                        | HttpSlotClass::Logout
                )
            })
    }

    pub(crate) fn has_intent_replay(&self) -> bool {
        self.ops().any(|op| {
            op.slot_use().class == HttpSlotClass::Background(BackgroundPass::IntentReplay)
        })
    }

    /// Holds `response` when finishing now would commit rows under an open intent replay.
    pub(crate) fn hold_response(
        &mut self,
        request_id: u64,
        response: Result<HttpResponse, PortError>,
    ) -> Option<Result<HttpResponse, PortError>> {
        let replaying = self.has_intent_replay();
        match self.http_ops.iter_mut().find(|flight| {
            replaying && flight.op.request_id() == request_id && flight.op.commits_local_rows()
        }) {
            Some(flight) => {
                flight.held_response.get_or_insert(response);
                None
            }
            None => Some(response),
        }
    }

    /// Whether a held response can be finished now.
    pub(crate) fn has_released_response(&self) -> bool {
        !self.has_intent_replay()
            && self
                .http_ops
                .iter()
                .any(|flight| flight.held_response.is_some())
    }

    /// Takes the next held response once no local-intent replay is open.
    pub(crate) fn take_released_response(
        &mut self,
    ) -> Option<(TakenHttpOp, Result<HttpResponse, PortError>)> {
        if self.has_intent_replay() {
            return None;
        }
        let idx = self
            .http_ops
            .iter()
            .position(|f| f.held_response.is_some())?;
        let mut flight = self.http_ops.remove(idx);
        let resp = flight.held_response.take()?;
        Some((flight.into_taken(), resp))
    }

    /// Takes back the next request of an operation that a refused session cannot answer.
    pub(crate) fn take_refused_follow_up(
        &mut self,
        session_refused: bool,
        first_id: u64,
        effects: &mut Vec<HostEffect>,
    ) -> Option<PendingHttpOp> {
        let idx = self.http_ops.iter().position(|flight| {
            session_refused
                && flight.op.request_id() >= first_id
                && flight.op.needs_usable_session()
        })?;
        let op = self.http_ops.remove(idx).op;
        effects.retain(|effect| {
            !matches!(effect, HostEffect::SendHttp { request_id, .. } if *request_id == op.request_id())
        });
        Some(op)
    }

    /// Every request in flight, oldest first.
    pub(crate) fn active_http_request_ids(&self) -> Vec<u64> {
        self.ops().map(PendingHttpOp::request_id).collect()
    }

    /// Every workflow a foreground caller waits for (deduplicated, oldest first).
    pub(crate) fn active_foreground_workflow_ids(&self) -> Vec<u64> {
        let mut ids = Vec::new();
        for id in self.ops().filter_map(PendingHttpOp::foreground_workflow_id) {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        ids
    }

    #[must_use]
    pub(crate) fn has_discovery_http_in_flight(&self) -> bool {
        self.ops().any(|op| {
            matches!(
                op.inner(),
                PendingHttpOp::ParentLanePage(_) | PendingHttpOp::DocumentLanePage(_)
            )
        })
    }

    #[must_use]
    pub(crate) fn is_intent_in_flight(
        &self,
        lane: tearleads_client::repos::intents::LocalIntentLane,
        subject_id: &str,
    ) -> bool {
        self.ops().any(|op| {
            matches!(
                op.inner(),
                PendingHttpOp::IntentReplay(state)
                    if matches!(
                        &state.work,
                        crate::sync::intents::sync_intent_roots::ReplayWorkItem::Intent(intent)
                            if intent.lane == lane && intent.subject_id == subject_id
                    )
            )
        })
    }

    #[must_use]
    pub(crate) fn pending_http_request_id(&self) -> Option<u64> {
        self.ops().next().map(PendingHttpOp::request_id)
    }

    #[must_use]
    pub(crate) fn in_flight_document_sync(&self) -> Option<(&str, &str)> {
        self.ops().find_map(|op| match op.inner() {
            PendingHttpOp::DocumentSync(doc) if !doc.cancelled => {
                Some((doc.local_id.as_str(), doc.document_id.as_str()))
            }
            _ => None,
        })
    }

    #[must_use]
    pub(crate) fn in_flight_attachment_sync(&self) -> Option<(&str, &str)> {
        self.ops().find_map(|op| match op.inner() {
            PendingHttpOp::AttachmentSync(att) if !att.cancelled => {
                Some((att.local_id.as_str(), att.document_id.as_str()))
            }
            _ => None,
        })
    }

    /// Active non-cancelled live document/metadata/attachment ops (`app_kind`, `local_id`, `doc_id`).
    #[must_use]
    pub(crate) fn in_flight_live_document_ops(&self) -> Vec<(&str, &str, &str)> {
        self.ops()
            .filter_map(|op| match op.inner() {
                PendingHttpOp::DocumentSync(doc) if !doc.cancelled => Some((
                    doc.machine.app_kind(),
                    doc.local_id.as_str(),
                    doc.document_id.as_str(),
                )),
                PendingHttpOp::AttachmentSync(att) if !att.cancelled => {
                    Some(("", att.local_id.as_str(), att.document_id.as_str()))
                }
                _ => None,
            })
            .collect()
    }

    #[must_use]
    pub(crate) const fn ws_state(&self) -> WebSocketState {
        self.ws_state
    }

    /// ID the next allocated request will use.
    #[must_use]
    pub(crate) const fn next_request_id(&self) -> u64 {
        self.next_request_id
    }

    pub(crate) fn alloc_request_id(&mut self) -> u64 {
        let id = self.next_request_id;
        self.next_request_id = self.next_request_id.saturating_add(1);
        id
    }

    /// Pure state transition producing any timer host effects.
    pub(crate) fn transition(&mut self, event: DriverEvent, effects: &mut Vec<HostEffect>) {
        match event {
            DriverEvent::WsStateChanged(state) => {
                self.ws_state = state;
            }
            DriverEvent::StartHttp(op) => {
                self.http_ops.push(InFlightHttp {
                    op,
                    held_response: None,
                    transparency_classified: false,
                });
            }
            DriverEvent::ReconcileTimer {
                now_ms,
                desired_at_ms,
            } => {
                self.last_now_ms = now_ms;
                self.timer
                    .reconcile(&mut self.next_timer_id, now_ms, desired_at_ms, effects);
            }
            DriverEvent::SuspendOffline | DriverEvent::ResetForLogout => {
                self.http_ops.clear();
                self.drain = transition_exclusive_drain(self.drain, ExclusiveDrainEvent::Ended);
                self.timer
                    .reconcile(&mut self.next_timer_id, 0, None, effects);
            }
        }
    }

    /// Takes all currently in-flight HTTP operations (used on offline/logout).
    pub(crate) fn take_all_http(&mut self) -> Vec<PendingHttpOp> {
        std::mem::take(&mut self.http_ops)
            .into_iter()
            .map(|flight| flight.op)
            .collect()
    }

    /// Drops an in-flight remote workflow so its late response is ignored,
    /// returning the dropped HTTP request IDs.
    pub(crate) fn drop_remote_workflow_ids(&mut self, workflow_id: u64) -> Vec<u64> {
        let mut dropped_ids = Vec::new();
        self.http_ops.retain(|flight| {
            let drop = matches!(flight.op.inner(), PendingHttpOp::RemoteWorkflow(wf) if wf.workflow_id() == workflow_id);
            if drop {
                dropped_ids.push(flight.op.request_id());
            }
            !drop
        });
        dropped_ids
    }

    /// Drops an in-flight remote workflow and strips any unsent `SendHttp`
    /// effects for it, returning the dropped HTTP request IDs.
    pub(crate) fn drop_remote_workflow_removing_effects_ids(
        &mut self,
        workflow_id: u64,
        effects: &mut Vec<HostEffect>,
    ) -> Vec<u64> {
        let dropped_ids = self.drop_remote_workflow_ids(workflow_id);
        if !dropped_ids.is_empty() {
            effects.retain(|e| {
                !matches!(e, HostEffect::SendHttp { request_id, .. } if dropped_ids.contains(request_id))
            });
        }
        dropped_ids
    }

    /// Marks an in-flight HTTP op as classified for Gate 3 transparency enforcement.
    pub(crate) fn mark_transparency_classified(&mut self, request_id: u64) {
        if let Some(f) = self
            .http_ops
            .iter_mut()
            .find(|f| f.op.request_id() == request_id)
        {
            f.transparency_classified = true;
        }
    }

    fn take_flight_where(
        &mut self,
        mut pred: impl FnMut(&PendingHttpOp) -> bool,
    ) -> Option<InFlightHttp> {
        let idx = self.http_ops.iter().position(|f| pred(&f.op))?;
        Some(self.http_ops.remove(idx))
    }

    /// Consumes the matching in-flight HTTP op with its transparency classification.
    pub(crate) fn take_matching_http_for_delivery(
        &mut self,
        request_id: u64,
    ) -> Option<TakenHttpOp> {
        self.take_flight_where(|op| op.request_id() == request_id)
            .map(InFlightHttp::into_taken)
    }

    /// Consumes the matching in-flight HTTP operation.
    pub(crate) fn take_matching_http(&mut self, request_id: u64) -> Option<PendingHttpOp> {
        self.take_http_where(|op| op.request_id() == request_id)
    }

    /// Consumes the first in-flight HTTP operation matching `pred`.
    pub(crate) fn take_http_where(
        &mut self,
        pred: impl FnMut(&PendingHttpOp) -> bool,
    ) -> Option<PendingHttpOp> {
        self.take_flight_where(pred).map(|f| f.op)
    }

    /// Returns `true` when `request_id` is an attachment/detached-recovery op.
    #[must_use]
    pub(crate) fn is_attachment_sync_request(&self, request_id: u64) -> bool {
        self.ops().any(|op| match op {
            PendingHttpOp::AttachmentSync(att) => att.request_id == request_id,
            PendingHttpOp::RemoteWorkflow(wf) => matches!(
                wf.as_ref(),
                crate::remote::remote_tape::RemoteWorkflowOpState::RecoverDetachedAttachments(st)
                    if st.request_id == request_id
            ),
            _ => false,
        })
    }

    /// Marks an in-flight live sync op as cancelled on credential replacement.
    pub(crate) fn cancel_inflight_live_sync(&mut self) -> Option<CancelledLiveSync> {
        self.http_ops
            .iter_mut()
            .find_map(|flight| flight.op.cancel_live_sync())
    }

    /// Marks an in-flight document or attachment sync targeting `local_id`/`server_doc_id` cancelled.
    pub(crate) fn cancel_inflight_document_op(
        &mut self,
        local_id: &str,
        server_doc_id: Option<&str>,
    ) {
        let matches = |doc_id: &str| {
            (!local_id.is_empty() && doc_id == local_id)
                || server_doc_id.is_some_and(|sid| doc_id == sid)
        };
        for flight in &mut self.http_ops {
            match flight.op.inner_mut() {
                PendingHttpOp::DocumentSync(doc_op)
                    if matches(&doc_op.local_id) || matches(&doc_op.document_id) =>
                {
                    doc_op.cancelled = true;
                }
                PendingHttpOp::AttachmentSync(att_op)
                    if matches(&att_op.local_id) || matches(&att_op.document_id) =>
                {
                    att_op.cancelled = true;
                }
                _ => {}
            }
        }
    }

    /// Consumes a fired timer iff its ID matches the currently armed timer.
    pub(crate) fn consume_fired_timer(&mut self, timer_id: u64) -> bool {
        self.timer.consume_fired(timer_id)
    }
}
