//! Explicit closed handle sync-mode state machine unifying foreground native
//! sync, bounded background sync (`cold_start` / `drain`), active `proto_call`
//! draining, cancellation, and close synchronization under a single mutex and
//! condition variable.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::Duration;

use super::events::PushEventQueue;
use super::runtime::NativeSyncDriver;

/// Active cancellable background sync run slot tracked by [`HandleSyncState`].
pub(crate) struct ActiveBgRun {
    pub(crate) cancel: Arc<AtomicBool>,
    pub(crate) extra_wake: Option<Arc<Condvar>>,
}

impl ActiveBgRun {
    fn new() -> (Self, Arc<AtomicBool>) {
        let cancel = Arc::new(AtomicBool::new(false));
        (
            Self {
                cancel: Arc::clone(&cancel),
                extra_wake: None,
            },
            cancel,
        )
    }

    fn signal_cancel(&self) {
        self.cancel.store(true, Ordering::Release);
        if let Some(extra) = self.extra_wake.as_ref() {
            extra.notify_all();
        }
    }
}

/// Closed set of sync-coordination states for one open native engine handle.
enum HandleSyncMode {
    Idle,
    Transitioning {
        close_requested: bool,
    },
    Foreground {
        driver: Arc<NativeSyncDriver>,
        drain_run: Option<ActiveBgRun>,
    },
    ColdStart {
        run: ActiveBgRun,
    },
    Drain {
        run: ActiveBgRun,
    },
    Closing {
        pending_bg: Option<ActiveBgRun>,
        orphan_driver: Option<Arc<NativeSyncDriver>>,
    },
    Closed,
}

struct HandleSyncInner {
    mode: HandleSyncMode,
    proto_calls_active: usize,
}

/// Synchronized state machine coordinating foreground native sync, background
/// sync, cancellation, `proto_call` serialization, and close barriers.
pub(crate) struct HandleSyncState {
    inner: Mutex<HandleSyncInner>,
    wake: Condvar,
}

impl HandleSyncState {
    pub(crate) fn new() -> Self {
        Self {
            inner: Mutex::new(HandleSyncInner {
                mode: HandleSyncMode::Idle,
                proto_calls_active: 0,
            }),
            wake: Condvar::new(),
        }
    }

    /// Waits for reconfigure, rejects `Closing`/`Closed`, and snapshots driver.
    pub(crate) fn begin_proto_call(self: &Arc<Self>) -> Result<ProtoCallGuard, String> {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        while matches!(guard.mode, HandleSyncMode::Transitioning { .. }) {
            guard = self
                .wake
                .wait(guard)
                .unwrap_or_else(PoisonError::into_inner);
        }
        if matches!(
            guard.mode,
            HandleSyncMode::ColdStart { .. }
                | HandleSyncMode::Closing { .. }
                | HandleSyncMode::Closed
        ) {
            return Err("Native engine handle is busy with cold_start sync or closed.".to_owned());
        }
        guard.proto_calls_active = guard.proto_calls_active.saturating_add(1);
        let driver = match &guard.mode {
            HandleSyncMode::Foreground { driver, .. } => Some(Arc::clone(driver)),
            _ => None,
        };
        Ok(ProtoCallGuard {
            state: Arc::clone(self),
            driver,
        })
    }

    fn end_proto_call(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        guard.proto_calls_active = guard.proto_calls_active.saturating_sub(1);
        if guard.proto_calls_active == 0 {
            self.wake.notify_all();
        }
    }

    /// Transitions `Idle`/`Foreground` to `Transitioning` and drains `proto_call`s.
    pub(crate) fn begin_driver_reconfigure(self: &Arc<Self>) -> Result<ReconfigureGuard, String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "Handle sync state lock poisoned.".to_owned())?;
        while matches!(guard.mode, HandleSyncMode::Transitioning { .. }) {
            guard = self
                .wake
                .wait(guard)
                .map_err(|_| "Handle sync state lock poisoned.".to_owned())?;
        }
        let previous = match std::mem::replace(&mut guard.mode, HandleSyncMode::Idle) {
            HandleSyncMode::Idle => None,
            HandleSyncMode::Foreground {
                driver,
                drain_run: None,
            } => Some(driver),
            other @ HandleSyncMode::Foreground {
                drain_run: Some(_), ..
            } => {
                guard.mode = other;
                return Err(
                    "Cannot reconfigure native sync while a drain background sync is running."
                        .to_owned(),
                );
            }
            other @ (HandleSyncMode::ColdStart { .. } | HandleSyncMode::Drain { .. }) => {
                guard.mode = other;
                return Err(
                    "Cannot reconfigure native sync while a background sync is running on this handle."
                        .to_owned(),
                );
            }
            other @ (HandleSyncMode::Closing { .. } | HandleSyncMode::Closed) => {
                guard.mode = other;
                return Err("Native engine handle is closed or closing.".to_owned());
            }
            HandleSyncMode::Transitioning { .. } => {
                return Err("Native sync reconfiguration state conflict.".to_owned());
            }
        };
        guard.mode = HandleSyncMode::Transitioning {
            close_requested: false,
        };
        while guard.proto_calls_active > 0 {
            guard = self
                .wake
                .wait(guard)
                .unwrap_or_else(PoisonError::into_inner);
        }
        Ok(ReconfigureGuard {
            state: Arc::clone(self),
            previous,
            committed: false,
        })
    }

    fn finish_driver_reconfigure(
        &self,
        new_driver: Option<Arc<NativeSyncDriver>>,
    ) -> Result<(), (String, Option<Arc<NativeSyncDriver>>)> {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        let HandleSyncMode::Transitioning { close_requested } = guard.mode else {
            return Err((
                "Native sync reconfiguration state conflict.".to_owned(),
                new_driver,
            ));
        };
        if close_requested {
            guard.mode = HandleSyncMode::Closing {
                pending_bg: None,
                orphan_driver: new_driver,
            };
            self.wake.notify_all();
            return Err((
                "Native engine handle closed during native sync reconfiguration.".to_owned(),
                None,
            ));
        }
        guard.mode = new_driver.map_or(HandleSyncMode::Idle, |driver| HandleSyncMode::Foreground {
            driver,
            drain_run: None,
        });
        self.wake.notify_all();
        Ok(())
    }

    fn abort_driver_reconfigure(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        if let HandleSyncMode::Transitioning { close_requested } = guard.mode {
            guard.mode = if close_requested {
                HandleSyncMode::Closing {
                    pending_bg: None,
                    orphan_driver: None,
                }
            } else {
                HandleSyncMode::Idle
            };
            self.wake.notify_all();
        }
    }

    /// Claims the handle for a `cold_start` background sync (allowed only from `Idle`).
    pub(crate) fn begin_cold_start(self: &Arc<Self>) -> Result<BackgroundRunGuard, String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "Handle sync state lock poisoned.".to_owned())?;
        match &guard.mode {
            HandleSyncMode::Idle => {
                let (run, cancel) = ActiveBgRun::new();
                guard.mode = HandleSyncMode::ColdStart { run };
                Ok(BackgroundRunGuard {
                    state: Arc::clone(self),
                    cancel,
                })
            }
            HandleSyncMode::Foreground { .. } | HandleSyncMode::Transitioning { .. } => Err(
                "Cannot run cold_start background sync while foreground native sync driver is active on this handle; use mode=\"drain\" or a dedicated handle."
                    .to_owned(),
            ),
            HandleSyncMode::ColdStart { .. } | HandleSyncMode::Drain { .. } => {
                Err("Background sync is already running on this handle.".to_owned())
            }
            HandleSyncMode::Closing { .. } | HandleSyncMode::Closed => {
                Err("Native engine handle is closed or closing.".to_owned())
            }
        }
    }

    /// Claims the handle for a `drain` background sync (allowed from `Idle` or
    /// `Foreground { drain_run: None }`).
    pub(crate) fn begin_drain(self: &Arc<Self>) -> Result<BackgroundRunGuard, String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "Handle sync state lock poisoned.".to_owned())?;
        match &mut guard.mode {
            HandleSyncMode::Idle => {
                let (run, cancel) = ActiveBgRun::new();
                guard.mode = HandleSyncMode::Drain { run };
                Ok(BackgroundRunGuard {
                    state: Arc::clone(self),
                    cancel,
                })
            }
            HandleSyncMode::Foreground {
                drain_run: slot @ None,
                ..
            } => {
                let (run, cancel) = ActiveBgRun::new();
                *slot = Some(run);
                Ok(BackgroundRunGuard {
                    state: Arc::clone(self),
                    cancel,
                })
            }
            HandleSyncMode::Foreground {
                drain_run: Some(_), ..
            }
            | HandleSyncMode::ColdStart { .. }
            | HandleSyncMode::Drain { .. } => {
                Err("Background sync is already running on this handle.".to_owned())
            }
            HandleSyncMode::Transitioning { .. } => {
                Err("Native sync driver is currently reconfiguring.".to_owned())
            }
            HandleSyncMode::Closing { .. } | HandleSyncMode::Closed => {
                Err("Native engine handle is closed or closing.".to_owned())
            }
        }
    }

    pub(crate) fn attach_bg_wake(&self, extra_wake: &Arc<Condvar>) {
        if let Ok(mut guard) = self.inner.lock() {
            let slot = match &mut guard.mode {
                HandleSyncMode::ColdStart { run }
                | HandleSyncMode::Drain { run }
                | HandleSyncMode::Foreground {
                    drain_run: Some(run),
                    ..
                }
                | HandleSyncMode::Closing {
                    pending_bg: Some(run),
                    ..
                } => Some(run),
                _ => None,
            };
            if let Some(run) = slot {
                let already_cancelled = run.cancel.load(Ordering::Acquire);
                run.extra_wake = Some(Arc::clone(extra_wake));
                if already_cancelled {
                    extra_wake.notify_all();
                }
            }
        }
    }

    /// Requests immediate cancellation of any active background sync run.
    pub(crate) fn request_bg_cancel(&self) {
        if let Ok(guard) = self.inner.lock() {
            match &guard.mode {
                HandleSyncMode::ColdStart { run }
                | HandleSyncMode::Drain { run }
                | HandleSyncMode::Foreground {
                    drain_run: Some(run),
                    ..
                }
                | HandleSyncMode::Closing {
                    pending_bg: Some(run),
                    ..
                } => run.signal_cancel(),
                _ => {}
            }
            self.wake.notify_all();
        }
    }

    pub(crate) fn wait_for_bg_cancel(&self, timeout: Duration, cancel: &AtomicBool) {
        if cancel.load(Ordering::Acquire) || timeout.is_zero() {
            return;
        }
        if let Ok(guard) = self.inner.lock()
            && !cancel.load(Ordering::Acquire)
        {
            let _ = self.wake.wait_timeout(guard, timeout);
        }
    }

    fn finish_bg_run(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        let next = match std::mem::replace(&mut guard.mode, HandleSyncMode::Idle) {
            HandleSyncMode::ColdStart { run } | HandleSyncMode::Drain { run } => {
                run.signal_cancel();
                HandleSyncMode::Idle
            }
            HandleSyncMode::Foreground { driver, drain_run } => {
                if let Some(run) = drain_run {
                    run.signal_cancel();
                }
                HandleSyncMode::Foreground {
                    driver,
                    drain_run: None,
                }
            }
            HandleSyncMode::Closing {
                pending_bg,
                orphan_driver,
            } => {
                if let Some(run) = pending_bg {
                    run.signal_cancel();
                }
                HandleSyncMode::Closing {
                    pending_bg: None,
                    orphan_driver,
                }
            }
            other => other,
        };
        guard.mode = next;
        self.wake.notify_all();
    }

    /// Cancels/waits for background sync and `proto_call`s, shuts down driver, and closes.
    pub(crate) fn close_and_wait(&self, events: &PushEventQueue) {
        let driver_to_shutdown = {
            let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
            while let HandleSyncMode::Transitioning {
                ref mut close_requested,
            } = guard.mode
            {
                *close_requested = true;
                guard = self
                    .wake
                    .wait(guard)
                    .unwrap_or_else(PoisonError::into_inner);
            }
            let (driver, pending_bg) =
                match std::mem::replace(&mut guard.mode, HandleSyncMode::Closed) {
                    HandleSyncMode::Foreground { driver, drain_run } => (Some(driver), drain_run),
                    HandleSyncMode::ColdStart { run } | HandleSyncMode::Drain { run } => {
                        (None, Some(run))
                    }
                    HandleSyncMode::Closing {
                        pending_bg,
                        orphan_driver,
                    } => (orphan_driver, pending_bg),
                    HandleSyncMode::Idle
                    | HandleSyncMode::Closed
                    | HandleSyncMode::Transitioning { .. } => (None, None),
                };
            if let Some(ref run) = pending_bg {
                run.signal_cancel();
            }
            guard.mode = HandleSyncMode::Closing {
                pending_bg,
                orphan_driver: None,
            };
            self.wake.notify_all();
            while matches!(
                guard.mode,
                HandleSyncMode::Closing {
                    pending_bg: Some(_),
                    ..
                }
            ) || guard.proto_calls_active > 0
            {
                guard = self
                    .wake
                    .wait(guard)
                    .unwrap_or_else(PoisonError::into_inner);
            }
            guard.mode = HandleSyncMode::Closed;
            self.wake.notify_all();
            driver
        };

        if let Some(driver) = driver_to_shutdown {
            driver.shutdown();
        }
        events.close();
    }
}

/// RAII guard tracking one active `proto_call` and its snapshotted foreground driver.
pub(crate) struct ProtoCallGuard {
    state: Arc<HandleSyncState>,
    pub(crate) driver: Option<Arc<NativeSyncDriver>>,
}

impl Drop for ProtoCallGuard {
    fn drop(&mut self) {
        self.state.end_proto_call();
    }
}

/// RAII guard owning a `Transitioning` reconfigure slot; rolls back cleanly on
/// early return or panic if `finish` is never called.
pub(crate) struct ReconfigureGuard {
    state: Arc<HandleSyncState>,
    previous: Option<Arc<NativeSyncDriver>>,
    committed: bool,
}

impl ReconfigureGuard {
    pub(crate) fn take_previous(&mut self) -> Option<Arc<NativeSyncDriver>> {
        self.previous.take()
    }

    pub(crate) fn finish(
        mut self,
        new_driver: Option<Arc<NativeSyncDriver>>,
    ) -> Result<(), (String, Option<Arc<NativeSyncDriver>>)> {
        self.committed = true;
        self.state.finish_driver_reconfigure(new_driver)
    }
}

impl Drop for ReconfigureGuard {
    fn drop(&mut self) {
        if !self.committed {
            self.state.abort_driver_reconfigure();
        }
    }
}

/// RAII guard owning one active background sync slot in [`HandleSyncState`].
pub(crate) struct BackgroundRunGuard {
    pub(crate) state: Arc<HandleSyncState>,
    pub(crate) cancel: Arc<AtomicBool>,
}

impl Drop for BackgroundRunGuard {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
        self.state.finish_bg_run();
    }
}
