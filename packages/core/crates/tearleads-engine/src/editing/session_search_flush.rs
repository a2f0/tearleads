//! Deferred FTS5 search-index flushing helpers for [`DocumentSessionManager`].

use tearleads_client::ports::StoragePort;

use super::error::EditingError;
use super::session::DocumentSession;
use super::session_manager::DocumentSessionManager;

impl DocumentSessionManager {
    /// Returns `true` when at least one open session has deferred FTS5 updates.
    #[must_use]
    pub fn has_deferred_search_indexes(&self) -> bool {
        self.sessions
            .values()
            .any(|session| session.search_index.is_deferred())
    }

    /// Returns the earliest host timestamp (ms) when an open session's deferred
    /// FTS5 search index becomes due for idle flushing.
    #[must_use]
    pub fn next_deferred_search_flush_ms(&self, idle_delay_ms: u64) -> Option<u64> {
        self.sessions
            .values()
            .filter_map(|session| session.search_index.due_flush_at_ms(idle_delay_ms))
            .min()
    }

    /// Flushes `local_id`'s deferred FTS5 search index, if open and deferred.
    ///
    /// # Errors
    /// Returns [`EditingError`] if SQLite or CRDT reconstruction fails.
    pub fn flush_session_search_index<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        local_id: &str,
    ) -> Result<bool, EditingError> {
        let Some(session) = self.sessions.get_mut(local_id) else {
            return Ok(false);
        };
        session.flush_deferred_search_index(storage)
    }

    /// Flushes all open sessions with deferred FTS5 search indexes, skipping
    /// any individual session that fails to reconstruct or write so sibling
    /// sessions and callers (such as search or backfill) still make progress.
    pub fn flush_all_deferred_search_indexes<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
    ) -> usize {
        self.flush_deferred_search_indexes_bounded(storage, usize::MAX)
    }

    /// Flushes up to `max_count` open sessions with deferred FTS5 search
    /// indexes, continuing past individual session errors.
    pub fn flush_deferred_search_indexes_bounded<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        max_count: usize,
    ) -> usize {
        self.flush_matching_search_indexes(storage, max_count, |session| {
            session.search_index.is_deferred()
        })
    }

    /// Flushes every open session whose deferred FTS5 index has been idle for
    /// at least `idle_delay_ms` as of `now_ms`, continuing past individual
    /// session errors.
    pub fn flush_due_deferred_search_indexes<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        now_ms: u64,
        idle_delay_ms: u64,
    ) -> usize {
        self.flush_matching_search_indexes(storage, usize::MAX, |session| {
            session.search_index.is_due(now_ms, idle_delay_ms)
        })
    }

    fn flush_matching_search_indexes<S, F>(
        &mut self,
        storage: &mut S,
        max_count: usize,
        matches: F,
    ) -> usize
    where
        S: StoragePort + ?Sized,
        F: Fn(&DocumentSession) -> bool,
    {
        if max_count == 0 || !self.has_deferred_search_indexes() {
            return 0;
        }
        let ids: Vec<String> = self
            .sessions
            .iter()
            .filter(|(_, session)| matches(session))
            .take(max_count)
            .map(|(id, _)| id.clone())
            .collect();
        let mut flushed = 0_usize;
        for local_id in ids {
            if self
                .flush_session_search_index(storage, &local_id)
                .unwrap_or(false)
            {
                flushed += 1;
            }
        }
        flushed
    }
}
