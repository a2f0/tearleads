//! Explicit closed state machine governing `WasmSyncRuntime`'s in-flight HTTP
//! slot, reconciled wakeup timer, and WebSocket reauth gate.

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::WebSocketState;

use crate::sync_effects::PendingHttpOp;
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
    SessionUpdated,
    WsStateChanged(WebSocketState),
    WsReauthRequired,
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
    http_ops: Vec<PendingHttpOp>,
    timer: WakeupTimerState,
    ws_state: WebSocketState,
    ws_reauth_required: bool,
    next_request_id: u64,
    next_timer_id: u64,
}

impl WasmSyncDriverState {
    #[must_use]
    pub(crate) const fn new() -> Self {
        Self {
            http_ops: Vec::new(),
            timer: WakeupTimerState::Idle,
            ws_state: WebSocketState::Closed,
            ws_reauth_required: false,
            next_request_id: 1,
            next_timer_id: 1,
        }
    }

    #[must_use]
    pub(crate) fn is_http_in_flight(&self) -> bool {
        !self.http_ops.is_empty()
    }

    #[must_use]
    pub(crate) fn has_only_intent_replay_in_flight(&self) -> bool {
        self.http_ops.len() == 1
            && matches!(self.http_ops.first(), Some(PendingHttpOp::IntentReplay(_)))
    }

    #[must_use]
    pub(crate) fn has_discovery_http_in_flight(&self) -> bool {
        self.http_ops.iter().any(|op| {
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
        self.http_ops.iter().any(|op| {
            matches!(
                op,
                PendingHttpOp::IntentReplay(state)
                    if matches!(
                        &state.work,
                        crate::sync_intent_lanes::ReplayWorkItem::Intent(intent)
                            if intent.lane == lane && intent.subject_id == subject_id
                    )
            )
        })
    }

    #[must_use]
    pub(crate) fn pending_http_request_id(&self) -> Option<u64> {
        self.http_ops.first().map(PendingHttpOp::request_id)
    }

    #[must_use]
    pub(crate) fn in_flight_document_sync(&self) -> Option<(&str, &str)> {
        self.http_ops.iter().find_map(|op| match op {
            PendingHttpOp::DocumentSync(doc) if !doc.cancelled => {
                Some((doc.local_id.as_str(), doc.document_id.as_str()))
            }
            _ => None,
        })
    }

    #[must_use]
    pub(crate) fn in_flight_attachment_sync(&self) -> Option<(&str, &str)> {
        self.http_ops.iter().find_map(|op| match op {
            PendingHttpOp::AttachmentSync(att) if !att.cancelled => {
                Some((att.local_id.as_str(), att.document_id.as_str()))
            }
            _ => None,
        })
    }

    #[must_use]
    pub(crate) const fn ws_state(&self) -> WebSocketState {
        self.ws_state
    }

    #[must_use]
    pub(crate) const fn ws_reauth_required(&self) -> bool {
        self.ws_reauth_required
    }

    pub(crate) fn alloc_request_id(&mut self) -> u64 {
        let id = self.next_request_id;
        self.next_request_id = self.next_request_id.saturating_add(1);
        id
    }

    /// Pure state transition producing any timer host effects.
    pub(crate) fn transition(&mut self, event: DriverEvent, effects: &mut Vec<HostEffect>) {
        match event {
            DriverEvent::SessionUpdated => {
                self.ws_reauth_required = false;
            }
            DriverEvent::WsStateChanged(state) => {
                self.ws_state = state;
            }
            DriverEvent::WsReauthRequired => {
                self.ws_reauth_required = true;
            }
            DriverEvent::StartHttp(op) => {
                self.http_ops.push(op);
            }
            DriverEvent::ReconcileTimer {
                now_ms,
                desired_at_ms,
            } => self.reconcile_timer(now_ms, desired_at_ms, effects),
            DriverEvent::SuspendOffline => {
                self.http_ops.clear();
                self.reconcile_timer(0, None, effects);
            }
            DriverEvent::ResetForLogout => {
                self.http_ops.clear();
                self.ws_reauth_required = false;
                self.reconcile_timer(0, None, effects);
            }
        }
    }

    /// Takes all currently in-flight HTTP operations (used on offline/logout).
    pub(crate) fn take_all_http(&mut self) -> Vec<PendingHttpOp> {
        std::mem::take(&mut self.http_ops)
    }

    /// Consumes the matching in-flight HTTP operation.
    pub(crate) fn take_matching_http(&mut self, request_id: u64) -> Option<PendingHttpOp> {
        let idx = self
            .http_ops
            .iter()
            .position(|op| op.request_id() == request_id)?;
        Some(self.http_ops.remove(idx))
    }

    /// Returns `true` when `request_id` belongs to an in-flight `AttachmentSync`
    /// or `RecoverDetachedAttachments` step machine (which may receive raw binary
    /// blob downloads up to `MAX_SYNC_HTTP_BLOB_BODY_BYTES`).
    #[must_use]
    pub(crate) fn is_attachment_sync_request(&self, request_id: u64) -> bool {
        self.http_ops.iter().any(|op| match op {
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
    /// cancelled when credentials are replaced mid-pass, returning
    /// `(is_attachment, local_id, document_id)` so the lane can be cleanly
    /// re-queued under the new executor.
    pub(crate) fn cancel_inflight_live_sync(&mut self) -> Option<(bool, String, String)> {
        for op in &mut self.http_ops {
            match op {
                PendingHttpOp::DocumentSync(doc_op) => {
                    doc_op.cancelled = true;
                    return Some((false, doc_op.local_id.clone(), doc_op.document_id.clone()));
                }
                PendingHttpOp::AttachmentSync(att_op) => {
                    att_op.cancelled = true;
                    return Some((true, att_op.local_id.clone(), att_op.document_id.clone()));
                }
                _ => {}
            }
        }
        None
    }

    /// Marks an in-flight document pull or attachment-list workflow as cancelled
    /// if it targets `local_id` or `server_doc_id` so late delivery cannot return
    /// stale data for a locally deleted document.
    pub(crate) fn cancel_inflight_document_op(
        &mut self,
        local_id: &str,
        server_doc_id: Option<&str>,
    ) {
        let matches =
            |doc_id: &str| doc_id == local_id || server_doc_id.is_some_and(|sid| doc_id == sid);
        for op in &mut self.http_ops {
            match op {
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
                PendingHttpOp::DocumentPullPage(pull) if matches(&pull.frontier.document_id) => {
                    pull.cancelled = true;
                }
                PendingHttpOp::DocumentAttachmentsList(att) if matches(&att.document_id) => {
                    att.cancelled = true;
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
