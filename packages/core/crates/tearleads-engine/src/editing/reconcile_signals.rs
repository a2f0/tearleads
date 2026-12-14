//! Reconcile signal latches, foreground idle-backfill pause gate, and remote
//! container membership growth detection (`reconcileSignals.ts` &
//! `remoteContainerGrowth.ts`).

use std::collections::BTreeSet;

use tearleads_client::subsystems::containers::{
    ConnectAttemptReleaseSource, ConnectAttemptWaitEvent, ConnectAttemptWaitState,
    transition_connect_attempt_wait,
};
use tearleads_client::sync::reconciliation::OwedDiscoveryResumeState;
use tearleads_core::hash::sha256_bytes;

use super::local_projection_queries::ProjectionContainerNode;

const ORGANIZATION_ROSTER_PROFILE_SLOT_NAMESPACE: &str = "tearleads.organization-roster-profiles";

/// Explicit hydration lifecycle for [`super::local_projection::LocalProjectionCoordinator`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LocalProjectionHydrationStatus {
    /// Neither database readiness nor initial container tree has been observed.
    #[default]
    Uninitialized,
    /// Database is ready; awaiting initial container tree load.
    DatabaseReady,
    /// Container tree was loaded before database readiness settled.
    ContainersLoaded,
    /// Both database readiness and container tree are established; summaries
    /// hydration has been published.
    Hydrated,
}

impl LocalProjectionHydrationStatus {
    /// Returns `true` when the container tree has been loaded.
    #[must_use]
    pub const fn is_ready(self) -> bool {
        matches!(self, Self::ContainersLoaded | Self::Hydrated)
    }

    /// Returns `true` when both DB readiness and container tree are established.
    #[must_use]
    pub const fn is_hydrated(self) -> bool {
        matches!(self, Self::Hydrated)
    }

    pub(super) const fn on_db_ready(self, db_ready: bool) -> (Self, bool) {
        if !db_ready {
            return (Self::Uninitialized, false);
        }
        match self {
            Self::Uninitialized => (Self::DatabaseReady, false),
            Self::ContainersLoaded => (Self::Hydrated, true),
            Self::DatabaseReady | Self::Hydrated => (self, false),
        }
    }

    pub(super) const fn on_containers_loaded(self) -> (Self, bool) {
        match self {
            Self::Uninitialized => (Self::ContainersLoaded, false),
            Self::DatabaseReady => (Self::Hydrated, true),
            Self::ContainersLoaded | Self::Hydrated => (self, false),
        }
    }
}

/// Reconcile signal raised by `LocalProjectionCoordinator` for background
/// sync lanes (`LocalProjectionReconcileSignal`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum LocalProjectionReconcileReason {
    /// Local tree & summaries finished hydrating from SQLite.
    Hydrated,
    /// Active container selection changed.
    ActiveChanged,
    /// Server-events connection generation advanced.
    ConnectionAcknowledged,
    /// Idle backfill across known containers is ready to run.
    IdleBackfill,
    /// Owed discovery resumption is ready to run.
    OwedDiscovery,
    /// Sync prerequisites (auth, connectivity, keys) were regained.
    PrerequisitesRegained,
    /// Remote-backed reconcilable container membership grew.
    RemoteContainersAdded,
}

/// Signal payload combining reason and currently active container.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalProjectionReconcileSignal {
    /// Why reconciliation should run.
    pub reason: LocalProjectionReconcileReason,
    /// Currently selected active container ID, if any.
    pub active_container_id: Option<String>,
}

/// Latched reconcile signals, connect-attempt hold, owed-discovery resume
/// state, and foreground-activity pause gate (`ReconcileSignalState`).
#[derive(Debug, Clone, PartialEq)]
pub struct ReconcileSignalState {
    /// Currently active container ID.
    pub active_container_id: Option<String>,
    /// Latched reconcile reasons awaiting flush (prerequisites, connection ack,
    /// idle backfill, owed discovery).
    pub pending_latches: BTreeSet<LocalProjectionReconcileReason>,
    /// Idle backfill hold across an in-flight connect attempt.
    pub idle_backfill_wait: ConnectAttemptWaitState,
    /// Owed-discovery resume state machine.
    pub owed_discovery_resume: OwedDiscoveryResumeState,
    /// Active foreground edit/sync counter pausing idle backfill while `> 0`.
    pub foreground_busy_count: usize,
    /// Latest observed server-events pending connect attempt token.
    pub pending_connect_attempt: Option<u32>,
}

impl Default for ReconcileSignalState {
    fn default() -> Self {
        Self {
            active_container_id: None,
            pending_latches: BTreeSet::new(),
            idle_backfill_wait: ConnectAttemptWaitState::None,
            owed_discovery_resume: OwedDiscoveryResumeState::AwaitingHydration,
            foreground_busy_count: 0,
            pending_connect_attempt: None,
        }
    }
}

impl ReconcileSignalState {
    /// Returns `true` when `reason` is currently latched pending flush.
    #[must_use]
    pub fn has_pending(&self, reason: LocalProjectionReconcileReason) -> bool {
        self.pending_latches.contains(&reason)
    }

    /// Latches `reason` for the next flush.
    pub fn latch(&mut self, reason: LocalProjectionReconcileReason) {
        self.pending_latches.insert(reason);
    }

    /// Clears a latched `reason` without emitting it.
    pub fn clear_pending(&mut self, reason: LocalProjectionReconcileReason) {
        self.pending_latches.remove(&reason);
    }

    /// Returns `true` when idle backfill is held behind an in-flight connect
    /// attempt or paused by active foreground edits/sync.
    #[must_use]
    pub fn is_idle_backfill_held(&self) -> bool {
        matches!(
            self.idle_backfill_wait,
            ConnectAttemptWaitState::Waiting { .. }
        ) || self.foreground_busy_count > 0
    }

    fn step_idle_backfill(&mut self, event: ConnectAttemptWaitEvent) {
        let tr = transition_connect_attempt_wait(self.idle_backfill_wait, event);
        if matches!(tr.next, ConnectAttemptWaitState::Yielded)
            || tr.release_source != ConnectAttemptReleaseSource::None
        {
            self.latch(LocalProjectionReconcileReason::IdleBackfill);
        }
        self.idle_backfill_wait = if matches!(tr.next, ConnectAttemptWaitState::Waiting { .. }) {
            tr.next
        } else {
            ConnectAttemptWaitState::None
        };
    }

    /// Observes a runtime connection update against the held idle backfill.
    pub fn observe_idle_backfill(&mut self, acknowledged: bool) {
        self.step_idle_backfill(ConnectAttemptWaitEvent::Observe {
            pending_connect_attempt: self.pending_connect_attempt.map(f64::from),
            acknowledged,
        });
    }

    /// Resets held idle backfill on projection reset.
    pub fn reset_idle_backfill(&mut self) {
        self.step_idle_backfill(ConnectAttemptWaitEvent::Reset);
    }

    /// Flushes latched reconcile signals in canonical priority order:
    /// `PrerequisitesRegained` -> `ConnectionAcknowledged` -> `IdleBackfill`
    /// (held while foreground edits/sync are active) -> `OwedDiscovery`.
    pub fn flush_pending(&mut self) -> Vec<LocalProjectionReconcileSignal> {
        let mut out = Vec::new();
        let make = |reason, active: &Option<String>| LocalProjectionReconcileSignal {
            reason,
            active_container_id: active.clone(),
        };

        if self
            .pending_latches
            .remove(&LocalProjectionReconcileReason::PrerequisitesRegained)
        {
            out.push(make(
                LocalProjectionReconcileReason::PrerequisitesRegained,
                &self.active_container_id,
            ));
            self.step_idle_backfill(ConnectAttemptWaitEvent::Hold {
                pending_connect_attempt: self.pending_connect_attempt.map(f64::from),
            });
        }
        if self
            .pending_latches
            .remove(&LocalProjectionReconcileReason::ConnectionAcknowledged)
        {
            out.push(make(
                LocalProjectionReconcileReason::ConnectionAcknowledged,
                &self.active_container_id,
            ));
        }
        if self.foreground_busy_count == 0
            && self
                .pending_latches
                .remove(&LocalProjectionReconcileReason::IdleBackfill)
        {
            out.push(make(
                LocalProjectionReconcileReason::IdleBackfill,
                &self.active_container_id,
            ));
        }
        if self
            .pending_latches
            .remove(&LocalProjectionReconcileReason::OwedDiscovery)
        {
            out.push(make(
                LocalProjectionReconcileReason::OwedDiscovery,
                &self.active_container_id,
            ));
        }
        out
    }
}

const fn base64url_char(sextet: u8) -> char {
    match sextet & 0x3f {
        v @ 0..=25 => (b'A' + v) as char,
        v @ 26..=51 => (b'a' + (v - 26)) as char,
        v @ 52..=61 => (b'0' + (v - 52)) as char,
        62 => '-',
        _ => '_',
    }
}

fn derive_organization_roster_profile_slot(organization_id: &str) -> String {
    let label = serde_json::json!({
        "namespace": ORGANIZATION_ROSTER_PROFILE_SLOT_NAMESPACE,
        "organizationId": organization_id,
        "version": 1,
    })
    .to_string();
    let digest = sha256_bytes(label.as_bytes());
    let mut slot = String::with_capacity(7 + 43);
    slot.push_str("sys_v1_");
    let (triples, tail) = digest.as_chunks::<3>();
    for &[a, b, c] in triples {
        slot.push(base64url_char(a >> 2));
        slot.push(base64url_char(((a & 0x03) << 4) | (b >> 4)));
        slot.push(base64url_char(((b & 0x0f) << 2) | (c >> 6)));
        slot.push(base64url_char(c & 0x3f));
    }
    if let [a, b] = *tail {
        slot.push(base64url_char(a >> 2));
        slot.push(base64url_char(((a & 0x03) << 4) | (b >> 4)));
        slot.push(base64url_char((b & 0x0f) << 2));
    }
    slot
}

/// Returns `true` when `node` has a remote `metadata_document_id`.
#[must_use]
pub fn is_remote_backed_container_node(node: &ProjectionContainerNode) -> bool {
    node.metadata_document_id
        .as_deref()
        .is_some_and(|s| !s.is_empty())
}

/// Returns `true` when generic document reconciliation may safely list `node`
/// (`isReconcilableContainerNode`).
#[must_use]
pub fn is_reconcilable_container_node(
    node: &ProjectionContainerNode,
    home_organization_id: Option<&str>,
) -> bool {
    if !is_remote_backed_container_node(node) {
        return false;
    }
    if let Some(ref slot) = node.system_slot
        && !node.organization_id.is_empty()
        && *slot == derive_organization_roster_profile_slot(&node.organization_id)
        && node.effective_access_level != "admin"
    {
        return false;
    }
    if node.system_slot.is_none() {
        return true;
    }
    let Some(home) = home_organization_id else {
        return false;
    };
    if node.organization_id == home {
        return true;
    }
    !node.organization_id.is_empty()
        && matches!(node.effective_access_level.as_str(), "read" | "admin")
}

/// Returns `true` when the container tree gained a newly reconcilable remote
/// container or the active container transitioned to remote-backed
/// (`hasRemoteBackedContainerMembershipGrowth`).
#[must_use]
pub fn has_remote_backed_container_membership_growth(
    previous: &[ProjectionContainerNode],
    next: &[ProjectionContainerNode],
    home_organization_id: Option<&str>,
    active_container_id: Option<&str>,
) -> bool {
    let prev_ids: BTreeSet<String> = tearleads_core::canonical::collect_btree_set(
        previous
            .iter()
            .filter(|n| is_reconcilable_container_node(n, home_organization_id))
            .map(|n| n.id.clone()),
    );
    if next.iter().any(|n| {
        is_reconcilable_container_node(n, home_organization_id) && !prev_ids.contains(n.id.as_str())
    }) {
        return true;
    }
    let Some(active_id) = active_container_id else {
        return false;
    };
    let was_remote = previous
        .iter()
        .any(|n| n.id == active_id && is_remote_backed_container_node(n));
    !was_remote
        && next
            .iter()
            .any(|n| n.id == active_id && is_remote_backed_container_node(n))
}
