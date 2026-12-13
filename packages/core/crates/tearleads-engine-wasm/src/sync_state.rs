//! Explicit closed state machine governing `WasmSyncRuntime`'s in-flight HTTP
//! slot, reconciled wakeup timer, and WebSocket reauth gate.

use std::collections::BTreeSet;

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::WebSocketState;

use crate::sync_effects::PendingHttpOp;

/// Closed state of the single in-flight HTTP request slot.
#[derive(Debug)]
pub(crate) enum PendingHttpState {
    Idle,
    InFlight(PendingHttpOp),
}

impl PendingHttpState {
    #[must_use]
    pub(crate) const fn is_in_flight(&self) -> bool {
        matches!(self, Self::InFlight(_))
    }

    #[must_use]
    pub(crate) fn request_id(&self) -> Option<u64> {
        match self {
            Self::Idle => None,
            Self::InFlight(op) => Some(op.request_id()),
        }
    }
}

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
    ResetForLogout,
}

/// Explicit driver state for `WasmSyncRuntime` I/O effects.
#[derive(Debug)]
pub(crate) struct WasmSyncDriverState {
    http: PendingHttpState,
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
            http: PendingHttpState::Idle,
            timer: WakeupTimerState::Idle,
            ws_state: WebSocketState::Closed,
            ws_reauth_required: false,
            next_request_id: 1,
            next_timer_id: 1,
        }
    }

    #[must_use]
    pub(crate) const fn is_http_in_flight(&self) -> bool {
        self.http.is_in_flight()
    }

    #[must_use]
    pub(crate) fn pending_http_request_id(&self) -> Option<u64> {
        self.http.request_id()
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
                self.http = PendingHttpState::InFlight(op);
            }
            DriverEvent::ReconcileTimer {
                now_ms,
                desired_at_ms,
            } => self.reconcile_timer(now_ms, desired_at_ms, effects),
            DriverEvent::ResetForLogout => {
                self.http = PendingHttpState::Idle;
                self.ws_reauth_required = false;
                self.reconcile_timer(0, None, effects);
            }
        }
    }

    /// Takes any currently in-flight HTTP operation regardless of request ID
    /// (used on logout to surface a cancellation result for caller workflows).
    pub(crate) fn take_any_http(&mut self) -> Option<PendingHttpOp> {
        match std::mem::replace(&mut self.http, PendingHttpState::Idle) {
            PendingHttpState::Idle => None,
            PendingHttpState::InFlight(op) => Some(op),
        }
    }

    /// Consumes the matching in-flight HTTP operation (`Idle` on match).
    pub(crate) fn take_matching_http(&mut self, request_id: u64) -> Option<PendingHttpOp> {
        if self.http.request_id() != Some(request_id) {
            return None;
        }
        match std::mem::replace(&mut self.http, PendingHttpState::Idle) {
            PendingHttpState::Idle => None,
            PendingHttpState::InFlight(op) => Some(op),
        }
    }

    /// Returns `true` when `request_id` belongs to an in-flight `AttachmentSync`
    /// step machine (which may receive raw binary blob downloads up to
    /// `MAX_SYNC_HTTP_BLOB_BODY_BYTES`).
    #[must_use]
    pub(crate) fn is_attachment_sync_request(&self, request_id: u64) -> bool {
        matches!(
            &self.http,
            PendingHttpState::InFlight(PendingHttpOp::AttachmentSync(op))
                if op.request_id == request_id
        )
    }

    /// Marks an in-flight `DocumentSync` or `AttachmentSync` operation as
    /// cancelled when credentials are replaced mid-pass, returning
    /// `(is_attachment, local_id, document_id)` so the lane can be cleanly
    /// re-queued under the new executor.
    pub(crate) fn cancel_inflight_live_sync(&mut self) -> Option<(bool, String, String)> {
        let PendingHttpState::InFlight(op) = &mut self.http else {
            return None;
        };
        match op {
            PendingHttpOp::DocumentSync(doc_op) => {
                doc_op.cancelled = true;
                Some((false, doc_op.local_id.clone(), doc_op.document_id.clone()))
            }
            PendingHttpOp::AttachmentSync(att_op) => {
                att_op.cancelled = true;
                Some((true, att_op.local_id.clone(), att_op.document_id.clone()))
            }
            _ => None,
        }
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
        if let PendingHttpState::InFlight(op) = &mut self.http {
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

/// Recorded confirmation of a completed root (and optional root-child) listing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RootListingConfirmation {
    pub(crate) generation: u64,
    pub(crate) confirmed_at: String,
}

/// Closed state machine governing `syncRefreshRootLane` settlement (`#3946`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) enum RootListingRefreshState {
    #[default]
    Idle,
    Refreshing {
        awaiting_root_lane: bool,
        pending_child_root_ids: BTreeSet<String>,
        confirm_child_listing: bool,
        include_child_listing: bool,
        organization_id: Option<String>,
        prior: Option<RootListingConfirmation>,
    },
    Confirmed(RootListingConfirmation),
}

impl RootListingRefreshState {
    #[must_use]
    pub(crate) const fn confirmed(&self) -> Option<&RootListingConfirmation> {
        match self {
            Self::Idle => None,
            Self::Refreshing { prior, .. } => prior.as_ref(),
            Self::Confirmed(c) => Some(c),
        }
    }

    #[must_use]
    pub(crate) const fn is_confirmed(&self) -> bool {
        self.confirmed().is_some()
    }

    #[must_use]
    pub(crate) const fn confirmed_generation(&self) -> u64 {
        match self.confirmed() {
            Some(c) => c.generation,
            None => 0,
        }
    }

    #[must_use]
    pub(crate) fn confirmed_at(&self) -> Option<&str> {
        self.confirmed().map(|c| c.confirmed_at.as_str())
    }

    #[must_use]
    pub(crate) const fn is_refresh_in_progress(&self) -> bool {
        matches!(self, Self::Refreshing { .. })
    }

    #[must_use]
    pub(crate) fn organization_filter(&self) -> Option<&str> {
        match self {
            Self::Refreshing {
                organization_id, ..
            } => organization_id.as_deref(),
            Self::Idle | Self::Confirmed(_) => None,
        }
    }

    #[must_use]
    pub(crate) const fn should_crawl_discovered_roots(&self) -> bool {
        match self {
            Self::Refreshing {
                confirm_child_listing,
                include_child_listing,
                ..
            } => *confirm_child_listing || *include_child_listing,
            Self::Idle | Self::Confirmed(_) => false,
        }
    }

    fn into_prior(self) -> Option<RootListingConfirmation> {
        match self {
            Self::Idle => None,
            Self::Refreshing { prior, .. } => prior,
            Self::Confirmed(c) => Some(c),
        }
    }
}

/// Typed events transitioning [`RootListingRefreshState`].
pub(crate) enum RootListingRefreshEvent {
    BeginRefresh {
        confirm_child_listing: bool,
        include_child_listing: bool,
        organization_id: Option<String>,
        known_root_ids: BTreeSet<String>,
    },
    ParentLaneSucceeded {
        parent_id: Option<String>,
        discovered_root_ids: BTreeSet<String>,
        confirmed_at: String,
    },
    ParentLaneFailed {
        parent_id: Option<String>,
    },
    Reset,
}

/// Pure transition function for [`RootListingRefreshState`].
///
/// Unrequested top-level root crawls (such as initial boot or WebSocket reconnect
/// refreshes while `Idle` or `Confirmed`) advance top-level root confirmation
/// without waiting on child listings. Callers that require confirmed root-child
/// listings before promoting local system slots (`#3946`) issue
/// `BeginRefresh { confirm_child_listing: true, .. }` via `syncRefreshRootLane`.
#[must_use]
pub(crate) fn transition_root_listing_refresh(
    state: RootListingRefreshState,
    event: RootListingRefreshEvent,
) -> RootListingRefreshState {
    match event {
        RootListingRefreshEvent::Reset => RootListingRefreshState::Idle,
        RootListingRefreshEvent::BeginRefresh {
            confirm_child_listing,
            include_child_listing,
            organization_id,
            known_root_ids,
        } => {
            let prior = state.into_prior();
            RootListingRefreshState::Refreshing {
                awaiting_root_lane: true,
                pending_child_root_ids: if confirm_child_listing {
                    known_root_ids
                } else {
                    BTreeSet::new()
                },
                confirm_child_listing,
                include_child_listing,
                organization_id,
                prior,
            }
        }
        RootListingRefreshEvent::ParentLaneSucceeded {
            parent_id,
            discovered_root_ids,
            confirmed_at,
        } => match state {
            RootListingRefreshState::Refreshing {
                mut awaiting_root_lane,
                mut pending_child_root_ids,
                confirm_child_listing,
                include_child_listing,
                organization_id,
                prior,
            } => {
                if let Some(pid) = parent_id {
                    let _ = pending_child_root_ids.remove(&pid);
                } else {
                    awaiting_root_lane = false;
                    if confirm_child_listing {
                        pending_child_root_ids.extend(discovered_root_ids);
                    }
                }
                if !awaiting_root_lane && pending_child_root_ids.is_empty() {
                    let generation = prior.map_or(1, |c| c.generation.saturating_add(1));
                    RootListingRefreshState::Confirmed(RootListingConfirmation {
                        generation,
                        confirmed_at,
                    })
                } else {
                    RootListingRefreshState::Refreshing {
                        awaiting_root_lane,
                        pending_child_root_ids,
                        confirm_child_listing,
                        include_child_listing,
                        organization_id,
                        prior,
                    }
                }
            }
            RootListingRefreshState::Idle if parent_id.is_none() => {
                RootListingRefreshState::Confirmed(RootListingConfirmation {
                    generation: 1,
                    confirmed_at,
                })
            }
            RootListingRefreshState::Confirmed(prev) if parent_id.is_none() => {
                RootListingRefreshState::Confirmed(RootListingConfirmation {
                    generation: prev.generation.saturating_add(1),
                    confirmed_at,
                })
            }
            other => other,
        },
        RootListingRefreshEvent::ParentLaneFailed { parent_id } => match state {
            RootListingRefreshState::Refreshing {
                awaiting_root_lane,
                ref pending_child_root_ids,
                ref prior,
                ..
            } if parent_id.as_deref().map_or(awaiting_root_lane, |pid| {
                pending_child_root_ids.contains(pid)
            }) =>
            {
                prior.clone().map_or(
                    RootListingRefreshState::Idle,
                    RootListingRefreshState::Confirmed,
                )
            }
            other => other,
        },
    }
}
