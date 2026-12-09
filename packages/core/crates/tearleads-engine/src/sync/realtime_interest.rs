//! Prioritized container-interest root selection, pending acknowledgement
//! correlation (`ContainerInterestAcknowledgments`), connection state types,
//! and realtime frame routing effects (`ContainerInterest.tla`,
//! `RestartProbeConvergence.tla`).

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::ports::WebSocketFrame;
use tearleads_client::subsystems::containers::{
    RECONNECT_FIRST_DELAY_MS, RECONNECT_MAX_RETRY_MS, ReconnectRefreshEvent,
    ReconnectRefreshOutcome, ReconnectRefreshState, TreeCatchUpStatus,
    transition_reconnect_refresh, transition_tree_catch_up,
};

use super::SyncError;
use super::ws_codec::{
    DocumentMutationHintKind, MAX_WS_KNOWN_CONTAINERS, WsClientDeclaration, WsServerMessage,
    parse_ws_server_message,
};

/// Minimal container tree node view needed for prioritized WS root declaration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InterestContainerNode {
    /// Container ID.
    pub id: String,
    /// Parent container ID (`None` for top-level roots).
    pub parent_id: Option<String>,
    /// Whether this container was directly granted on the caller's root lane.
    pub root_lane_member: bool,
}

/// Closed lifecycle state of the realtime `/events` WebSocket connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RealtimeConnectionState {
    /// Disconnected; reconnect eligible at `next_reconnect_at_ms`.
    Disconnected {
        /// Earliest Unix epoch ms to attempt the next connection.
        next_reconnect_at_ms: u64,
        /// Consecutive reconnect attempt counter.
        attempts: u32,
    },
    /// WebSocket handshake in flight for `attempt`.
    Connecting {
        /// Monotonic connect attempt identifier.
        attempt: u64,
        /// Timestamp when connect started.
        started_at_ms: u64,
        /// Consecutive unacknowledged reconnect attempt counter.
        attempts: u32,
    },
    /// Socket is open, waiting for local container tree hydration before
    /// declaring `known_containers` (`RestartProbeConvergence.tla`).
    AwaitingTree {
        /// Active connect attempt identifier.
        attempt: u64,
        /// Consecutive unacknowledged reconnect attempt counter.
        attempts: u32,
    },
    /// Initial `known_containers` frame sent; waiting for matching `known_containers_ack`.
    DeclaringInitial {
        /// Active connect attempt identifier.
        attempt: u64,
        /// Correlation ID expected in `known_containers_ack`.
        declaration_id: String,
        /// Consecutive unacknowledged reconnect attempt counter.
        attempts: u32,
    },
    /// Ordering barrier established; hints and incremental diffs are active.
    Acknowledged {
        /// Active connect attempt identifier.
        attempt: u64,
        /// Active catch-up wait handle identifier.
        wait_id: u64,
    },
    /// Explicitly stopped / disposed.
    Closed,
}

/// Closed mutually-exclusive outcome classification of one realtime event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RealtimeOutcomeKind {
    /// Normal event or no special lifecycle transition.
    #[default]
    Normal,
    /// Initial `known_containers_ack` barrier just latched.
    InitialAcknowledged,
    /// Socket closed with `1008`/`1013` (session revoked/unverified).
    NeedsSessionReauth,
    /// Incoming frame was malformed, binary, or unknown and dropped fail-closed.
    DroppedMalformed,
}

/// Structured invalidation & reconciliation actions produced by processing
/// WebSocket lifecycle transitions or incoming frames.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RealtimeEffects {
    /// Closed lifecycle/frame outcome (`Normal`, `InitialAcknowledged`, `NeedsSessionReauth`, `DroppedMalformed`).
    pub outcome: RealtimeOutcomeKind,
    /// Whether a root-lane container crawl is owed (`SharedWithYou` or initial ack).
    pub crawl_root_lane: bool,
    /// Container parent/document lanes needing HTTP reconciliation.
    pub reconcile_container_ids: BTreeSet<String>,
    /// Container IDs whose cached writer projections must be evicted (`container_path_changed`).
    pub evict_writer_projection_container_ids: BTreeSet<String>,
    /// Server document IDs needing pull/reconciliation.
    pub sync_document_ids: BTreeSet<String>,
    /// Server document IDs hinted as purged (`document.purge`).
    pub purge_hint_document_ids: BTreeSet<String>,
    /// `true` when `organization_memberships_changed` arrived.
    pub refresh_organization_memberships: bool,
    /// Organization read-model cursors advanced (`org_id -> cursor`).
    pub organization_read_model_cursors: BTreeMap<String, String>,
    /// Organizations whose read-model access was revoked.
    pub organization_read_model_revoked: BTreeSet<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ContainerDeclKind {
    Initial,
    Add,
    Remove,
}

pub(super) fn encode_container_decl(
    kind: ContainerDeclKind,
    decl_id: &str,
    bounded: &[String],
) -> Result<String, SyncError> {
    let decl = match kind {
        ContainerDeclKind::Add => WsClientDeclaration::KnownContainersAdd {
            container_ids: bounded.to_vec(),
            declaration_id: Some(decl_id.to_owned()),
        },
        ContainerDeclKind::Remove => WsClientDeclaration::KnownContainersRemove {
            container_ids: bounded.to_vec(),
            declaration_id: Some(decl_id.to_owned()),
        },
        ContainerDeclKind::Initial => WsClientDeclaration::KnownContainers {
            container_ids: bounded.to_vec(),
            declaration_id: Some(decl_id.to_owned()),
        },
    };
    decl.to_json_text()
}

pub(super) fn encode_org_decl(
    decl_id: &str,
    organization_id: Option<&str>,
) -> Result<String, SyncError> {
    WsClientDeclaration::KnownOrganizations {
        declaration_id: decl_id.to_owned(),
        organization_ids: organization_id.map_or_else(Vec::new, |id| vec![id.to_owned()]),
    }
    .to_json_text()
}

#[derive(Debug, Default, Clone)]
pub(super) struct PendingDeclarations {
    pending: BTreeMap<String, (Vec<String>, u64)>,
    latest_by_container: BTreeMap<String, String>,
    resync_requested: bool,
}

impl PendingDeclarations {
    pub(super) fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    pub(super) fn mark_resync_requested(&mut self) {
        self.resync_requested = true;
    }

    pub(super) fn clear_resync_requested(&mut self) {
        self.resync_requested = false;
    }

    pub(super) fn take_resync_requested(&mut self) -> bool {
        std::mem::replace(&mut self.resync_requested, false)
    }

    pub(super) fn register(&mut self, declaration_id: &str, ids: &[String], generation: u64) {
        self.pending
            .insert(declaration_id.to_owned(), (ids.to_vec(), generation));
        for id in ids {
            self.latest_by_container
                .insert(id.clone(), declaration_id.to_owned());
        }
    }

    pub(super) fn apply_ack(
        &mut self,
        declaration_id: &str,
        accepted_ids: &[String],
        declared: &mut BTreeSet<String>,
        current_generation: u64,
    ) -> (bool, bool) {
        let Some((sent_ids, req_gen)) = self.pending.remove(declaration_id) else {
            return (false, false);
        };
        let accepted: BTreeSet<&str> = accepted_ids.iter().map(String::as_str).collect();
        let mut refused = false;
        for id in &sent_ids {
            if self.latest_by_container.get(id).map(String::as_str) != Some(declaration_id) {
                continue;
            }
            let _ = self.latest_by_container.remove(id);
            if !accepted.contains(id.as_str()) && declared.remove(id) {
                refused = true;
            }
        }
        (true, refused && current_generation > req_gen)
    }

    pub(super) fn invalidate(&mut self, container_id: &str) {
        let _ = self.latest_by_container.remove(container_id);
    }

    pub(super) fn clear(&mut self) {
        self.pending.clear();
        self.latest_by_container.clear();
        self.resync_requested = false;
    }
}

/// Selects up to `MAX_WS_KNOWN_CONTAINERS` (`256`) subtree roots in strict
/// priority order matching `selectDeclaredRootIds` in `containerInterest.ts`:
/// 1. Top-level roots (`parent_id.is_none()`)
/// 2. Directly granted nested roots (`root_lane_member == true`)
/// 3. Orphaned nodes whose `parent_id` is absent from `nodes`
#[must_use]
pub fn select_declared_root_ids(nodes: &[InterestContainerNode]) -> BTreeSet<String> {
    let node_ids: BTreeSet<&str> = nodes.iter().map(|n| n.id.as_str()).collect();
    let mut top_level = Vec::new();
    let mut direct_nested = Vec::new();
    let mut orphaned = Vec::new();
    for node in nodes {
        if node.parent_id.is_none() {
            top_level.push(node.id.as_str());
        } else if node.root_lane_member {
            direct_nested.push(node.id.as_str());
        } else if let Some(ref pid) = node.parent_id
            && !node_ids.contains(pid.as_str())
        {
            orphaned.push(node.id.as_str());
        }
    }
    let mut selected = BTreeSet::new();
    for id in top_level.into_iter().chain(direct_nested).chain(orphaned) {
        selected.insert(id.to_owned());
        if selected.len() >= MAX_WS_KNOWN_CONTAINERS {
            break;
        }
    }
    selected
}

pub(super) const fn state_pending_connect_attempt(state: &RealtimeConnectionState) -> Option<u64> {
    match *state {
        RealtimeConnectionState::Connecting { attempt, .. }
        | RealtimeConnectionState::AwaitingTree { attempt, .. }
        | RealtimeConnectionState::DeclaringInitial { attempt, .. } => Some(attempt),
        RealtimeConnectionState::Disconnected { .. }
        | RealtimeConnectionState::Acknowledged { .. }
        | RealtimeConnectionState::Closed => None,
    }
}

pub(super) const fn state_pending_attempts(state: &RealtimeConnectionState) -> u32 {
    match *state {
        RealtimeConnectionState::Disconnected { attempts, .. }
        | RealtimeConnectionState::Connecting { attempts, .. }
        | RealtimeConnectionState::AwaitingTree { attempts, .. }
        | RealtimeConnectionState::DeclaringInitial { attempts, .. } => attempts,
        RealtimeConnectionState::Acknowledged { .. } | RealtimeConnectionState::Closed => 0,
    }
}

pub(super) fn compute_interest_diff(
    declared: &BTreeSet<String>,
    current: &BTreeSet<String>,
) -> (Vec<String>, Vec<String>) {
    let removed = declared.difference(current).cloned().collect();
    let added = current.difference(declared).cloned().collect();
    (removed, added)
}

pub(super) fn parse_ws_text_frame(frame: &WebSocketFrame) -> Option<WsServerMessage> {
    let WebSocketFrame::Text(text) = frame else {
        return None;
    };
    parse_ws_server_message(text).ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum ReconnectCrawlSlot {
    #[default]
    None,
    Crawling {
        crawl_id: u64,
    },
    Backoff {
        retry_at_ms: u64,
    },
}

#[derive(Debug, Clone)]
pub(super) struct ReconnectCrawlTracker {
    pub(super) refresh: ReconnectRefreshState,
    pub(super) tree_catch_up: TreeCatchUpStatus,
    next_crawl_id: u64,
    slot: ReconnectCrawlSlot,
}

impl ReconnectCrawlTracker {
    pub(super) const fn new() -> Self {
        Self {
            refresh: ReconnectRefreshState::Idle,
            tree_catch_up: TreeCatchUpStatus::None,
            next_crawl_id: 1,
            slot: ReconnectCrawlSlot::None,
        }
    }

    pub(super) fn on_acknowledged(&mut self) {
        let (next_tree, _) = transition_tree_catch_up(self.tree_catch_up, true, false);
        self.tree_catch_up = next_tree;
        self.refresh =
            transition_reconnect_refresh(self.refresh, ReconnectRefreshEvent::Acknowledged).next;
        self.slot = ReconnectCrawlSlot::None;
    }

    pub(super) fn on_socket_close(&mut self) {
        self.slot = ReconnectCrawlSlot::None;
        self.refresh =
            transition_reconnect_refresh(self.refresh, ReconnectRefreshEvent::RuntimeChanged).next;
    }

    pub(super) fn on_stop(&mut self) {
        self.slot = ReconnectCrawlSlot::None;
        self.refresh =
            transition_reconnect_refresh(self.refresh, ReconnectRefreshEvent::Disposed).next;
    }

    pub(super) fn start_crawl(&mut self) -> u64 {
        let crawl_id = self.next_crawl_id;
        self.next_crawl_id = self.next_crawl_id.saturating_add(1);
        let t = transition_reconnect_refresh(self.refresh, ReconnectRefreshEvent::Start);
        self.refresh = t.next;
        if t.use_event_crawl {
            self.slot = ReconnectCrawlSlot::Crawling { crawl_id };
        }
        crawl_id
    }

    pub(super) fn finish_crawl(
        &mut self,
        crawl_id: u64,
        outcome: ReconnectRefreshOutcome,
        complete: bool,
        now_ms: u64,
    ) -> bool {
        let same_crawl =
            matches!(self.slot, ReconnectCrawlSlot::Crawling { crawl_id: a } if a == crawl_id);
        let t = transition_reconnect_refresh(
            self.refresh,
            ReconnectRefreshEvent::Finish {
                same_crawl,
                outcome,
            },
        );
        self.refresh = t.next;
        if !same_crawl {
            return false;
        }
        self.slot = if let ReconnectRefreshState::Backoff { delay_ms, .. } = t.next {
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            let retry_at_ms = now_ms.saturating_add(delay_ms.max(0.0) as u64);
            ReconnectCrawlSlot::Backoff { retry_at_ms }
        } else {
            ReconnectCrawlSlot::None
        };
        let (next_tree, _) = transition_tree_catch_up(self.tree_catch_up, false, complete);
        self.tree_catch_up = next_tree;
        complete
    }

    pub(super) const fn next_retry_at_ms(&self) -> Option<u64> {
        match self.slot {
            ReconnectCrawlSlot::Backoff { retry_at_ms } => Some(retry_at_ms),
            ReconnectCrawlSlot::None | ReconnectCrawlSlot::Crawling { .. } => None,
        }
    }

    pub(super) fn poll_retry(&mut self, now_ms: u64) -> bool {
        if !matches!(self.slot, ReconnectCrawlSlot::Backoff { retry_at_ms } if now_ms >= retry_at_ms)
        {
            return false;
        }
        let t = transition_reconnect_refresh(
            self.refresh,
            ReconnectRefreshEvent::Retry { same_crawl: true },
        );
        self.refresh = t.next;
        self.slot = ReconnectCrawlSlot::None;
        t.changed
    }
}

pub(super) fn reconnect_backoff_delay_ms(prev_attempts: u32) -> u64 {
    let shift = prev_attempts.min(10);
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let base_ms = RECONNECT_FIRST_DELAY_MS as u64;
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let max_ms = RECONNECT_MAX_RETRY_MS as u64;
    base_ms.saturating_mul(1_u64 << shift).min(max_ms)
}

pub(super) fn apply_server_hint_message(msg: WsServerMessage, effects: &mut RealtimeEffects) {
    match msg {
        WsServerMessage::KnownContainersAck { .. }
        | WsServerMessage::ResyncRequired { .. }
        | WsServerMessage::KnownOrganizationsAck { .. }
        | WsServerMessage::UserRegistered { .. } => {}
        WsServerMessage::OrganizationReadModelChanged {
            organization_id,
            cursor,
        } => {
            effects
                .organization_read_model_cursors
                .insert(organization_id, cursor);
        }
        WsServerMessage::OrganizationReadModelAccessRevoked { organization_id } => {
            effects
                .organization_read_model_revoked
                .insert(organization_id);
        }
        WsServerMessage::DocumentUpdateCreated { document_id, .. } => {
            effects.sync_document_ids.insert(document_id);
        }
        WsServerMessage::DocumentMutationCreated {
            container_ids,
            document_id,
            event_type,
        } => {
            effects.reconcile_container_ids.extend(container_ids);
            if event_type == DocumentMutationHintKind::Purge {
                effects.purge_hint_document_ids.insert(document_id);
            } else {
                effects.sync_document_ids.insert(document_id);
            }
        }
        WsServerMessage::ContainerMutationCreated {
            container_id,
            parent_id,
            previous_parent_id,
            ..
        } => {
            effects.reconcile_container_ids.insert(container_id);
            if let Some(pid) = parent_id {
                effects.reconcile_container_ids.insert(pid);
            } else {
                effects.crawl_root_lane = true;
            }
            if let Some(prev) = previous_parent_id {
                effects.reconcile_container_ids.insert(prev);
            }
        }
        WsServerMessage::ContainerChildrenChanged { container_ids } => {
            effects.reconcile_container_ids.extend(container_ids);
        }
        WsServerMessage::ContainerPathChanged { container_ids } => {
            effects
                .evict_writer_projection_container_ids
                .extend(container_ids);
        }
        WsServerMessage::SharedWithYou { .. } => {
            effects.crawl_root_lane = true;
        }
        WsServerMessage::OrganizationMembershipsChanged { .. } => {
            effects.refresh_organization_memberships = true;
        }
    }
}
