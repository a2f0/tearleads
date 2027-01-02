//! The slices that the presentation state is split into, and their revisions.
//!
//! Models Guardrails 2 and 3 from #3702: each slice has its own revision, so a
//! sync tick or keystroke only bumps and re-serializes the slice that actually
//! changed.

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

    /// Parses a canonical slice key emitted by
    /// [`tearleads_client::execution::HostEffect::InvalidateSlices`].
    #[must_use]
    pub fn parse_key(key: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|slice| slice.key() == key)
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

#[cfg(test)]
mod tests {
    use super::SliceId;

    #[test]
    fn a_slice_is_found_by_its_key_and_stands_at_its_index() {
        for (index, slice) in SliceId::ALL.into_iter().enumerate() {
            assert_eq!(slice.index(), index);
            assert_eq!(SliceId::parse_key(slice.key()), Some(slice));
        }
        assert_eq!(SliceId::parse_key("unknown-slice"), None);
    }
}
