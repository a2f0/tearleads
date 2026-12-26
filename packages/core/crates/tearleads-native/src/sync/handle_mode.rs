//! Explicit closed handle sync-mode state machine unifying foreground native
//! sync, bounded background sync (`cold_start` / `drain`), cancellation, and
//! close synchronization under a single mutex and condition variable.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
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
    /// Neither foreground native sync nor background sync is active.
    Idle,
    /// `enable_native_sync` is swapping or starting a foreground driver.
    Transitioning { close_requested: bool },
    /// Foreground native sync owns the handle; an optional `drain` wait may run.
    Foreground {
        driver: Arc<NativeSyncDriver>,
        drain_run: Option<ActiveBgRun>,
    },
    /// Headless background sync (`cold_start` or idle `drain`) owns the handle.
    Background { run: ActiveBgRun },
    /// Handle is closing; waiting for any active background run or orphaned driver to exit.
    Closing {
        pending_bg: Option<ActiveBgRun>,
        orphan_driver: Option<Arc<NativeSyncDriver>>,
    },
    /// Handle is permanently closed; no further sync work may begin.
    Closed,
}

/// Synchronized state machine coordinating foreground native sync, background
/// sync, cancellation, and close barriers on one engine handle.
pub(crate) struct HandleSyncState {
    mode: Mutex<HandleSyncMode>,
    wake: Condvar,
}

impl HandleSyncState {
    pub(crate) fn new() -> Self {
        Self {
            mode: Mutex::new(HandleSyncMode::Idle),
            wake: Condvar::new(),
        }
    }

    /// Waits for any in-progress `enable_native_sync` reconfigure to settle
    /// before a caller acquires `entry.instance.lock()`, ensuring concurrent
    /// `proto_call` dispatches never observe an absent driver mid-swap.
    pub(crate) fn wait_while_transitioning(&self) {
        let Ok(mut guard) = self.mode.lock() else {
            return;
        };
        while matches!(&*guard, HandleSyncMode::Transitioning { .. }) {
            if let Ok(g) = self.wake.wait(guard) {
                guard = g;
            } else {
                return;
            }
        }
    }

    pub(crate) fn active_driver(&self) -> Option<Arc<NativeSyncDriver>> {
        let guard = self.mode.lock().ok()?;
        match &*guard {
            HandleSyncMode::Foreground { driver, .. } => Some(Arc::clone(driver)),
            _ => None,
        }
    }

    /// Transitions `Idle` or `Foreground { drain_run: None }` into
    /// `Transitioning`, returning any prior foreground driver to shut down
    /// outside the mutex.
    pub(crate) fn begin_driver_reconfigure(&self) -> Result<Option<Arc<NativeSyncDriver>>, String> {
        let mut guard = self
            .mode
            .lock()
            .map_err(|_| "Handle sync state lock poisoned.".to_owned())?;
        while matches!(&*guard, HandleSyncMode::Transitioning { .. }) {
            guard = self
                .wake
                .wait(guard)
                .map_err(|_| "Handle sync state lock poisoned.".to_owned())?;
        }
        match std::mem::replace(&mut *guard, HandleSyncMode::Idle) {
            HandleSyncMode::Idle => {
                *guard = HandleSyncMode::Transitioning {
                    close_requested: false,
                };
                Ok(None)
            }
            HandleSyncMode::Foreground {
                driver,
                drain_run: None,
            } => {
                *guard = HandleSyncMode::Transitioning {
                    close_requested: false,
                };
                Ok(Some(driver))
            }
            other @ HandleSyncMode::Foreground {
                drain_run: Some(_), ..
            } => {
                *guard = other;
                Err(
                    "Cannot reconfigure native sync while a drain background sync is running."
                        .to_owned(),
                )
            }
            other @ HandleSyncMode::Background { .. } => {
                *guard = other;
                Err(
                    "Cannot reconfigure native sync while a background sync is running on this handle."
                        .to_owned(),
                )
            }
            other @ (HandleSyncMode::Closing { .. } | HandleSyncMode::Closed) => {
                *guard = other;
                Err("Native engine handle is closed or closing.".to_owned())
            }
            HandleSyncMode::Transitioning { .. } => {
                Err("Native sync reconfiguration state conflict.".to_owned())
            }
        }
    }

    /// Completes a `Transitioning` reconfigure into `Foreground` (when `Some`)
    /// or `Idle` (when `None`). If `close()` arrived concurrently, refuses the
    /// new driver and hands it back for immediate shutdown.
    pub(crate) fn finish_driver_reconfigure(
        &self,
        new_driver: Option<Arc<NativeSyncDriver>>,
    ) -> Result<(), (String, Option<Arc<NativeSyncDriver>>)> {
        let Ok(mut guard) = self.mode.lock() else {
            return Err(("Handle sync state lock poisoned.".to_owned(), new_driver));
        };
        let close_requested = match &*guard {
            HandleSyncMode::Transitioning { close_requested } => *close_requested,
            _ => {
                return Err((
                    "Native sync reconfiguration state conflict.".to_owned(),
                    new_driver,
                ));
            }
        };
        if close_requested {
            *guard = HandleSyncMode::Closing {
                pending_bg: None,
                orphan_driver: new_driver,
            };
            self.wake.notify_all();
            return Err((
                "Native engine handle closed during native sync reconfiguration.".to_owned(),
                None,
            ));
        }
        *guard = match new_driver {
            Some(driver) => HandleSyncMode::Foreground {
                driver,
                drain_run: None,
            },
            None => HandleSyncMode::Idle,
        };
        self.wake.notify_all();
        Ok(())
    }

    /// Restores `Transitioning` back to `Idle` (or `Closing` when a close
    /// arrived concurrently) if driver startup fails.
    pub(crate) fn abort_driver_reconfigure(&self) {
        if let Ok(mut guard) = self.mode.lock()
            && let HandleSyncMode::Transitioning { close_requested } = *guard
        {
            *guard = if close_requested {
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
            .mode
            .lock()
            .map_err(|_| "Handle sync state lock poisoned.".to_owned())?;
        match &*guard {
            HandleSyncMode::Idle => {
                let (run, cancel) = ActiveBgRun::new();
                *guard = HandleSyncMode::Background { run };
                Ok(BackgroundRunGuard {
                    state: Arc::clone(self),
                    cancel,
                })
            }
            HandleSyncMode::Foreground { .. } | HandleSyncMode::Transitioning { .. } => Err(
                "Cannot run cold_start background sync while foreground native sync driver is active on this handle; use mode=\"drain\" or a dedicated handle."
                    .to_owned(),
            ),
            HandleSyncMode::Background { .. } => {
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
            .mode
            .lock()
            .map_err(|_| "Handle sync state lock poisoned.".to_owned())?;
        match &mut *guard {
            HandleSyncMode::Idle => {
                let (run, cancel) = ActiveBgRun::new();
                *guard = HandleSyncMode::Background { run };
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
            | HandleSyncMode::Background { .. } => {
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
        if let Ok(mut guard) = self.mode.lock() {
            let slot = match &mut *guard {
                HandleSyncMode::Background { run }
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
        if let Ok(guard) = self.mode.lock() {
            match &*guard {
                HandleSyncMode::Background { run }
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
        if let Ok(guard) = self.mode.lock()
            && !cancel.load(Ordering::Acquire)
        {
            let _ = self.wake.wait_timeout(guard, timeout);
        }
    }

    fn finish_bg_run(&self) {
        if let Ok(mut guard) = self.mode.lock() {
            let next = match std::mem::replace(&mut *guard, HandleSyncMode::Idle) {
                HandleSyncMode::Background { run } => {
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
            *guard = next;
            self.wake.notify_all();
        }
    }

    /// Cancels and waits for any active background sync run to exit completely,
    /// shuts down any active foreground driver outside the lock, closes
    /// `events`, and transitions the handle permanently to `Closed`.
    pub(crate) fn close_and_wait(&self, events: &PushEventQueue) {
        let driver_to_shutdown = {
            let Ok(mut guard) = self.mode.lock() else {
                events.close();
                return;
            };
            while let HandleSyncMode::Transitioning {
                ref mut close_requested,
            } = *guard
            {
                *close_requested = true;
                if let Ok(g) = self.wake.wait(guard) {
                    guard = g;
                } else {
                    events.close();
                    return;
                }
            }
            let (driver, pending_bg) = match std::mem::replace(&mut *guard, HandleSyncMode::Closed)
            {
                HandleSyncMode::Foreground { driver, drain_run } => (Some(driver), drain_run),
                HandleSyncMode::Background { run } => (None, Some(run)),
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
            *guard = HandleSyncMode::Closing {
                pending_bg,
                orphan_driver: None,
            };
            self.wake.notify_all();
            while matches!(
                &*guard,
                HandleSyncMode::Closing {
                    pending_bg: Some(_),
                    ..
                }
            ) {
                match self.wake.wait(guard) {
                    Ok(g) => guard = g,
                    Err(poisoned) => guard = poisoned.into_inner(),
                }
            }
            *guard = HandleSyncMode::Closed;
            self.wake.notify_all();
            driver
        };

        if let Some(driver) = driver_to_shutdown {
            driver.shutdown();
        }
        events.close();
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
