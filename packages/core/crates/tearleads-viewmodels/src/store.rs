//! Scoped ViewModel sessions and bounded session registry.

use std::sync::{Mutex, OnceLock};

use crate::ViewModelError;
use crate::slice::{SliceId, SliceObserver, SliceRevision};

/// Maximum concurrent `ViewModel` sessions retained in the FFI registry to bound
/// linear memory on `wasm32`.
pub const MAX_VIEWMODEL_SESSIONS: usize = 128;

/// Maximum byte length of a `scope_key` retained in a `ViewModelSession`.
pub const MAX_SCOPE_KEY_LEN: usize = 256;

/// One scoped `ViewModel` session (typically 1:1 with a Tearleads `DomainScope`
/// or isolated demo pane).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewModelSession {
    /// Opaque session identifier allocated by [`SessionRegistry`].
    pub id: u64,
    scope_key: String,
    revisions: [SliceRevision; SliceId::ALL.len()],
}

impl ViewModelSession {
    /// Creates a new session with every slice initialized to revision `0`.
    #[must_use]
    pub fn new(id: u64, scope_key: String) -> Self {
        Self {
            id,
            scope_key,
            revisions: [SliceRevision::default(); SliceId::ALL.len()],
        }
    }

    /// Returns the immutable scope key that owns this session.
    #[must_use]
    pub fn scope_key(&self) -> &str {
        &self.scope_key
    }

    /// Reads the current revision of `slice`.
    #[must_use]
    pub fn revision(&self, slice: SliceId) -> SliceRevision {
        self.revisions
            .get(slice.index())
            .copied()
            .unwrap_or_default()
    }

    /// Returns all slice revisions in canonical [`SliceId::ALL`] order.
    #[must_use]
    pub fn all_revisions(&self) -> Vec<(SliceId, SliceRevision)> {
        SliceId::ALL
            .into_iter()
            .map(|slice| (slice, self.revision(slice)))
            .collect()
    }

    /// Bumps the revision of each unique slice in `slices` once and returns
    /// the updated `(SliceId, SliceRevision)` pairs in canonical slice order.
    pub fn mark_dirty(&mut self, slices: &[SliceId]) -> Vec<(SliceId, SliceRevision)> {
        let mut dirty_mask = [false; SliceId::ALL.len()];
        for &slice in slices {
            if let Some(slot) = dirty_mask.get_mut(slice.index()) {
                *slot = true;
            }
        }
        let mut updated = Vec::new();
        for slice in SliceId::ALL {
            let idx = slice.index();
            if dirty_mask.get(idx).copied().unwrap_or(false)
                && let Some(rev) = self.revisions.get_mut(idx)
            {
                *rev = rev.next();
                updated.push((slice, *rev));
            }
        }
        updated
    }

    /// Marks `slices` dirty and notifies `observer` for each bumped slice.
    pub fn mark_dirty_and_notify<O: SliceObserver>(
        &mut self,
        slices: &[SliceId],
        observer: &mut O,
    ) -> Vec<(SliceId, SliceRevision)> {
        let updated = self.mark_dirty(slices);
        for &(slice, revision) in &updated {
            observer.on_slice_changed(slice, revision);
        }
        updated
    }
}

/// Bounded in-memory registry of active [`ViewModelSession`] instances.
#[derive(Debug, Default)]
pub struct SessionRegistry {
    next_id: u64,
    sessions: Vec<(u64, ViewModelSession)>,
}

impl SessionRegistry {
    /// Creates an empty session registry.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            next_id: 0,
            sessions: Vec::new(),
        }
    }

    /// Allocates a new [`ViewModelSession`] for `scope_key`.
    ///
    /// # Errors
    /// Returns [`ViewModelError::CapacityExceeded`] when `MAX_VIEWMODEL_SESSIONS`
    /// sessions are already active.
    pub fn create(&mut self, scope_key: String) -> Result<ViewModelSession, ViewModelError> {
        if self.sessions.len() >= MAX_VIEWMODEL_SESSIONS {
            return Err(ViewModelError::CapacityExceeded(MAX_VIEWMODEL_SESSIONS));
        }
        self.next_id = self.next_id.saturating_add(1);
        let id = self.next_id;
        let session = ViewModelSession::new(id, scope_key);
        self.sessions.push((id, session.clone()));
        Ok(session)
    }

    /// Disposes the session with `session_id` only if it belongs to `scope_key`,
    /// returning `true` if a matching session was removed.
    pub fn dispose(&mut self, session_id: u64, scope_key: &str) -> bool {
        if let Some(pos) = self
            .sessions
            .iter()
            .position(|(id, session)| *id == session_id && session.scope_key == scope_key)
        {
            self.sessions.remove(pos);
            return true;
        }
        false
    }

    /// Disposes every active session owned by `scope_key` and returns the count
    /// removed.
    pub fn dispose_scope(&mut self, scope_key: &str) -> usize {
        let before = self.sessions.len();
        self.sessions
            .retain(|(_, session)| session.scope_key != scope_key);
        before.saturating_sub(self.sessions.len())
    }

    /// Looks up a session by id and owning `scope_key`.
    #[must_use]
    pub fn get(&self, session_id: u64, scope_key: &str) -> Option<&ViewModelSession> {
        self.sessions
            .iter()
            .find(|(id, session)| *id == session_id && session.scope_key == scope_key)
            .map(|(_, session)| session)
    }

    /// Looks up a mutable session by id and owning `scope_key`.
    #[must_use]
    pub fn get_mut(&mut self, session_id: u64, scope_key: &str) -> Option<&mut ViewModelSession> {
        self.sessions
            .iter_mut()
            .find(|(id, session)| *id == session_id && session.scope_key == scope_key)
            .map(|(_, session)| session)
    }

    /// Number of currently active sessions.
    #[must_use]
    pub fn len(&self) -> usize {
        self.sessions.len()
    }

    /// Returns `true` when no sessions are active.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty()
    }
}

static GLOBAL_REGISTRY: OnceLock<Mutex<SessionRegistry>> = OnceLock::new();

/// Runs `operation` with exclusive access to the process-global FFI
/// [`SessionRegistry`].
///
/// # Errors
/// Returns [`ViewModelError::Internal`] if the registry lock is poisoned.
pub(crate) fn with_global_registry<R>(
    operation: impl FnOnce(&mut SessionRegistry) -> Result<R, ViewModelError>,
) -> Result<R, ViewModelError> {
    let mutex = GLOBAL_REGISTRY.get_or_init(|| Mutex::new(SessionRegistry::new()));
    let mut guard = mutex
        .lock()
        .map_err(|_| ViewModelError::Internal("viewmodel session registry lock poisoned".into()))?;
    operation(&mut guard)
}
