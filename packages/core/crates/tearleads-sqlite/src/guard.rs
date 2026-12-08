//! Per-database write/lock guard registry invoked by the native C VFS before
//! file locks, writes, truncates, creations, and journal deletions.

use std::collections::BTreeMap;
use std::ffi::{CStr, c_char, c_int};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use crate::error::NativeSqliteError;

/// Callback checked by the native VFS before locking, creating, writing,
/// truncating, or deleting a persistent database or its rollback journal.
///
/// Returning `Err(_)` aborts the VFS operation with `SQLITE_IOERR` /
/// `SQLITE_CANTOPEN` before any page reaches disk.
pub type WriteGuard = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;

#[derive(Clone)]
enum GuardEntry {
    Unguarded,
    Guarded(WriteGuard),
}

struct GuardRegistry {
    next_token: u64,
    guards: BTreeMap<String, (u64, GuardEntry)>,
}

impl GuardRegistry {
    const fn new() -> Self {
        Self {
            next_token: 1,
            guards: BTreeMap::new(),
        }
    }
}

static REGISTRY: OnceLock<Mutex<GuardRegistry>> = OnceLock::new();

fn registry() -> &'static Mutex<GuardRegistry> {
    REGISTRY.get_or_init(|| Mutex::new(GuardRegistry::new()))
}

fn canonicalize_db_path(path: &str) -> String {
    let p = Path::new(path);
    if let (Some(parent), Some(file_name)) = (p.parent(), p.file_name())
        && !parent.as_os_str().is_empty()
        && let Ok(canon_parent) = fs::canonicalize(parent)
    {
        return canon_parent.join(file_name).to_string_lossy().into_owned();
    }
    path.to_owned()
}

pub(crate) struct GuardRegistration {
    token: u64,
    keys: Vec<String>,
}

impl GuardRegistration {
    pub(crate) fn register(
        path: &str,
        guard: Option<&WriteGuard>,
    ) -> Result<Self, NativeSqliteError> {
        let canonical = canonicalize_db_path(path);
        let mut keys = vec![canonical.clone()];
        if canonical != path {
            keys.push(path.to_owned());
        }
        let entry = match guard {
            Some(cb) => GuardEntry::Guarded(Arc::clone(cb)),
            None => GuardEntry::Unguarded,
        };
        let mut reg = registry().lock().map_err(|_| {
            NativeSqliteError::InvalidInput("SQLite write-guard registry lock poisoned.".to_owned())
        })?;
        if keys.iter().any(|key| reg.guards.contains_key(key)) {
            return Err(NativeSqliteError::InvalidInput(format!(
                "{path} is already open in this process."
            )));
        }
        let token = reg.next_token;
        reg.next_token = reg.next_token.saturating_add(1);
        for key in &keys {
            reg.guards.insert(key.clone(), (token, entry.clone()));
        }
        drop(reg);
        Ok(Self { token, keys })
    }
}

impl Drop for GuardRegistration {
    fn drop(&mut self) {
        if let Ok(mut reg) = registry().lock() {
            for key in &self.keys {
                if reg
                    .guards
                    .get(key)
                    .is_some_and(|(registered_token, _)| *registered_token == self.token)
                {
                    reg.guards.remove(key);
                }
            }
        }
    }
}

/// C VFS hook checking whether the active registration for `path` (or its
/// parent DB when `path` is `<db>-journal`) permits locking/writing.
///
/// Fails closed (returns non-zero) for any unrecognized or invalid path so
/// canonicalization drift or an unexpected journal suffix can never bypass a
/// registered store lock check.
#[allow(unsafe_code)]
pub(crate) extern "C" fn tearleads_sqlite_path_guard(path_ptr: *const c_char) -> c_int {
    if path_ptr.is_null() {
        return 1;
    }
    // SAFETY: The C VFS passes a valid NUL-terminated path string.
    let path_cstr = unsafe { CStr::from_ptr(path_ptr) };
    let Ok(path) = path_cstr.to_str() else {
        return 1;
    };
    let db_path = path.strip_suffix("-journal").unwrap_or(path);
    let entry = {
        let Ok(reg) = registry().lock() else {
            return 1;
        };
        reg.guards
            .get(db_path)
            .or_else(|| reg.guards.get(path))
            .map(|(_, entry)| entry.clone())
    };
    match entry {
        Some(GuardEntry::Guarded(check)) => c_int::from(check().is_err()),
        Some(GuardEntry::Unguarded) => 0,
        None => 1,
    }
}
