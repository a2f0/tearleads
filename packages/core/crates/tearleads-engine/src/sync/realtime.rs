//! Target-neutral realtime WebSocket controller over [`WebSocketPort`]
//! enforcing `ContainerInterest.tla`, `RestartProbeConvergence.tla`, and
//! `CatchUpCoordination.tla`.

use std::collections::BTreeSet;

use tearleads_client::ports::{ClockPort, HttpPort, WebSocketFrame, WebSocketPort, WebSocketState};
use tearleads_client::subsystems::containers::{
    ReconnectRefreshEvent, ReconnectRefreshOutcome, ReconnectRefreshState, TreeCatchUpStatus,
    transition_reconnect_refresh, transition_tree_catch_up,
};
use tearleads_client::sync::catchup::{CatchUpEvent, CatchUpState, transition_catch_up};

use super::SyncError;
use super::http::SyncHttpClient;
use super::realtime_interest::{
    ContainerDeclKind, PendingDeclarations, apply_server_hint_message, encode_container_decl,
    encode_org_decl, reconnect_backoff_delay_ms,
};
pub use super::realtime_interest::{
    InterestContainerNode, RealtimeConnectionState, RealtimeEffects, RealtimeOutcomeKind,
    select_declared_root_ids,
};
use super::ws_codec::{
    MAX_WS_KNOWN_CONTAINERS, WsServerMessage, build_events_ws_url, parse_ws_server_message,
    resolve_ws_ticket,
};

/// Stateful realtime WebSocket controller driving ticket auth, prioritized
/// container-interest declaration, acknowledgement barriers, catch-up vouching,
/// reconnect refresh backoff, and hint routing.
#[derive(Debug, Clone)]
pub struct RealtimeController {
    state: RealtimeConnectionState,
    catch_up: CatchUpState,
    reconnect_refresh: ReconnectRefreshState,
    tree_catch_up: TreeCatchUpStatus,
    declared_containers: BTreeSet<String>,
    pending_acks: PendingDeclarations,
    declared_organization_id: Option<String>,
    next_attempt_id: u64,
    next_declaration_seq: u64,
    next_wait_id: u64,
    next_reconnect_crawl_id: u64,
    active_reconnect_crawl_id: Option<u64>,
    tree_generation: u64,
    sync_requested_while_pending: bool,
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
            reconnect_refresh: ReconnectRefreshState::Idle,
            tree_catch_up: TreeCatchUpStatus::None,
            declared_containers: BTreeSet::new(),
            pending_acks: PendingDeclarations::default(),
            declared_organization_id: None,
            next_attempt_id: 1,
            next_declaration_seq: 1,
            next_wait_id: 1,
            next_reconnect_crawl_id: 1,
            active_reconnect_crawl_id: None,
            tree_generation: 0,
            sync_requested_while_pending: false,
        }
    }

    /// Current closed connection state.
    #[must_use]
    pub const fn connection_state(&self) -> &RealtimeConnectionState {
        &self.state
    }

    /// Current `CatchUpCoordination` state.
    #[must_use]
    pub const fn catch_up_state(&self) -> &CatchUpState {
        &self.catch_up
    }

    /// Current `ReconnectRefreshState`.
    #[must_use]
    pub const fn reconnect_refresh_state(&self) -> ReconnectRefreshState {
        self.reconnect_refresh
    }

    /// Current `TreeCatchUpStatus`.
    #[must_use]
    pub const fn tree_catch_up_status(&self) -> TreeCatchUpStatus {
        self.tree_catch_up
    }

    /// Currently declared container root IDs.
    #[must_use]
    pub const fn declared_containers(&self) -> &BTreeSet<String> {
        &self.declared_containers
    }

    /// Returns `true` iff the initial `known_containers_ack` barrier is active.
    #[must_use]
    pub const fn is_acknowledged(&self) -> bool {
        matches!(self.state, RealtimeConnectionState::Acknowledged { .. })
    }

    /// Active in-flight connect attempt ID while `Connecting`/`AwaitingTree`/`DeclaringInitial`.
    #[must_use]
    pub const fn pending_connect_attempt(&self) -> Option<u64> {
        match self.state {
            RealtimeConnectionState::Connecting { attempt, .. }
            | RealtimeConnectionState::AwaitingTree { attempt, .. }
            | RealtimeConnectionState::DeclaringInitial { attempt, .. } => Some(attempt),
            RealtimeConnectionState::Disconnected { .. }
            | RealtimeConnectionState::Acknowledged { .. }
            | RealtimeConnectionState::Closed => None,
        }
    }

    /// Connects to `/events?ticket=...` if currently `Disconnected` and
    /// `now_ms >= next_reconnect_at_ms`. Returns `Ok(true)` if `ws.connect` was called.
    ///
    /// # Errors
    /// Returns [`SyncError`] if ticket minting or `ws.connect` fails (scheduling backoff).
    pub fn connect_if_due<H, K, W>(
        &mut self,
        client: &mut SyncHttpClient<'_, H, K>,
        ws: &mut W,
        now_ms: u64,
    ) -> Result<bool, SyncError>
    where
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        W: WebSocketPort + ?Sized,
    {
        let RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms,
            attempts,
        } = self.state
        else {
            return Ok(false);
        };
        if now_ms < next_reconnect_at_ms {
            return Ok(false);
        }
        let ticket = match resolve_ws_ticket(client) {
            Ok(t) => t,
            Err(err) => {
                self.schedule_reconnect_backoff(now_ms, attempts);
                return Err(err);
            }
        };
        let url = build_events_ws_url(client.api_origin(), &ticket)?;
        if let Err(err) = ws.connect(&url) {
            self.schedule_reconnect_backoff(now_ms, attempts);
            return Err(SyncError::Port(err));
        }
        let attempt = self.next_attempt_id;
        self.next_attempt_id = self.next_attempt_id.saturating_add(1);
        self.declared_containers.clear();
        self.pending_acks.clear();
        self.sync_requested_while_pending = false;
        self.state = RealtimeConnectionState::Connecting {
            attempt,
            started_at_ms: now_ms,
            attempts,
        };
        Ok(true)
    }

    /// Handles socket opening. Waits for `tree_ready == true` before sending the
    /// initial `known_containers` barrier (`RestartProbeConvergence.tla`).
    ///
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
            self.sync_requested_while_pending = true;
            return Ok(());
        }
        self.sync_requested_while_pending = false;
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
                let removed: Vec<String> = self
                    .declared_containers
                    .difference(&current)
                    .cloned()
                    .collect();
                let added: Vec<String> = current
                    .difference(&self.declared_containers)
                    .cloned()
                    .collect();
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
        self.declared_organization_id = organization_id.map(str::to_owned);
        Ok(Some(decl_id))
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
        let mut effects = RealtimeEffects::default();
        let WebSocketFrame::Text(text) = frame else {
            effects.outcome = RealtimeOutcomeKind::DroppedMalformed;
            return Ok(effects);
        };
        let Ok(msg) = parse_ws_server_message(text) else {
            effects.outcome = RealtimeOutcomeKind::DroppedMalformed;
            return Ok(effects);
        };
        self.route_server_message(ws, msg, nodes, tree_ready, &mut effects)?;
        Ok(effects)
    }

    /// Handles socket closure (`1008` session revoked, `1013` session unverified,
    /// or transient disconnect) and arms exponential reconnect backoff (`1s..60s`).
    pub fn on_socket_close(&mut self, code: Option<u16>, now_ms: u64) -> RealtimeEffects {
        let mut effects = RealtimeEffects::default();
        if matches!(self.state, RealtimeConnectionState::Closed) {
            return effects;
        }
        let prev_attempts = match self.state {
            RealtimeConnectionState::Disconnected { attempts, .. }
            | RealtimeConnectionState::Connecting { attempts, .. }
            | RealtimeConnectionState::AwaitingTree { attempts, .. }
            | RealtimeConnectionState::DeclaringInitial { attempts, .. } => attempts,
            RealtimeConnectionState::Acknowledged { .. } | RealtimeConnectionState::Closed => 0,
        };
        if matches!(code, Some(1008 | 1013)) {
            effects.outcome = RealtimeOutcomeKind::NeedsSessionReauth;
        }
        self.declared_containers.clear();
        self.pending_acks.clear();
        self.declared_organization_id = None;
        self.sync_requested_while_pending = false;
        self.schedule_reconnect_backoff(now_ms, prev_attempts);
        effects
    }

    /// Records completion of a tagged root reconnect crawl (`crawl_id`), advancing
    /// `TreeCatchUpStatus`, `ReconnectRefreshState`, and `CatchUpState` only when
    /// `crawl_id` matches the active crawl.
    pub fn record_reconnect_crawl_finished(
        &mut self,
        crawl_id: u64,
        outcome: ReconnectRefreshOutcome,
        complete: bool,
    ) {
        let same_crawl = self.active_reconnect_crawl_id == Some(crawl_id);
        let t = transition_reconnect_refresh(
            self.reconnect_refresh,
            ReconnectRefreshEvent::Finish {
                same_crawl,
                outcome,
            },
        );
        self.reconnect_refresh = t.next;
        if same_crawl {
            self.active_reconnect_crawl_id = None;
            let (next_tree, _) = transition_tree_catch_up(self.tree_catch_up, false, complete);
            self.tree_catch_up = next_tree;
            if complete && let RealtimeConnectionState::Acknowledged { wait_id, .. } = self.state {
                let (next_cu, _) =
                    transition_catch_up(&self.catch_up, &CatchUpEvent::CrawlSettled { wait_id });
                self.catch_up = next_cu;
            }
        }
    }

    /// Starts a root reconnect crawl and returns its monotonic tag for
    /// [`Self::record_reconnect_crawl_finished`].
    pub fn record_reconnect_crawl_started(&mut self) -> u64 {
        let crawl_id = self.next_reconnect_crawl_id;
        self.next_reconnect_crawl_id = self.next_reconnect_crawl_id.saturating_add(1);
        let t = transition_reconnect_refresh(self.reconnect_refresh, ReconnectRefreshEvent::Start);
        self.reconnect_refresh = t.next;
        if t.use_event_crawl {
            self.active_reconnect_crawl_id = Some(crawl_id);
        }
        crawl_id
    }

    /// Closes the socket and transitions permanently to `Closed`.
    pub fn stop<W: WebSocketPort + ?Sized>(&mut self, ws: &mut W) {
        ws.close(Some(1000), Some("client stopped"));
        self.state = RealtimeConnectionState::Closed;
        self.active_reconnect_crawl_id = None;
        self.declared_containers.clear();
        self.pending_acks.clear();
        let (next_cu, _) = transition_catch_up(&self.catch_up, &CatchUpEvent::Stopped);
        self.catch_up = next_cu;
        let t =
            transition_reconnect_refresh(self.reconnect_refresh, ReconnectRefreshEvent::Disposed);
        self.reconnect_refresh = t.next;
    }

    fn route_server_message<W: WebSocketPort + ?Sized>(
        &mut self,
        ws: &mut W,
        msg: WsServerMessage,
        nodes: &[InterestContainerNode],
        tree_ready: bool,
        effects: &mut RealtimeEffects,
    ) -> Result<(), SyncError> {
        match msg {
            WsServerMessage::KnownContainersAck {
                container_ids,
                declaration_id,
            } => self.handle_containers_ack(
                ws,
                &declaration_id,
                &container_ids,
                nodes,
                tree_ready,
                effects,
            )?,
            WsServerMessage::ResyncRequired { container_ids } => {
                for cid in container_ids {
                    self.declared_containers.remove(&cid);
                    self.pending_acks.invalidate(&cid);
                    effects.reconcile_container_ids.insert(cid);
                }
            }
            other => apply_server_hint_message(other, effects),
        }
        Ok(())
    }

    fn handle_containers_ack<W: WebSocketPort + ?Sized>(
        &mut self,
        ws: &mut W,
        declaration_id: &str,
        accepted_ids: &[String],
        nodes: &[InterestContainerNode],
        tree_ready: bool,
        effects: &mut RealtimeEffects,
    ) -> Result<(), SyncError> {
        let (processed, retry) = self.pending_acks.apply_ack(
            declaration_id,
            accepted_ids,
            &mut self.declared_containers,
            self.tree_generation,
        );
        if !processed {
            return Ok(());
        }
        if let RealtimeConnectionState::DeclaringInitial {
            attempt,
            declaration_id: ref expected_id,
            ..
        } = self.state
            && expected_id == declaration_id
        {
            let wait_id = self.next_wait_id;
            self.next_wait_id = self.next_wait_id.saturating_add(1);
            self.state = RealtimeConnectionState::Acknowledged { attempt, wait_id };
            let (next_cu, _) =
                transition_catch_up(&self.catch_up, &CatchUpEvent::Acknowledged { wait_id });
            self.catch_up = next_cu;
            let (next_tree, _) = transition_tree_catch_up(self.tree_catch_up, true, false);
            self.tree_catch_up = next_tree;
            let t = transition_reconnect_refresh(
                self.reconnect_refresh,
                ReconnectRefreshEvent::Acknowledged,
            );
            self.reconnect_refresh = t.next;
            effects.outcome = RealtimeOutcomeKind::InitialAcknowledged;
            effects.crawl_root_lane = true;
        }
        if retry || self.sync_requested_while_pending {
            self.sync_interest(ws, nodes, tree_ready)?;
        }
        Ok(())
    }

    fn send_container_decl<W: WebSocketPort + ?Sized>(
        &mut self,
        ws: &mut W,
        kind: ContainerDeclKind,
        container_ids: &[String],
    ) -> Result<String, SyncError> {
        let bounded: Vec<String> = container_ids
            .iter()
            .take(MAX_WS_KNOWN_CONTAINERS)
            .cloned()
            .collect();
        let decl_id = self.alloc_declaration_id("container-interest");
        let encoded = encode_container_decl(kind, &decl_id, &bounded)?;
        ws.send(WebSocketFrame::Text(encoded))?;
        self.pending_acks
            .register(&decl_id, &bounded, self.tree_generation);
        Ok(decl_id)
    }

    fn alloc_declaration_id(&mut self, prefix: &str) -> String {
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
