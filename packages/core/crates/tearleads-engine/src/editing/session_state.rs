//! Explicit lifecycle state machine for an open [`super::session::DocumentSession`]
//! (`DocumentSessionLifecycle`, `DocumentSessionStateEvent`, and pure
//! [`transition_session_lifecycle`]).

use tearleads_client::repos::documents::DocumentRecord;

use crate::crdt::empty_version_vector;

/// Explicit closed lifecycle state for an open interactive document session.
///
/// Replaces scattered booleans (`initial_update_hold`, `relinked_elsewhere`,
/// `unsaved_local_edits`, `has_queued_updates`) with one tagged state carrying
/// only the flags valid in that phase.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentSessionLifecycle {
    /// Newly created local document whose birth update is held back from remote
    /// sync until explicitly settled (or an initial attachment attaches).
    DeferredBirth {
        /// Whether in-memory Loro edits have not yet been flushed to SQLite.
        unsaved_local_edits: bool,
    },
    /// Normal active session (writable or read-only depending on access level
    /// and terminal purge status).
    Active {
        /// Whether in-memory Loro edits have not yet been flushed to SQLite.
        unsaved_local_edits: bool,
        /// Whether SQLite currently holds at least one queued local history update.
        has_queued_updates: bool,
    },
    /// Terminal read-only state after another local record took over this
    /// session's server document ID.
    RelinkedElsewhere {
        /// Whether in-memory Loro edits were staged prior to relinking.
        unsaved_local_edits: bool,
        /// Whether SQLite currently holds at least one queued local history update.
        has_queued_updates: bool,
    },
}

/// Typed events driving [`transition_session_lifecycle`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentSessionStateEvent {
    /// A local CRDT edit mutated the in-memory `LoroDoc`.
    LocalEditStaged,
    /// Caller requested lifting an active `DeferredBirth` hold.
    LiftDeferredBirth,
    /// A durable savepoint persisted the session's dirty delta.
    Persisted {
        /// Whether SQLite holds queued local history updates after commit.
        has_queued_updates: bool,
        /// Whether the commit cleared staged in-memory edits.
        cleared_unsaved: bool,
    },
    /// Storage refresh re-read durable queue state from SQLite.
    StorageRefreshed {
        /// Whether SQLite currently holds queued local history updates.
        has_queued_updates: bool,
        /// Whether durable storage proves the initial birth update is no longer held.
        birth_settled: bool,
    },
    /// Another local record took over this server document ID.
    MarkRelinkedElsewhere,
}

impl DocumentSessionLifecycle {
    /// Derives the initial lifecycle state from durable SQLite state when
    /// opening or creating a session.
    ///
    /// A local-only document (`document_id == None`) with non-empty history,
    /// `pending_base_version == empty_version_vector()`, and zero queued
    /// updates is restored as [`Self::DeferredBirth`] so `defer_initial_update`
    /// survives close and reopen.
    #[must_use]
    pub fn derive_initial(
        record: &DocumentRecord,
        pending_base_version: &str,
        current_vv: &str,
        has_queued_updates: bool,
        explicit_defer_initial_update: bool,
    ) -> Self {
        let empty_vv = empty_version_vector();
        let persisted_deferred_birth = record.document_id.is_none()
            && !has_queued_updates
            && pending_base_version == empty_vv
            && !current_vv.is_empty()
            && current_vv != empty_vv;
        if explicit_defer_initial_update || persisted_deferred_birth {
            Self::DeferredBirth {
                unsaved_local_edits: false,
            }
        } else {
            Self::Active {
                unsaved_local_edits: false,
                has_queued_updates,
            }
        }
    }

    /// Returns `true` when the birth update is currently deferred.
    #[must_use]
    pub const fn is_deferred_birth(self) -> bool {
        matches!(self, Self::DeferredBirth { .. })
    }

    /// Returns `true` when the session transitioned into `RelinkedElsewhere`.
    #[must_use]
    pub const fn is_relinked_elsewhere(self) -> bool {
        matches!(self, Self::RelinkedElsewhere { .. })
    }

    /// Returns `true` when in-memory edits have not yet been flushed to SQLite.
    #[must_use]
    pub const fn unsaved_local_edits(self) -> bool {
        match self {
            Self::DeferredBirth {
                unsaved_local_edits,
            }
            | Self::Active {
                unsaved_local_edits,
                ..
            }
            | Self::RelinkedElsewhere {
                unsaved_local_edits,
                ..
            } => unsaved_local_edits,
        }
    }

    /// Returns `true` when durable queued local history updates exist.
    #[must_use]
    pub const fn has_queued_updates(self) -> bool {
        match self {
            Self::DeferredBirth { .. } => false,
            Self::Active {
                has_queued_updates, ..
            }
            | Self::RelinkedElsewhere {
                has_queued_updates, ..
            } => has_queued_updates,
        }
    }
}

/// Pure transition function for [`DocumentSessionLifecycle`].
#[must_use]
pub const fn transition_session_lifecycle(
    state: DocumentSessionLifecycle,
    event: DocumentSessionStateEvent,
) -> DocumentSessionLifecycle {
    let unsaved = state.unsaved_local_edits();
    let queued = state.has_queued_updates();
    match event {
        DocumentSessionStateEvent::LocalEditStaged => match state {
            DocumentSessionLifecycle::DeferredBirth { .. } => {
                DocumentSessionLifecycle::DeferredBirth {
                    unsaved_local_edits: true,
                }
            }
            DocumentSessionLifecycle::Active { .. } => DocumentSessionLifecycle::Active {
                unsaved_local_edits: true,
                has_queued_updates: queued,
            },
            DocumentSessionLifecycle::RelinkedElsewhere { .. } => state,
        },
        DocumentSessionStateEvent::LiftDeferredBirth => match state {
            DocumentSessionLifecycle::DeferredBirth { .. } => DocumentSessionLifecycle::Active {
                unsaved_local_edits: unsaved,
                has_queued_updates: false,
            },
            DocumentSessionLifecycle::Active { .. }
            | DocumentSessionLifecycle::RelinkedElsewhere { .. } => state,
        },
        DocumentSessionStateEvent::Persisted {
            has_queued_updates,
            cleared_unsaved,
        } => {
            let next_unsaved = if cleared_unsaved { false } else { unsaved };
            match state {
                DocumentSessionLifecycle::DeferredBirth { .. } if !has_queued_updates => {
                    DocumentSessionLifecycle::DeferredBirth {
                        unsaved_local_edits: next_unsaved,
                    }
                }
                DocumentSessionLifecycle::DeferredBirth { .. }
                | DocumentSessionLifecycle::Active { .. } => DocumentSessionLifecycle::Active {
                    unsaved_local_edits: next_unsaved,
                    has_queued_updates,
                },
                DocumentSessionLifecycle::RelinkedElsewhere { .. } => {
                    DocumentSessionLifecycle::RelinkedElsewhere {
                        unsaved_local_edits: next_unsaved,
                        has_queued_updates,
                    }
                }
            }
        }
        DocumentSessionStateEvent::StorageRefreshed {
            has_queued_updates,
            birth_settled,
        } => match state {
            DocumentSessionLifecycle::DeferredBirth { .. }
                if !has_queued_updates && !birth_settled =>
            {
                state
            }
            DocumentSessionLifecycle::DeferredBirth { .. }
            | DocumentSessionLifecycle::Active { .. } => DocumentSessionLifecycle::Active {
                unsaved_local_edits: unsaved,
                has_queued_updates,
            },
            DocumentSessionLifecycle::RelinkedElsewhere { .. } => {
                DocumentSessionLifecycle::RelinkedElsewhere {
                    unsaved_local_edits: unsaved,
                    has_queued_updates,
                }
            }
        },
        DocumentSessionStateEvent::MarkRelinkedElsewhere => {
            DocumentSessionLifecycle::RelinkedElsewhere {
                unsaved_local_edits: unsaved,
                has_queued_updates: queued,
            }
        }
    }
}
