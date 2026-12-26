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

use crate::sync_effects::{CancelledLiveSync, PendingHttpOp};
pub(crate) use crate::sync_root_refresh::{
    RootListingRefreshEvent, RootListingRefreshState, transition_root_listing_refresh,
};

/// Closed state of the single reconciled wakeup timer slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WakeupTimerState {
    Idle,
    Armed { timer_id: u64, fire_at_ms: u64 },
}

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

/// One HTTP operation in flight.
#[derive(Debug)]
struct InFlightHttp {
    op: PendingHttpOp,
    /// Answer that arrived while a local-intent replay was open. The replay
    /// repeats its steps against live SQLite, so rows committed between two of
    /// them would change what it sends.
    held_response: Option<Result<HttpResponse, PortError>>,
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

    /// Keeps `response` for later if finishing its operation now would commit
    /// rows under an open local-intent replay. Otherwise returns it.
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
    ) -> Option<(PendingHttpOp, Result<HttpResponse, PortError>)> {
        if self.has_intent_replay() {
            return None;
        }
        let idx = self
            .http_ops
            .iter()
            .position(|flight| flight.held_response.is_some())?;
        let flight = self.http_ops.remove(idx);
        Some((flight.op, flight.held_response?))
    }

    /// Takes back the next request of an operation that a refused session can no
    /// longer answer, before the host sends it. `first_id` is the first request
    /// ID that this turn could have handed out.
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

    /// Every workflow a foreground caller waits for.
    pub(crate) fn active_foreground_workflow_ids(&self) -> Vec<u64> {
        self.ops()
            .filter_map(PendingHttpOp::foreground_workflow_id)
            .collect()
    }

    #[must_use]
    pub(crate) fn has_discovery_http_in_flight(&self) -> bool {
        self.ops().any(|op| {
            matches!(
                op,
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
                op,
                PendingHttpOp::IntentReplay(state)
                    if matches!(
                        &state.work,
                        crate::sync_intent_roots::ReplayWorkItem::Intent(intent)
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
        self.ops().find_map(|op| match op {
            PendingHttpOp::DocumentSync(doc) if !doc.cancelled => {
                Some((doc.local_id.as_str(), doc.document_id.as_str()))
            }
            _ => None,
        })
    }

    #[must_use]
    pub(crate) fn in_flight_attachment_sync(&self) -> Option<(&str, &str)> {
        self.ops().find_map(|op| match op {
            PendingHttpOp::AttachmentSync(att) if !att.cancelled => {
                Some((att.local_id.as_str(), att.document_id.as_str()))
            }
            _ => None,
        })
    }

    /// Active non-cancelled live document/metadata/attachment HTTP operations
    /// with their actual `app_kind` (`""` for attachment ops).
    #[must_use]
    pub(crate) fn in_flight_live_document_ops(&self) -> Vec<(&str, &str, &str)> {
        self.ops()
            .filter_map(|op| match op {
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
                });
            }
            DriverEvent::ReconcileTimer {
                now_ms,
                desired_at_ms,
            } => {
                self.last_now_ms = now_ms;
                self.reconcile_timer(now_ms, desired_at_ms, effects);
            }
            DriverEvent::SuspendOffline | DriverEvent::ResetForLogout => {
                self.http_ops.clear();
                self.drain = transition_exclusive_drain(self.drain, ExclusiveDrainEvent::Ended);
                self.reconcile_timer(0, None, effects);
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

    /// Drops an in-flight remote workflow so its late response is ignored.
    /// Returns `true` if a matching in-flight operation was removed.
    pub(crate) fn drop_remote_workflow(&mut self, workflow_id: u64) -> bool {
        let before = self.http_ops.len();
        self.http_ops.retain(|flight| {
            !matches!(&flight.op, PendingHttpOp::RemoteWorkflow(wf) if wf.workflow_id() == workflow_id)
        });
        self.http_ops.len() < before
    }

    /// Consumes the matching in-flight HTTP operation.
    pub(crate) fn take_matching_http(&mut self, request_id: u64) -> Option<PendingHttpOp> {
        self.take_http_where(|op| op.request_id() == request_id)
    }

    /// Consumes the first in-flight HTTP operation matching `pred`.
    pub(crate) fn take_http_where(
        &mut self,
        mut pred: impl FnMut(&PendingHttpOp) -> bool,
    ) -> Option<PendingHttpOp> {
        let idx = self.http_ops.iter().position(|flight| pred(&flight.op))?;
        Some(self.http_ops.remove(idx).op)
    }

    /// Returns `true` when `request_id` belongs to an in-flight `AttachmentSync`
    /// or `RecoverDetachedAttachments` step machine (which may receive raw binary
    /// blob downloads up to `MAX_SYNC_HTTP_BLOB_BODY_BYTES`).
    #[must_use]
    pub(crate) fn is_attachment_sync_request(&self, request_id: u64) -> bool {
        self.ops().any(|op| match op {
            PendingHttpOp::AttachmentSync(att) => att.request_id == request_id,
            PendingHttpOp::RemoteWorkflow(wf) => matches!(
                wf.as_ref(),
                crate::remote_tape::RemoteWorkflowOpState::RecoverDetachedAttachments(st)
                    if st.request_id == request_id
            ),
            _ => false,
        })
    }

    /// Marks an in-flight `DocumentSync` or `AttachmentSync` operation as
    /// cancelled when credentials are replaced mid-pass, returning the
    /// lane-typed [`CancelledLiveSync`] target so it re-queues cleanly under
    /// the new executor.
    pub(crate) fn cancel_inflight_live_sync(&mut self) -> Option<CancelledLiveSync> {
        self.http_ops
            .iter_mut()
            .find_map(|flight| flight.op.cancel_live_sync())
    }

    /// Marks an in-flight document or attachment sync as cancelled if it targets
    /// `local_id` or `server_doc_id`, so that a late answer cannot bring back a
    /// locally deleted document.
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
            match &mut flight.op {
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
        match self.timer {
            WakeupTimerState::Armed { timer_id: id, .. } if id == timer_id => {
                self.timer = WakeupTimerState::Idle;
                true
            }
            _ => false,
        }
    }

    fn reconcile_timer(
        &mut self,
        now_ms: u64,
        desired_at_ms: Option<u64>,
        effects: &mut Vec<HostEffect>,
    ) {
        match (self.timer, desired_at_ms) {
            (WakeupTimerState::Idle, None) => {}
            (WakeupTimerState::Armed { timer_id, .. }, None) => {
                self.timer = WakeupTimerState::Idle;
                effects.push(HostEffect::CancelTimer { timer_id });
            }
            (WakeupTimerState::Armed { fire_at_ms, .. }, Some(target)) if fire_at_ms == target => {}
            (prev, Some(target)) => {
                if let WakeupTimerState::Armed { timer_id, .. } = prev {
                    effects.push(HostEffect::CancelTimer { timer_id });
                }
                let timer_id = self.next_timer_id;
                self.next_timer_id = self.next_timer_id.saturating_add(1);
                self.timer = WakeupTimerState::Armed {
                    timer_id,
                    fire_at_ms: target,
                };
                effects.push(HostEffect::ScheduleTimer {
                    timer_id,
                    delay_ms: target.saturating_sub(now_ms),
                });
            }
        }
    }
}
