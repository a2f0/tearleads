//! Explicit closed state machine for a process lifetime's Loro crash-window
//! policy, open-window tracking, and ended-lifetime attribution context
//! (`formal/tla/document-sync/VoidUpdateProgress.tla`, `#3194`).

use std::sync::atomic::{AtomicU64, Ordering};

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::document_runtime::mark_loro_windows_not_counting;
use tearleads_core::canonical::StringSet;

use crate::sync::runner::executor::DefaultSyncLaneExecutor;

static NEXT_LORO_LIFETIME_SEQ: AtomicU64 = AtomicU64::new(1);

/// Host capability policy controlling whether a process lifetime opens
/// `document_loro_windows` rows and whether single-update orphans may count
/// `loro_runtime` attempts (`docs/sync/advisory-op-spans.md`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LoroWindowPolicy {
    /// CLI / hosts without lifetime-death attribution: open no read windows.
    Disabled,
    /// Persistent host without hidden/clean-exit markers: open read windows
    /// with `counts = false` so crashes isolate suspects without charging
    /// attempts on user-ended deaths (`HiddenKill`).
    #[default]
    IsolateOnly,
    /// Host supplying hidden/clean-exit markers (`note_ended_hidden_lifetime`):
    /// visible single-update crashes count toward `MAX_LORO_RUNTIME_ATTEMPTS`.
    CountVisibleDeaths,
}

/// Closed state of one process lifetime's Loro crash-window tracker.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum LoroLifetimeStatus {
    /// No lifetime ID has been assigned yet.
    #[default]
    Unassigned,
    /// Healthy lifetime with zero open Loro windows.
    Idle {
        /// Stable process/worker lifetime ID.
        lifetime_id: String,
        /// Monotonic window sequence counter.
        next_window_seq: u64,
    },
    /// Healthy lifetime with one or more open Loro windows (`open_windows >= 1`).
    Reading {
        /// Stable process/worker lifetime ID.
        lifetime_id: String,
        /// Monotonic window sequence counter.
        next_window_seq: u64,
        /// Active open window count (`>= 1`).
        open_windows: u32,
    },
    /// Lifetime that has encountered a runtime failure; all subsequent windows
    /// are non-counting (`counts = false`) for the rest of this process.
    Failed {
        /// Stable process/worker lifetime ID.
        lifetime_id: String,
        /// Monotonic window sequence counter.
        next_window_seq: u64,
        /// Active open window count.
        open_windows: u32,
    },
}

impl LoroLifetimeStatus {
    /// Returns the assigned `lifetime_id`, if any.
    #[must_use]
    pub fn lifetime_id(&self) -> Option<&str> {
        match self {
            Self::Unassigned => None,
            Self::Idle { lifetime_id, .. }
            | Self::Reading { lifetime_id, .. }
            | Self::Failed { lifetime_id, .. } => Some(lifetime_id.as_str()),
        }
    }
}

/// Typed events accepted by [`transition_loro_lifetime`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) enum LoroLifetimeEvent {
    Assign { lifetime_id: String },
    OpenWindow { now_ms: u64, allow_count: bool },
    CloseWindow,
    MarkFailed { now_ms: u64 },
}

/// Borrowed descriptor of one active Loro window in a process lifetime.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoroReadWindowScope<'a> {
    /// Process/worker lifetime ID stored in `document_loro_windows.lifetime_id`.
    pub lifetime_id: &'a str,
    /// Unique window ID within `lifetime_id` stored in `document_loro_windows.window_id`.
    pub window_id: &'a str,
    /// `true` when this lifetime has met no prior failure, has no other open
    /// window, and the host policy permits counting visible deaths.
    pub counts: bool,
}

/// Owned descriptor returned when a window opens in [`LoroLifetimeState`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) struct OwnedLoroWindowScope {
    lifetime_id: String,
    window_id: String,
    counts: bool,
}

impl OwnedLoroWindowScope {
    #[must_use]
    pub(in crate::sync) fn as_ref(&self) -> LoroReadWindowScope<'_> {
        LoroReadWindowScope {
            lifetime_id: &self.lifetime_id,
            window_id: &self.window_id,
            counts: self.counts,
        }
    }
}

fn mint_fallback_lifetime_id(now_ms: u64) -> String {
    let seq = NEXT_LORO_LIFETIME_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("life-{now_ms}-{seq}")
}

fn assign_lifetime_id(status: LoroLifetimeStatus, lifetime_id: String) -> LoroLifetimeStatus {
    if lifetime_id.is_empty() {
        return status;
    }
    match status {
        LoroLifetimeStatus::Unassigned => LoroLifetimeStatus::Idle {
            lifetime_id,
            next_window_seq: 0,
        },
        LoroLifetimeStatus::Idle {
            next_window_seq, ..
        } => LoroLifetimeStatus::Idle {
            lifetime_id,
            next_window_seq,
        },
        LoroLifetimeStatus::Reading {
            next_window_seq,
            open_windows,
            ..
        } => LoroLifetimeStatus::Reading {
            lifetime_id,
            next_window_seq,
            open_windows,
        },
        LoroLifetimeStatus::Failed {
            next_window_seq,
            open_windows,
            ..
        } => LoroLifetimeStatus::Failed {
            lifetime_id,
            next_window_seq,
            open_windows,
        },
    }
}

fn open_lifetime_window(
    status: LoroLifetimeStatus,
    policy: LoroWindowPolicy,
    now_ms: u64,
    allow_count: bool,
) -> (LoroLifetimeStatus, Option<OwnedLoroWindowScope>) {
    if policy == LoroWindowPolicy::Disabled {
        return (status, None);
    }
    let (lifetime_id, next_window_seq, open_windows, failed) = match status {
        LoroLifetimeStatus::Unassigned => (mint_fallback_lifetime_id(now_ms), 0, 0, false),
        LoroLifetimeStatus::Idle {
            lifetime_id,
            next_window_seq,
        } => (lifetime_id, next_window_seq, 0, false),
        LoroLifetimeStatus::Reading {
            lifetime_id,
            next_window_seq,
            open_windows,
        } => (lifetime_id, next_window_seq, open_windows, false),
        LoroLifetimeStatus::Failed {
            lifetime_id,
            next_window_seq,
            open_windows,
        } => (lifetime_id, next_window_seq, open_windows, true),
    };
    let seq = next_window_seq.saturating_add(1);
    let counts = !failed
        && open_windows == 0
        && allow_count
        && policy == LoroWindowPolicy::CountVisibleDeaths;
    let scope = OwnedLoroWindowScope {
        lifetime_id: lifetime_id.clone(),
        window_id: format!("w-{seq}"),
        counts,
    };
    let next_open = open_windows.saturating_add(1);
    let next = if failed {
        LoroLifetimeStatus::Failed {
            lifetime_id,
            next_window_seq: seq,
            open_windows: next_open,
        }
    } else {
        LoroLifetimeStatus::Reading {
            lifetime_id,
            next_window_seq: seq,
            open_windows: next_open,
        }
    };
    (next, Some(scope))
}

fn close_lifetime_window(status: LoroLifetimeStatus) -> LoroLifetimeStatus {
    match status {
        LoroLifetimeStatus::Reading {
            lifetime_id,
            next_window_seq,
            open_windows,
        } if open_windows <= 1 => LoroLifetimeStatus::Idle {
            lifetime_id,
            next_window_seq,
        },
        LoroLifetimeStatus::Reading {
            lifetime_id,
            next_window_seq,
            open_windows,
        } => LoroLifetimeStatus::Reading {
            lifetime_id,
            next_window_seq,
            open_windows: open_windows - 1,
        },
        LoroLifetimeStatus::Failed {
            lifetime_id,
            next_window_seq,
            open_windows,
        } => LoroLifetimeStatus::Failed {
            lifetime_id,
            next_window_seq,
            open_windows: open_windows.saturating_sub(1),
        },
        other => other,
    }
}

fn mark_lifetime_failed(status: LoroLifetimeStatus, now_ms: u64) -> LoroLifetimeStatus {
    match status {
        LoroLifetimeStatus::Unassigned => LoroLifetimeStatus::Failed {
            lifetime_id: mint_fallback_lifetime_id(now_ms),
            next_window_seq: 0,
            open_windows: 0,
        },
        LoroLifetimeStatus::Idle {
            lifetime_id,
            next_window_seq,
        } => LoroLifetimeStatus::Failed {
            lifetime_id,
            next_window_seq,
            open_windows: 0,
        },
        LoroLifetimeStatus::Reading {
            lifetime_id,
            next_window_seq,
            open_windows,
        }
        | LoroLifetimeStatus::Failed {
            lifetime_id,
            next_window_seq,
            open_windows,
        } => LoroLifetimeStatus::Failed {
            lifetime_id,
            next_window_seq,
            open_windows,
        },
    }
}

/// Pure transition function for [`LoroLifetimeStatus`].
#[must_use]
pub(in crate::sync) fn transition_loro_lifetime(
    status: LoroLifetimeStatus,
    policy: LoroWindowPolicy,
    event: LoroLifetimeEvent,
) -> (LoroLifetimeStatus, Option<OwnedLoroWindowScope>) {
    match event {
        LoroLifetimeEvent::Assign { lifetime_id } => {
            (assign_lifetime_id(status, lifetime_id), None)
        }
        LoroLifetimeEvent::OpenWindow {
            now_ms,
            allow_count,
        } => open_lifetime_window(status, policy, now_ms, allow_count),
        LoroLifetimeEvent::CloseWindow => (close_lifetime_window(status), None),
        LoroLifetimeEvent::MarkFailed { now_ms } => (mark_lifetime_failed(status, now_ms), None),
    }
}

/// Per-process Loro lifetime state held by [`DefaultSyncLaneExecutor`].
#[derive(Debug, Clone, Default)]
pub(in crate::sync) struct LoroLifetimeState {
    pub(in crate::sync) status: LoroLifetimeStatus,
    pub(in crate::sync) policy: LoroWindowPolicy,
    pub(in crate::sync) ended_hidden_lifetimes: StringSet,
    pub(in crate::sync) ended_failed_lifetimes: StringSet,
}

impl DefaultSyncLaneExecutor {
    /// Configures an explicit Loro crash-window `lifetime_id` for this executor.
    #[must_use]
    pub fn with_loro_lifetime_id(mut self, lifetime_id: impl Into<String>) -> Self {
        self.set_loro_lifetime_id(lifetime_id);
        self
    }

    /// Sets this executor's Loro crash-window `lifetime_id`.
    pub fn set_loro_lifetime_id(&mut self, lifetime_id: impl Into<String>) {
        let prev = std::mem::take(&mut self.loro_lifetime.status);
        let (next, _) = transition_loro_lifetime(
            prev,
            self.loro_lifetime.policy,
            LoroLifetimeEvent::Assign {
                lifetime_id: lifetime_id.into(),
            },
        );
        self.loro_lifetime.status = next;
    }

    /// Returns this executor's current Loro crash-window `lifetime_id`, if assigned.
    #[must_use]
    pub fn loro_lifetime_id(&self) -> Option<&str> {
        self.loro_lifetime.status.lifetime_id()
    }

    /// Configures this executor's [`LoroWindowPolicy`].
    #[must_use]
    pub fn with_loro_window_policy(mut self, policy: LoroWindowPolicy) -> Self {
        self.loro_lifetime.policy = policy;
        self
    }

    /// Sets this executor's [`LoroWindowPolicy`].
    pub fn set_loro_window_policy(&mut self, policy: LoroWindowPolicy) {
        self.loro_lifetime.policy = policy;
    }

    /// Returns this executor's active [`LoroWindowPolicy`].
    #[must_use]
    pub const fn loro_window_policy(&self) -> LoroWindowPolicy {
        self.loro_lifetime.policy
    }

    /// Records that `lifetime_id` ended while the app was hidden (`HiddenKill`),
    /// so claiming its orphaned windows discards them without counting or isolating.
    pub fn note_ended_hidden_lifetime(&mut self, lifetime_id: impl Into<String>) {
        let id = lifetime_id.into();
        if !id.is_empty() {
            let _ = self.loro_lifetime.ended_hidden_lifetimes.insert(id);
        }
    }

    /// Records that `lifetime_id` had already met a runtime failure before ending
    /// (`failedInLife`), so claiming its orphaned windows isolates instead of counting.
    pub fn note_ended_failed_lifetime(&mut self, lifetime_id: impl Into<String>) {
        let id = lifetime_id.into();
        if !id.is_empty() {
            let _ = self.loro_lifetime.ended_failed_lifetimes.insert(id);
        }
    }

    /// Marks the current lifetime failed (`LoroLifetimeStatus::Failed`) and marks
    /// any open durable windows of this lifetime non-counting.
    ///
    /// # Errors
    /// Returns [`RepoError::Storage`].
    pub fn mark_loro_lifetime_failed<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        now_ms: u64,
    ) -> Result<(), RepoError> {
        let prev = std::mem::take(&mut self.loro_lifetime.status);
        let (next, _) = transition_loro_lifetime(
            prev,
            self.loro_lifetime.policy,
            LoroLifetimeEvent::MarkFailed { now_ms },
        );
        self.loro_lifetime.status = next;
        if let Some(lid) = self.loro_lifetime.status.lifetime_id() {
            let _ = mark_loro_windows_not_counting(storage, lid)?;
        }
        Ok(())
    }

    pub(in crate::sync) fn carry_over_loro_lifetime_from(&mut self, prev: &Self) {
        self.loro_lifetime.policy = prev.loro_lifetime.policy;
        if matches!(self.loro_lifetime.status, LoroLifetimeStatus::Unassigned)
            && !matches!(prev.loro_lifetime.status, LoroLifetimeStatus::Unassigned)
        {
            self.loro_lifetime.status = prev.loro_lifetime.status.clone();
        }
        for id in &prev.loro_lifetime.ended_hidden_lifetimes {
            let _ = self.loro_lifetime.ended_hidden_lifetimes.insert(id.clone());
        }
        for id in &prev.loro_lifetime.ended_failed_lifetimes {
            let _ = self.loro_lifetime.ended_failed_lifetimes.insert(id.clone());
        }
    }

    pub(in crate::sync) fn ensure_loro_lifetime_id(&mut self, now_ms: u64) -> String {
        if let Some(existing) = self.loro_lifetime.status.lifetime_id() {
            return existing.to_owned();
        }
        let fresh = mint_fallback_lifetime_id(now_ms);
        self.set_loro_lifetime_id(fresh.clone());
        fresh
    }

    fn begin_loro_window(
        &mut self,
        now_ms: u64,
        allow_count: bool,
    ) -> Option<OwnedLoroWindowScope> {
        let prev = std::mem::take(&mut self.loro_lifetime.status);
        let (next, scope) = transition_loro_lifetime(
            prev,
            self.loro_lifetime.policy,
            LoroLifetimeEvent::OpenWindow {
                now_ms,
                allow_count,
            },
        );
        self.loro_lifetime.status = next;
        scope
    }

    pub(in crate::sync) fn begin_loro_read_window(
        &mut self,
        now_ms: u64,
    ) -> Option<OwnedLoroWindowScope> {
        self.begin_loro_window(now_ms, true)
    }

    pub(in crate::sync) fn begin_loro_history_window(
        &mut self,
        now_ms: u64,
    ) -> Option<OwnedLoroWindowScope> {
        self.begin_loro_window(now_ms, false)
    }

    pub(in crate::sync) fn end_loro_window(&mut self) {
        let prev = std::mem::take(&mut self.loro_lifetime.status);
        let (next, _) = transition_loro_lifetime(
            prev,
            self.loro_lifetime.policy,
            LoroLifetimeEvent::CloseWindow,
        );
        self.loro_lifetime.status = next;
    }
}
