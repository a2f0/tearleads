//! Cross-process exclusive store lock compatible with
//! `packages/cli/src/storage/storageLock.ts` (`{ "hostname", "pid", "token" }\n`,
//! `.takeover` marker, OS hostname + safe POSIX `kill(pid, 0)` liveness via
//! `rustix`, explicit [`LockLifecycle`] state machine driving the background
//! heartbeat thread + `assert_held` `mtime` renewal, and `WriteGuard`).

use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_engine::sync::hex_lower;
use tearleads_sqlite::WriteGuard;

use crate::clock_rng::NativeRng;
use crate::error::HostError;
pub(crate) use crate::store_lock_sys::local_hostname;
use crate::store_lock_sys::{
    create_exclusive_private, is_process_alive, read_regular_file_with_mtime, reject_if_symlink,
    renew_mtime,
};

/// Default lock heartbeat renewal interval (`5s`, matching `storageLock.ts`).
pub const DEFAULT_LOCK_HEARTBEAT_MS: u64 = 5_000;
/// Default stale-lock timeout (`30s`, matching `storageLock.ts`).
pub const DEFAULT_LOCK_STALE_AFTER_MS: u64 = 30_000;
/// Default wait budget before failing with [`HostError::StoreBusy`] (`30s`).
pub const DEFAULT_LOCK_WAIT_MS: u64 = 30_000;

const POLL_INTERVAL: Duration = Duration::from_millis(50);
const TAKEOVER_ABANDONED_MS: u64 = 10_000;

/// Closed lifecycle state machine for an acquired [`StoreLock`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockLifecycle {
    /// Lock is actively owned by this holder; background heartbeat is running.
    Held,
    /// Lock was taken over or removed externally; all writes must fail closed.
    Lost,
    /// Lock was explicitly released by this holder.
    Released,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LockEvent {
    LostToPeer,
    Release,
}

/// Pure transition function for [`LockLifecycle`].
const fn transition_lock_lifecycle(state: LockLifecycle, event: LockEvent) -> LockLifecycle {
    match (state, event) {
        (LockLifecycle::Held | LockLifecycle::Lost, LockEvent::LostToPeer) => LockLifecycle::Lost,
        (LockLifecycle::Held | LockLifecycle::Lost, LockEvent::Release)
        | (LockLifecycle::Released, LockEvent::LostToPeer | LockEvent::Release) => {
            LockLifecycle::Released
        }
    }
}

/// Tuning parameters for [`StoreLock::acquire`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreLockOptions {
    /// Maximum wait time when another process holds the lock.
    pub wait: Duration,
    /// Heartbeat age past which another holder's lock is considered stale.
    pub stale_after: Duration,
    /// Interval between background and inline `mtime` heartbeat renewals.
    pub heartbeat: Duration,
    /// Optional explicit hostname override (defaults to OS `uname` nodename).
    pub hostname: Option<String>,
}

impl Default for StoreLockOptions {
    fn default() -> Self {
        Self {
            wait: Duration::from_millis(DEFAULT_LOCK_WAIT_MS),
            stale_after: Duration::from_millis(DEFAULT_LOCK_STALE_AFTER_MS),
            heartbeat: Duration::from_millis(DEFAULT_LOCK_HEARTBEAT_MS),
            hostname: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LockHolder {
    hostname: String,
    pid: u32,
    token: String,
}

struct ObservedLock {
    holder: Option<LockHolder>,
    modified: SystemTime,
    text: String,
}

struct LockInner {
    lock_file: PathBuf,
    token: String,
    heartbeat: Duration,
    lifecycle: Mutex<LockLifecycle>,
    lifecycle_changed: Condvar,
    last_renewed: Mutex<Instant>,
    heartbeat_thread: Mutex<Option<JoinHandle<()>>>,
}

impl LockInner {
    fn current_lifecycle(&self) -> LockLifecycle {
        self.lifecycle.lock().map_or(LockLifecycle::Lost, |g| *g)
    }

    fn apply_event(&self, event: LockEvent) -> LockLifecycle {
        let Ok(mut state) = self.lifecycle.lock() else {
            return LockLifecycle::Lost;
        };
        let next = transition_lock_lifecycle(*state, event);
        if next != *state {
            *state = next;
            self.lifecycle_changed.notify_all();
        }
        next
    }

    fn still_ours(&self) -> bool {
        if self.current_lifecycle() != LockLifecycle::Held {
            return false;
        }
        match observe_lock(&self.lock_file) {
            Ok(Some(obs)) if obs.holder.as_ref().is_some_and(|h| h.token == self.token) => true,
            _ => {
                let _ = self.apply_event(LockEvent::LostToPeer);
                false
            }
        }
    }

    fn join_heartbeat(&self) {
        if let Ok(mut slot) = self.heartbeat_thread.lock()
            && let Some(handle) = slot.take()
            && handle.thread().id() != thread::current().id()
        {
            let _ = handle.join();
        }
    }

    fn renew_if_due(&self) {
        if let Ok(mut last) = self.last_renewed.lock()
            && last.elapsed() >= self.heartbeat
        {
            renew_mtime(&self.lock_file);
            *last = Instant::now();
        }
    }

    fn assert_held(&self) -> Result<(), String> {
        if !self.still_ours() {
            return Err(
                "lost exclusive store lock to another process; refusing to write".to_owned(),
            );
        }
        self.renew_if_due();
        Ok(())
    }

    fn release(&self) {
        let should_unlink = self.still_ours();
        let _ = self.apply_event(LockEvent::Release);
        self.join_heartbeat();
        if should_unlink {
            let _ = fs::remove_file(&self.lock_file);
        }
    }
}

/// Exclusive per-store file lock shared with `tearleads-sqlite` [`WriteGuard`]
/// and [`crate::disk_blobs::DiskBlobStore`].
pub struct StoreLock {
    inner: Arc<LockInner>,
}

impl fmt::Debug for StoreLock {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoreLock")
            .field("lock_file", &self.inner.lock_file)
            .field("lifecycle", &self.inner.current_lifecycle())
            .finish_non_exhaustive()
    }
}

impl Drop for StoreLock {
    fn drop(&mut self) {
        self.inner.release();
    }
}

impl StoreLock {
    /// Acquires the exclusive lock at `lock_file`, taking over stale locks
    /// atomically via `${lock_file}.takeover` or waiting up to `options.wait`,
    /// and starts a background heartbeat thread renewing `mtime` every
    /// `options.heartbeat` so idle holders stay live past `stale_after`.
    ///
    /// # Errors
    /// Returns [`HostError::StoreBusy`] on contention timeout,
    /// [`HostError::InvalidInput`] if `lock_file` is a symlink, or
    /// [`HostError::Io`] on filesystem failure.
    pub fn acquire(lock_file: PathBuf, options: &StoreLockOptions) -> Result<Self, HostError> {
        reject_if_symlink(&lock_file)?;
        let host = options.hostname.clone().unwrap_or_else(local_hostname);
        let mut rng = NativeRng;
        let mut token_bytes = [0_u8; 16];
        rng.fill_bytes(&mut token_bytes)?;
        let token = hex_lower(&token_bytes);
        let payload = format!(
            "{}\n",
            json!({
                "hostname": host,
                "pid": std::process::id(),
                "token": token,
            })
        );

        let deadline = Instant::now() + options.wait;
        loop {
            if create_exclusive_private(&lock_file, payload.as_bytes())? {
                break;
            }
            let observed = observe_lock(&lock_file)?;
            if let Some(ref obs) = observed
                && is_stale(obs, &host, options.stale_after)
                && take_over_stale(
                    &lock_file,
                    obs,
                    &host,
                    options.stale_after,
                    payload.as_bytes(),
                )?
            {
                continue;
            }
            if Instant::now() >= deadline {
                let who = observed
                    .and_then(|o| o.holder)
                    .map_or_else(String::new, |h| {
                        format!(" (process {} on {})", h.pid, h.hostname)
                    });
                return Err(HostError::StoreBusy(format!(
                    "another tearleads process{who} holds {}",
                    lock_file.display()
                )));
            }
            thread::sleep(POLL_INTERVAL);
        }

        let inner = Arc::new(LockInner {
            lock_file,
            token,
            heartbeat: options.heartbeat,
            lifecycle: Mutex::new(LockLifecycle::Held),
            lifecycle_changed: Condvar::new(),
            last_renewed: Mutex::new(Instant::now()),
            heartbeat_thread: Mutex::new(None),
        });
        spawn_heartbeat_thread(&inner);
        Ok(Self { inner })
    }

    /// Current closed [`LockLifecycle`] state.
    #[must_use]
    pub fn lifecycle(&self) -> LockLifecycle {
        self.inner.current_lifecycle()
    }

    /// Re-verifies this process still owns the lock file and renews its
    /// heartbeat `mtime` when due.
    ///
    /// # Errors
    /// Returns an error description if another process took over or deleted the lock.
    pub fn assert_held(&self) -> Result<(), String> {
        self.inner.assert_held()
    }

    /// Creates a [`WriteGuard`] callback for `tearleads-sqlite` and [`crate::disk_blobs::DiskBlobStore`].
    #[must_use]
    pub fn write_guard(&self) -> WriteGuard {
        let inner = Arc::clone(&self.inner);
        Arc::new(move || inner.assert_held())
    }

    /// Stops the background heartbeat thread and releases the lock file if this
    /// instance still owns it (safe to repeat).
    pub fn release(&self) {
        self.inner.release();
    }
}

fn spawn_heartbeat_thread(inner: &Arc<LockInner>) {
    let weak: Weak<LockInner> = Arc::downgrade(inner);
    let interval = inner.heartbeat.max(Duration::from_millis(1));
    if let Ok(handle) = thread::Builder::new()
        .name("tearleads-store-lock-hb".to_owned())
        .spawn(move || {
            loop {
                let Some(strong) = weak.upgrade() else {
                    break;
                };
                let Ok(guard) = strong.lifecycle.lock() else {
                    break;
                };
                if *guard != LockLifecycle::Held {
                    break;
                }
                let Ok((after, _)) = strong.lifecycle_changed.wait_timeout(guard, interval) else {
                    break;
                };
                if *after != LockLifecycle::Held {
                    break;
                }
                drop(after);
                if !strong.still_ours() {
                    break;
                }
                renew_mtime(&strong.lock_file);
                if let Ok(mut last) = strong.last_renewed.lock() {
                    *last = Instant::now();
                }
            }
        })
        && let Ok(mut slot) = inner.heartbeat_thread.lock()
    {
        *slot = Some(handle);
    }
}

fn observe_lock(path: &Path) -> Result<Option<ObservedLock>, HostError> {
    let Some((text, modified)) = read_regular_file_with_mtime(path)? else {
        return Ok(None);
    };
    Ok(Some(ObservedLock {
        holder: parse_holder(&text),
        modified,
        text,
    }))
}

fn parse_holder(text: &str) -> Option<LockHolder> {
    let val: Value = serde_json::from_str(text).ok()?;
    let hostname = val.get("hostname")?.as_str()?.to_owned();
    let pid_u64 = val.get("pid")?.as_u64()?;
    let pid = u32::try_from(pid_u64).ok().filter(|&p| p > 0)?;
    let token = val.get("token")?.as_str()?.to_owned();
    Some(LockHolder {
        hostname,
        pid,
        token,
    })
}

fn is_stale(obs: &ObservedLock, local_host: &str, stale_after: Duration) -> bool {
    let age = SystemTime::now()
        .duration_since(obs.modified)
        .unwrap_or_default();
    if age > stale_after {
        return true;
    }
    if let Some(ref holder) = obs.holder
        && holder.hostname == local_host
        && !is_process_alive(holder.pid)
    {
        return true;
    }
    false
}

fn take_over_stale(
    lock_file: &Path,
    seen: &ObservedLock,
    local_host: &str,
    stale_after: Duration,
    marker_payload: &[u8],
) -> Result<bool, HostError> {
    let marker = PathBuf::from(format!("{}.takeover", lock_file.display()));
    reject_if_symlink(&marker)?;
    if !create_exclusive_private(&marker, marker_payload)? {
        if let Ok(Some(abandoned)) = observe_lock(&marker) {
            let age = SystemTime::now()
                .duration_since(abandoned.modified)
                .unwrap_or_default();
            if age > Duration::from_millis(TAKEOVER_ABANDONED_MS)
                && observe_lock(&marker)?.is_some_and(|again| again.text == abandoned.text)
            {
                let _ = fs::remove_file(&marker);
            }
        }
        return Ok(false);
    }
    let result = (|| -> Result<bool, HostError> {
        let Some(current) = observe_lock(lock_file)? else {
            return Ok(false);
        };
        if current.text != seen.text || !is_stale(&current, local_host, stale_after) {
            return Ok(false);
        }
        // Matches `storageLock.ts`: even if a suspended holder resumed just before
        // unlink, it checks `still_ours()` before every SQLite/blob write and stops.
        let _ = fs::remove_file(lock_file);
        Ok(true)
    })();
    let _ = fs::remove_file(&marker);
    result
}
