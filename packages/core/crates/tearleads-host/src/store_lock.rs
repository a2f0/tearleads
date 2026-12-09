//! Cross-process exclusive store lock compatible with
//! `packages/cli/src/storage/storageLock.ts` (`{ "hostname", "pid", "token" }\n`
//! + `.takeover` marker + `mtime` heartbeat + `tearleads_sqlite::WriteGuard`).

use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_engine::sync::hex_lower;
use tearleads_sqlite::WriteGuard;

use crate::clock_rng::NativeRng;
use crate::error::HostError;

/// Default lock heartbeat renewal interval (`5s`, matching `storageLock.ts`).
pub const DEFAULT_LOCK_HEARTBEAT_MS: u64 = 5_000;
/// Default stale-lock timeout (`30s`, matching `storageLock.ts`).
pub const DEFAULT_LOCK_STALE_AFTER_MS: u64 = 30_000;
/// Default wait budget before failing with [`HostError::StoreBusy`] (`30s`).
pub const DEFAULT_LOCK_WAIT_MS: u64 = 30_000;

const POLL_INTERVAL: Duration = Duration::from_millis(50);
const TAKEOVER_ABANDONED_MS: u64 = 10_000;

const STATE_HELD: u8 = 0;
const STATE_LOST: u8 = 1;
const STATE_RELEASED: u8 = 2;

/// Tuning parameters for [`StoreLock::acquire`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreLockOptions {
    /// Maximum wait time when another process holds the lock.
    pub wait: Duration,
    /// Heartbeat age past which another holder's lock is considered stale.
    pub stale_after: Duration,
    /// Minimum interval between `mtime` heartbeat renewals inside `assert_held`.
    pub heartbeat: Duration,
    /// Optional explicit hostname override (defaults to local machine name).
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
    state: AtomicU8,
    last_renewed: Mutex<Instant>,
}

impl LockInner {
    fn still_ours(&self) -> bool {
        if self.state.load(Ordering::SeqCst) != STATE_HELD {
            return false;
        }
        match observe_lock(&self.lock_file) {
            Ok(Some(obs)) if obs.holder.as_ref().is_some_and(|h| h.token == self.token) => true,
            _ => {
                let _ = self.state.compare_exchange(
                    STATE_HELD,
                    STATE_LOST,
                    Ordering::SeqCst,
                    Ordering::SeqCst,
                );
                false
            }
        }
    }

    fn assert_held(&self) -> Result<(), String> {
        if !self.still_ours() {
            return Err(
                "lost exclusive store lock to another process; refusing to write".to_owned(),
            );
        }
        if let Ok(mut last) = self.last_renewed.lock()
            && last.elapsed() >= self.heartbeat
        {
            renew_mtime(&self.lock_file);
            *last = Instant::now();
        }
        Ok(())
    }

    fn release(&self) {
        if self.still_ours() {
            let _ = fs::remove_file(&self.lock_file);
        }
        self.state.store(STATE_RELEASED, Ordering::SeqCst);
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
            .field("state", &self.inner.state.load(Ordering::SeqCst))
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
    /// atomically via `${lock_file}.takeover` or waiting up to `options.wait`.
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

        Ok(Self {
            inner: Arc::new(LockInner {
                lock_file,
                token,
                heartbeat: options.heartbeat,
                state: AtomicU8::new(STATE_HELD),
                last_renewed: Mutex::new(Instant::now()),
            }),
        })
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

    /// Releases the lock file if this instance still owns it (safe to repeat).
    pub fn release(&self) {
        self.inner.release();
    }
}

fn reject_if_symlink(path: &Path) -> Result<(), HostError> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_symlink() => Err(HostError::InvalidInput(format!(
            "refusing symbolic link at lock path {}",
            path.display()
        ))),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(HostError::Io(err)),
    }
}

fn create_exclusive_private(path: &Path, bytes: &[u8]) -> Result<bool, HostError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    match opts.open(path) {
        Ok(mut file) => {
            file.write_all(bytes)?;
            file.sync_all()?;
            Ok(true)
        }
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(false),
        Err(err) => Err(HostError::Io(err)),
    }
}

fn observe_lock(path: &Path) -> Result<Option<ObservedLock>, HostError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(HostError::Io(err)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(HostError::InvalidInput(format!(
            "lock path {} is not a regular file",
            path.display()
        )));
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = match opts.open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(HostError::Io(err)),
    };
    let opened_meta = file.metadata()?;
    let modified = opened_meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
    let mut text = String::new();
    file.read_to_string(&mut text)?;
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
        let _ = fs::remove_file(lock_file);
        Ok(true)
    })();
    let _ = fs::remove_file(&marker);
    result
}

fn renew_mtime(lock_file: &Path) {
    let mut opts = OpenOptions::new();
    opts.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    if let Ok(file) = opts.open(lock_file) {
        let _ = file.set_modified(SystemTime::now());
    }
}

fn local_hostname() -> String {
    if let Ok(h) = std::env::var("HOSTNAME")
        && !h.trim().is_empty()
    {
        return h.trim().to_owned();
    }
    if let Ok(text) = fs::read_to_string("/etc/hostname")
        && !text.trim().is_empty()
    {
        return text.trim().to_owned();
    }
    "localhost".to_owned()
}

#[cfg(target_os = "linux")]
fn is_process_alive(pid: u32) -> bool {
    Path::new(&format!("/proc/{pid}")).exists()
}

#[cfg(all(unix, not(target_os = "linux")))]
fn is_process_alive(pid: u32) -> bool {
    // Only invoked when contending on an existing same-host lock file.
    match std::process::Command::new("/bin/kill")
        .args(["-0", &pid.to_string()])
        .output()
    {
        Ok(out) if out.status.success() => true,
        Ok(out) => String::from_utf8_lossy(&out.stderr)
            .to_ascii_lowercase()
            .contains("operation not permitted"),
        Err(_) => true,
    }
}

#[cfg(not(unix))]
fn is_process_alive(_pid: u32) -> bool {
    true
}
