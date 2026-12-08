//! Slice-scoped ViewModel subscription and snapshot primitives.
//!
//! Models Guardrails 2 and 3 from #3702: every presentation store is a
//! `dispatch(Command)` + `subscribe(SliceId)` + `snapshot(SliceId) -> (rev, ViewState)`
//! surface partitioned by independent slice so a sync tick or keystroke only
//! bumps and re-serializes the slice that actually changed.

use tearleads_client::execution::HostEffect;

/// Independent subscribable presentation slices.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SliceId {
    /// Application runtime lifecycle (keyring lock, DB, identity, session, bootstrap).
    Runtime,
    /// Explorer container tree, selection, upload history, and document rows.
    Explorer,
    /// Active per-document editing session and writer attribution.
    DocumentSession,
    /// Historical document version replay and verification.
    DocumentHistory,
    /// Multi-calendar date-range and recurrence view.
    Calendar,
    /// Pending write and download sync queues.
    SyncQueues,
    /// Organization directory, roster, groups, grants, and billing view.
    OrgManager,
    /// Pinned favorite folders and documents.
    Favorites,
    /// Contacts list, detail, and self-contact projection.
    Contacts,
    /// Runtime, sync, and storage telemetry monitor.
    SystemMonitor,
}

impl SliceId {
    /// All presentation slices in canonical order.
    pub const ALL: [Self; 10] = [
        Self::Runtime,
        Self::Explorer,
        Self::DocumentSession,
        Self::DocumentHistory,
        Self::Calendar,
        Self::SyncQueues,
        Self::OrgManager,
        Self::Favorites,
        Self::Contacts,
        Self::SystemMonitor,
    ];

    /// Stable bit/array index in `0..Self::ALL.len()`.
    #[must_use]
    pub const fn index(self) -> usize {
        match self {
            Self::Runtime => 0,
            Self::Explorer => 1,
            Self::DocumentSession => 2,
            Self::DocumentHistory => 3,
            Self::Calendar => 4,
            Self::SyncQueues => 5,
            Self::OrgManager => 6,
            Self::Favorites => 7,
            Self::Contacts => 8,
            Self::SystemMonitor => 9,
        }
    }

    /// Stable machine-readable key for host invalidation effects.
    #[must_use]
    pub const fn key(self) -> &'static str {
        match self {
            Self::Runtime => "runtime",
            Self::Explorer => "explorer",
            Self::DocumentSession => "document-session",
            Self::DocumentHistory => "document-history",
            Self::Calendar => "calendar",
            Self::SyncQueues => "sync-queues",
            Self::OrgManager => "org-manager",
            Self::Favorites => "favorites",
            Self::Contacts => "contacts",
            Self::SystemMonitor => "system-monitor",
        }
    }

    /// Parses a canonical slice key emitted by [`HostEffect::InvalidateSlices`].
    #[must_use]
    pub fn parse_key(key: &str) -> Option<Self> {
        match key {
            "runtime" => Some(Self::Runtime),
            "explorer" => Some(Self::Explorer),
            "document-session" => Some(Self::DocumentSession),
            "document-history" => Some(Self::DocumentHistory),
            "calendar" => Some(Self::Calendar),
            "sync-queues" => Some(Self::SyncQueues),
            "org-manager" => Some(Self::OrgManager),
            "favorites" => Some(Self::Favorites),
            "contacts" => Some(Self::Contacts),
            "system-monitor" => Some(Self::SystemMonitor),
            _ => None,
        }
    }
}

/// Monotonic per-slice revision counter used by `useSyncExternalStore`,
/// Rust reactive signals, and native platform observers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct SliceRevision(pub u64);

impl SliceRevision {
    /// Advances the revision counter by one using saturating arithmetic.
    #[must_use]
    pub const fn next(self) -> Self {
        Self(self.0.saturating_add(1))
    }
}

/// Versioned snapshot of one presentation slice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SliceSnapshot<T> {
    /// Slice this snapshot belongs to.
    pub slice: SliceId,
    /// Monotonic revision of `state` for `slice`.
    pub revision: SliceRevision,
    /// Plain-data view state for rendering.
    pub state: T,
}

/// Result of dispatching a command to a `ViewModel` store.
#[derive(Debug, Clone, PartialEq)]
pub struct CommandOutcome {
    /// Slices whose revisions incremented as a result of this command.
    pub dirty_slices: Vec<(SliceId, SliceRevision)>,
    /// Ordered host effects emitted by the command transition.
    pub effects: Vec<HostEffect>,
}

/// Target-neutral observer notified when a specific slice's revision advances.
pub trait SliceObserver {
    /// Called with the updated slice and its new monotonic revision.
    fn on_slice_changed(&mut self, slice: SliceId, revision: SliceRevision);
}
