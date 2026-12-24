//! Target-neutral realtime WebSocket controller enforcing
//! `ContainerInterest.tla`, `RestartProbeConvergence.tla`, and `CatchUpCoordination.tla`.

use tearleads_client::ports::{ClockPort, HttpPort, WebSocketFrame, WebSocketPort, WebSocketState};
use tearleads_client::subsystems::containers::{
    ReconnectRefreshOutcome, ReconnectRefreshState, TreeCatchUpStatus,
};
use tearleads_client::sync::catchup::{CatchUpEvent, CatchUpState, transition_catch_up};
use tearleads_core::canonical::StringSet;

use super::SyncError;
use super::http::SyncHttpClient;
use super::realtime_hints::apply_server_hint_message;
pub use super::realtime_interest::{
    AnnouncedOrganization, InterestContainerNode, RealtimeConnectionState, RealtimeEffects,
    RealtimeOutcomeKind, select_declared_root_ids,
};
use super::realtime_interest::{
    ContainerDeclKind, OrganizationInterest, PendingDeclarations, ReconnectCrawlTracker,
    compute_interest_diff, encode_org_decl, parse_ws_text_frame, reconnect_backoff_delay_ms,
    state_pending_attempts, state_pending_connect_attempt,
};
use super::ws_codec::{
    MAX_WS_MEMBERSHIPS_REVISION_LEN, WsServerMessage, build_events_ws_url, resolve_ws_ticket,
};

/// Stateful realtime WebSocket controller driving ticket auth, interest barriers,
/// catch-up vouching, reconnect refresh backoff, and hint routing.
#[derive(Debug, Clone)]
pub struct RealtimeController {
    pub(super) state: RealtimeConnectionState,
    pub(super) catch_up: CatchUpState,
    pub(super) reconnect: ReconnectCrawlTracker,
    pub(super) declared_containers: StringSet,
    pub(super) pending_acks: PendingDeclarations,
    pub(super) organization: OrganizationInterest,
    desired_organization_id: Option<String>,
    pub(super) applied_memberships_revision: Option<String>,
    next_attempt_id: u64,
    next_declaration_seq: u64,
    pub(super) next_wait_id: u64,
    pub(super) tree_generation: u64,
}

impl Default for RealtimeController {
    fn default() -> Self {
        Self::new()
    }
}

impl RealtimeController {
    /// Creates a new disconnected realtime controller eligible to connect immediately.
    #[must_use]
    pub fn new() -> Self {
        Self {
            state: RealtimeConnectionState::Disconnected {
                next_reconnect_at_ms: 0,
                attempts: 0,
            },
            catch_up: CatchUpState::Idle,
            reconnect: ReconnectCrawlTracker::new(),
            declared_containers: StringSet::new(),
            pending_acks: PendingDeclarations::default(),
            organization: OrganizationInterest::Undeclared,
            desired_organization_id: None,
            applied_memberships_revision: None,
            next_attempt_id: 1,
            next_declaration_seq: 1,
            next_wait_id: 1,
            tree_generation: 0,
        }
    }

    /// Current closed connection state.
    #[must_use]
    pub const fn connection_state(&self) -> &RealtimeConnectionState {
        &self.state
    }

    /// Current `CatchUpCoordination` state (drive turns via [`Self::record_catch_up_event`]).
    #[must_use]
    pub const fn catch_up_state(&self) -> &CatchUpState {
        &self.catch_up
    }

    /// Applies one explicit [`CatchUpEvent`] to `CatchUpState` (`CatchUpCoordination.tla`).
    pub fn record_catch_up_event(&mut self, event: &CatchUpEvent) -> bool {
        let (next, changed) = transition_catch_up(&self.catch_up, event);
        self.catch_up = next;
        changed
    }

    pub(super) fn mark_interest_resync_needed(&mut self) {
        self.pending_acks.mark_resync_requested();
    }

    /// Current `ReconnectRefreshState`.
    #[must_use]
    pub const fn reconnect_refresh_state(&self) -> ReconnectRefreshState {
        self.reconnect.refresh
    }

    /// Earliest reconnect-refresh backoff deadline, if any.
    #[must_use]
    pub const fn next_reconnect_refresh_at_ms(&self) -> Option<u64> {
        self.reconnect.next_retry_at_ms()
    }

    /// Current `TreeCatchUpStatus`.
    #[must_use]
    pub const fn tree_catch_up_status(&self) -> TreeCatchUpStatus {
        self.reconnect.tree_catch_up
    }

    /// Currently declared container root IDs.
    #[must_use]
    pub const fn declared_containers(&self) -> &StringSet {
        &self.declared_containers
    }

    /// Currently applied organization-memberships revision token, if any.
    #[must_use]
    pub fn applied_memberships_revision(&self) -> Option<&str> {
        self.applied_memberships_revision.as_deref()
    }

    /// Updates (or clears) the applied organization-memberships revision token
    /// sent on initial `known_containers` declarations. Out-of-bound values clear
    /// the held revision so the next connect reads `GET /organization-memberships`.
    pub fn set_applied_memberships_revision(&mut self, revision: Option<String>) {
        self.applied_memberships_revision =
            revision.filter(|rev| !rev.is_empty() && rev.len() <= MAX_WS_MEMBERSHIPS_REVISION_LEN);
    }

    /// Returns `true` iff the initial `known_containers_ack` barrier is active.
    #[must_use]
    pub const fn is_acknowledged(&self) -> bool {
        matches!(self.state, RealtimeConnectionState::Acknowledged { .. })
    }

    /// Active in-flight connect attempt ID while `Connecting`/`AwaitingTree`/`DeclaringInitial`.
    #[must_use]
    pub const fn pending_connect_attempt(&self) -> Option<u64> {
        state_pending_connect_attempt(&self.state)
    }

    /// Connects to `/events?ticket=...` if currently `Disconnected` and due.
    /// # Errors
    /// Returns [`SyncError`] if ticket minting or `ws.connect` fails (scheduling backoff).
    pub fn connect_if_due<
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        W: WebSocketPort + ?Sized,
    >(
        &mut self,
        client: &mut SyncHttpClient<'_, H, K>,
        ws: &mut W,
        now_ms: u64,
    ) -> Result<bool, SyncError> {
        let Some(attempts) = self.disconnected_due_attempts(now_ms) else {
            return Ok(false);
        };
        let ticket = resolve_ws_ticket(client).inspect_err(|_| {
            self.schedule_reconnect_backoff(now_ms, attempts);
        })?;
        self.connect_with_ticket(client.api_origin(), &ticket, ws, now_ms)
    }

    /// Connects to `/events?ticket=...` using a resolved ticket when due.
    /// # Errors
    /// Returns [`SyncError`] if URL construction or `ws.connect` fails (scheduling backoff).
    pub fn connect_with_ticket<W: WebSocketPort + ?Sized>(
        &mut self,
        api_origin: &str,
        ticket: &str,
        ws: &mut W,
        now_ms: u64,
    ) -> Result<bool, SyncError> {
        let Some(attempts) = self.disconnected_due_attempts(now_ms) else {
            return Ok(false);
        };
        let url = build_events_ws_url(api_origin, ticket).inspect_err(|_| {
            self.schedule_reconnect_backoff(now_ms, attempts);
        })?;
        if let Err(err) = ws.connect(&url) {
            self.schedule_reconnect_backoff(now_ms, attempts);
            return Err(SyncError::Port(err));
        }
        let attempt = self.next_attempt_id;
        self.next_attempt_id = self.next_attempt_id.saturating_add(1);
        self.declared_containers.clear();
        self.pending_acks.clear();
        self.organization = OrganizationInterest::Undeclared;
        self.state = RealtimeConnectionState::Connecting {
            attempt,
            started_at_ms: now_ms,
            attempts,
        };
        Ok(true)
    }

    /// Schedules reconnect backoff after an external step-driven ticket-minting failure.
    pub fn record_connect_failure(&mut self, now_ms: u64) {
        if let RealtimeConnectionState::Disconnected { attempts, .. } = self.state {
            self.schedule_reconnect_backoff(now_ms, attempts);
        }
    }

    const fn disconnected_due_attempts(&self, now_ms: u64) -> Option<u32> {
        match self.state {
            RealtimeConnectionState::Disconnected {
                next_reconnect_at_ms,
                attempts,
            } if now_ms >= next_reconnect_at_ms => Some(attempts),
            _ => None,
        }
    }

    /// Handles socket opening; waits for `tree_ready` before `known_containers`.
    /// # Errors
    /// Returns [`SyncError`] if sending the initial declaration frame fails.
    pub fn on_socket_open<W: WebSocketPort + ?Sized>(
        &mut self,
        ws: &mut W,
        nodes: &[InterestContainerNode],
        tree_ready: bool,
    ) -> Result<(), SyncError> {
        let RealtimeConnectionState::Connecting {
            attempt, attempts, ..
        } = self.state
        else {
            return Ok(());
        };
        self.state = RealtimeConnectionState::AwaitingTree { attempt, attempts };
        if tree_ready {
            self.sync_interest(ws, nodes, true)?;
        }
        if let Some(org_id) = self.desired_organization_id.clone()
            && self.organization.organization_id() != Some(org_id.as_str())
        {
            let _ = self.declare_organization(ws, Some(&org_id))?;
        }
        Ok(())
    }

    /// Synchronizes local container interest with the open WebSocket:
    /// sends `known_containers.remove` BEFORE `known_containers.add` once acknowledged.
    ///
    /// # Errors
    /// Returns [`SyncError`] if serialization or `ws.send` fails.
    pub fn sync_interest<W: WebSocketPort + ?Sized>(
        &mut self,
        ws: &mut W,
        nodes: &[InterestContainerNode],
        tree_ready: bool,
    ) -> Result<(), SyncError> {
        self.tree_generation = self.tree_generation.saturating_add(1);
        if ws.state() != WebSocketState::Open || !tree_ready {
            return Ok(());
        }
        if self.pending_acks.has_pending() {
            self.pending_acks.mark_resync_requested();
            return Ok(());
        }
        self.pending_acks.clear_resync_requested();
        let current = select_declared_root_ids(nodes);

        match self.state {
            RealtimeConnectionState::AwaitingTree { attempt, attempts } => {
                let ids: Vec<String> = current.iter().cloned().collect();
                let decl_id = self.send_container_decl(ws, ContainerDeclKind::Initial, &ids)?;
                self.declared_containers = current;
                self.state = RealtimeConnectionState::DeclaringInitial {
                    attempt,
                    declaration_id: decl_id,
                    attempts,
                };
            }
            RealtimeConnectionState::Acknowledged { .. } => {
                let (removed, added) = compute_interest_diff(&self.declared_containers, &current);
                if !removed.is_empty() {
                    let _ = self.send_container_decl(ws, ContainerDeclKind::Remove, &removed)?;
                }
                if !added.is_empty() {
                    let _ = self.send_container_decl(ws, ContainerDeclKind::Add, &added)?;
                }
                self.declared_containers = current;
            }
            _ => {}
        }
        Ok(())
    }

    /// Declares active organization read-model interest (`known_organizations`).
    ///
    /// # Errors
    /// Returns [`SyncError`] on invalid frame or socket send error.
    pub fn declare_organization<W: WebSocketPort + ?Sized>(
        &mut self,
        ws: &mut W,
        organization_id: Option<&str>,
    ) -> Result<Option<String>, SyncError> {
        if ws.state() != WebSocketState::Open {
            return Ok(None);
        }
        let decl_id = self.alloc_declaration_id("org-interest");
        let frame = encode_org_decl(&decl_id, organization_id)?;
        ws.send(WebSocketFrame::Text(frame))?;
        self.organization = OrganizationInterest::declared(organization_id, &decl_id);
        Ok(Some(decl_id))
    }

    /// Updates the desired organization read-model subscription and immediately
    /// sends `known_organizations` when the socket is already open and the
    /// declared organization differs.
    ///
    /// # Errors
    /// Returns [`SyncError`] on invalid frame or socket send error.
    pub fn set_desired_organization<W: WebSocketPort + ?Sized>(
        &mut self,
        ws: &mut W,
        organization_id: Option<&str>,
    ) -> Result<Option<String>, SyncError> {
        self.desired_organization_id = organization_id.map(str::to_owned);
        if ws.state() != WebSocketState::Open
            || self.organization.organization_id() == organization_id
        {
            return Ok(None);
        }
        self.declare_organization(ws, organization_id)
    }

    /// Processes one incoming WebSocket frame, failing closed on malformed/binary frames.
    ///
    /// # Errors
    /// Returns [`SyncError`] only if a triggered re-declaration write to `ws` fails.
    pub fn on_ws_frame<W: WebSocketPort + ?Sized>(
        &mut self,
        ws: &mut W,
        frame: &WebSocketFrame,
        nodes: &[InterestContainerNode],
        tree_ready: bool,
    ) -> Result<RealtimeEffects, SyncError> {
        self.on_ws_frame_with_nodes(ws, frame, tree_ready, || Ok(nodes.to_vec()))
    }

    /// Processes one incoming WebSocket frame, loading container interest nodes lazily
    /// via `load_nodes` only when an acknowledgement triggers an immediate re-sync.
    ///
    /// Server invalidation hints carry no authoritative state (they only trigger
    /// HTTP reconciliation or projection eviction), so applying early hints before
    /// `Acknowledged` is idempotent and safe alongside the initial ack root crawl.
    ///
    /// # Errors
    /// Returns [`SyncError`] if `load_nodes` or a triggered re-declaration write fails.
    pub fn on_ws_frame_with_nodes<W, F>(
        &mut self,
        ws: &mut W,
        frame: &WebSocketFrame,
        tree_ready: bool,
        load_nodes: F,
    ) -> Result<RealtimeEffects, SyncError>
    where
        W: WebSocketPort + ?Sized,
        F: FnOnce() -> Result<Vec<InterestContainerNode>, SyncError>,
    {
        let mut effects = RealtimeEffects::default();
        let Some(msg) = parse_ws_text_frame(frame) else {
            effects.outcome = RealtimeOutcomeKind::DroppedMalformed;
            return Ok(effects);
        };
        self.note_organization(&msg);
        match msg {
            WsServerMessage::KnownContainersAck {
                container_ids,
                declaration_id,
                organization_memberships_revision,
            } => self.handle_containers_ack(
                ws,
                super::realtime_hints::ContainersAck {
                    declaration_id: &declaration_id,
                    accepted_ids: &container_ids,
                    memberships_revision: organization_memberships_revision.as_deref(),
                },
                tree_ready,
                load_nodes,
                &mut effects,
            )?,
            WsServerMessage::ResyncRequired { container_ids } => {
                for cid in container_ids {
                    self.declared_containers.remove(&cid);
                    self.pending_acks.invalidate(&cid);
                    effects.reconcile_container_ids.insert(cid);
                }
            }
            other => apply_server_hint_message(other, &mut effects),
        }
        Ok(effects)
    }

    /// Handles socket closure and arms exponential reconnect backoff (`1s..60s`).
    ///
    /// The close code never decides whether the session is still good: `1013`
    /// also means an overloaded hub, and after `1008` the reconnect's
    /// `POST /auth/ws-ticket` answers `401 session_refresh_required`.
    pub fn on_socket_close(&mut self, now_ms: u64) {
        if matches!(self.state, RealtimeConnectionState::Closed) {
            return;
        }
        let prev_attempts = state_pending_attempts(&self.state);
        self.declared_containers.clear();
        self.pending_acks.clear();
        self.reconnect.on_socket_close();
        self.organization = OrganizationInterest::Undeclared;
        self.schedule_reconnect_backoff(now_ms, prev_attempts);
    }

    /// Advances `ReconnectRefreshState::Backoff` -> `Pending` once the backoff
    /// deadline expires, returning `true` when the caller should re-queue a root crawl.
    pub fn poll_reconnect_refresh_retry(&mut self, now_ms: u64) -> bool {
        self.reconnect.poll_retry(now_ms)
    }

    /// Records completion of a tagged root reconnect crawl (`crawl_id`), arming
    /// backoff retry deadlines on retryable outcomes or settling catch-up on completion.
    pub fn record_reconnect_crawl_finished(
        &mut self,
        crawl_id: u64,
        outcome: ReconnectRefreshOutcome,
        complete: bool,
        now_ms: u64,
    ) {
        if self
            .reconnect
            .finish_crawl(crawl_id, outcome, complete, now_ms)
            && let RealtimeConnectionState::Acknowledged { wait_id, .. } = self.state
        {
            let _ = self.record_catch_up_event(&CatchUpEvent::CrawlSettled { wait_id });
        }
    }

    /// Starts a root reconnect crawl and returns its monotonic tag for
    /// [`Self::record_reconnect_crawl_finished`].
    pub fn record_reconnect_crawl_started(&mut self) -> u64 {
        self.reconnect.start_crawl()
    }

    /// Releases a root reconnect crawl that was cut short, not refused.
    pub fn record_reconnect_crawl_interrupted(&mut self, crawl_id: u64) {
        self.reconnect.interrupt_crawl(crawl_id);
    }

    /// Closes the socket and transitions permanently to `Closed`.
    pub fn stop<W: WebSocketPort + ?Sized>(&mut self, ws: &mut W) {
        ws.close(Some(1000), Some("client stopped"));
        self.state = RealtimeConnectionState::Closed;
        self.declared_containers.clear();
        self.pending_acks.clear();
        self.organization = OrganizationInterest::Undeclared;
        self.applied_memberships_revision = None;
        let _ = self.record_catch_up_event(&CatchUpEvent::Stopped);
        self.reconnect.on_stop();
    }

    /// Clears reconnect backoff while `Disconnected` so the next tick retries immediately.
    pub const fn clear_reconnect_backoff(&mut self) {
        self.state.clear_reconnect_backoff();
    }

    /// Suspends realtime for offline mode (closes socket, resets `Disconnected`
    /// with zero backoff) without transitioning to terminal `Closed`.
    pub fn suspend_for_offline<W: WebSocketPort + ?Sized>(&mut self, ws: &mut W) {
        if matches!(self.state, RealtimeConnectionState::Closed) {
            return;
        }
        ws.close(Some(1000), Some("offline"));
        self.declared_containers.clear();
        self.pending_acks.clear();
        self.organization = OrganizationInterest::Undeclared;
        self.reconnect.on_socket_close();
        self.state = RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms: 0,
            attempts: 0,
        };
    }

    pub(super) fn alloc_declaration_id(&mut self, prefix: &str) -> String {
        let seq = self.next_declaration_seq;
        self.next_declaration_seq = self.next_declaration_seq.saturating_add(1);
        format!("{prefix}-{seq}")
    }

    fn schedule_reconnect_backoff(&mut self, now_ms: u64, prev_attempts: u32) {
        let delay = reconnect_backoff_delay_ms(prev_attempts);
        self.state = RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms: now_ms.saturating_add(delay),
            attempts: prev_attempts.saturating_add(1),
        };
    }
}
