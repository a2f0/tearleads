//! When [`WasmSyncRuntime`] deletes the attachment files that nothing uses.

use tearleads_engine::sync::attachments::delete_unused_files;

use crate::host_bridge::{EngineHostCallbacks, HostBlobStore, HostStoragePort};
use crate::session_state::StoredFiles;
use crate::sync_runtime::WasmSyncRuntime;

/// How long a session waits before its first run. An import of files can go on here
/// after another tab ran the engine, and this session does not know what that tab
/// stored.
pub(crate) const FIRST_RUN_DELAY_MS: u64 = 5 * 60 * 1_000;
/// How long the runtime rests between two runs of a round.
pub(crate) const NEXT_RUN_DELAY_MS: u64 = 1_000;
/// How long the queue rests after a round.
pub(crate) const NEXT_ROUND_DELAY_MS: u64 = 10 * 60 * 1_000;
/// How many queued files one run looks at.
pub(crate) const FILES_PER_RUN: usize = 8;

/// Closed state of the rounds that go through the queue of unused files, a few files
/// per run.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) enum UnusedFilesSchedule {
    /// The session has not synced yet.
    #[default]
    NotStarted,
    /// The next round starts with the first idle sync step from `from_ms` on.
    BetweenRounds { from_ms: u64 },
    /// The round goes on after the file `after`, from `from_ms` on.
    InRound { from_ms: u64, after: String },
}

/// Typed events transitioning [`UnusedFilesSchedule`].
#[derive(Debug)]
pub(crate) enum UnusedFilesEvent {
    /// The session syncs.
    Syncs { now_ms: u64 },
    /// A run has ended. More files are queued after `next_after`, if it is set.
    RunEnded {
        now_ms: u64,
        next_after: Option<String>,
    },
}

/// Pure transition of [`UnusedFilesSchedule`].
pub(crate) fn transition_unused_files(
    state: UnusedFilesSchedule,
    event: UnusedFilesEvent,
) -> UnusedFilesSchedule {
    match (state, event) {
        (UnusedFilesSchedule::NotStarted, UnusedFilesEvent::Syncs { now_ms }) => {
            UnusedFilesSchedule::BetweenRounds {
                from_ms: now_ms.saturating_add(FIRST_RUN_DELAY_MS),
            }
        }
        (state, UnusedFilesEvent::Syncs { .. })
        | (state @ UnusedFilesSchedule::NotStarted, UnusedFilesEvent::RunEnded { .. }) => state,
        (_, UnusedFilesEvent::RunEnded { now_ms, next_after }) => match next_after {
            Some(after) => UnusedFilesSchedule::InRound {
                from_ms: now_ms.saturating_add(NEXT_RUN_DELAY_MS),
                after,
            },
            None => UnusedFilesSchedule::BetweenRounds {
                from_ms: now_ms.saturating_add(NEXT_ROUND_DELAY_MS),
            },
        },
    }
}

impl WasmSyncRuntime {
    fn transition_unused_files(&mut self, event: UnusedFilesEvent) {
        let state = std::mem::take(&mut self.unused_files);
        self.unused_files = transition_unused_files(state, event);
    }

    /// Deletes a few unused files if a run is due and no request is in flight: the
    /// answer to a request can store a file before the row that names it.
    pub(crate) fn delete_unused_files_if_due<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        stored_files: &StoredFiles,
        now_ms: u64,
    ) {
        self.transition_unused_files(UnusedFilesEvent::Syncs { now_ms });
        let (from_ms, after) = match &self.unused_files {
            UnusedFilesSchedule::NotStarted => return,
            UnusedFilesSchedule::BetweenRounds { from_ms } => (*from_ms, None),
            UnusedFilesSchedule::InRound { from_ms, after } => (*from_ms, Some(after.as_str())),
        };
        if now_ms < from_ms || self.driver.is_http_in_flight() {
            return;
        }
        let next_after = delete_unused_files(
            &mut HostStoragePort::new(host),
            &mut HostBlobStore::new(host),
            &|storage_key| stored_files.contains(storage_key),
            after,
            FILES_PER_RUN,
        );
        self.transition_unused_files(UnusedFilesEvent::RunEnded { now_ms, next_after });
    }

    /// When the round that is under way needs a wake-up, so that a long queue does not
    /// wait for the user. A request in flight brings the runtime back itself.
    pub(crate) fn unused_files_wakeup_ms(&self, now_ms: u64) -> Option<u64> {
        match self.unused_files {
            UnusedFilesSchedule::InRound { from_ms, .. } => {
                (from_ms > now_ms || !self.driver.is_http_in_flight()).then_some(from_ms)
            }
            UnusedFilesSchedule::NotStarted | UnusedFilesSchedule::BetweenRounds { .. } => None,
        }
    }
}

#[cfg(test)]
#[path = "tests_unused_files.rs"]
mod tests;
