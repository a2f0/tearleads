//! Per-database write/lock guard registry invoked by the native C VFS before
//! file locks, writes, truncates, creations, and journal deletions.

use std::collections::BTreeMap;
use std::ffi::{CStr, c_char, c_int};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

/// Callback checked by the native VFS before locking, creating, writing,
/// truncating, or deleting a persistent database or its rollback journal.
///
/// Returning `Err(_)` aborts the VFS operation with `SQLITE_IOERR` /
/// `SQLITE_CANTOPEN` before any page reaches disk.
pub type WriteGuard = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;

struct GuardRegistry {
    next_token: u64,
    guards: BTreeMap<String, (u64, WriteGuard)>,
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
    pub(crate) fn register(path: &str, guard: &WriteGuard) -> Self {
        let canonical = canonicalize_db_path(path);
        let mut keys = vec![canonical.clone()];
        if canonical != path {
            keys.push(path.to_owned());
        }
        let token = if let Ok(mut reg) = registry().lock() {
            let token = reg.next_token;
            reg.next_token = reg.next_token.saturating_add(1);
            for key in &keys {
                reg.guards.insert(key.clone(), (token, Arc::clone(guard)));
            }
            token
        } else {
            0
        };
        Self { token, keys }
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

/// C VFS hook checking whether the active guard for `path` (or its parent DB
/// when `path` is `<db>-journal`) permits locking/writing.
#[allow(unsafe_code)]
pub(crate) extern "C" fn tearleads_sqlite_path_guard(path_ptr: *const c_char) -> c_int {
    if path_ptr.is_null() {
        return 0;
    }
    // SAFETY: The C VFS passes a valid NUL-terminated path string.
    let path_cstr = unsafe { CStr::from_ptr(path_ptr) };
    let Ok(path) = path_cstr.to_str() else {
        return 0;
    };
    let db_path = path.strip_suffix("-journal").unwrap_or(path);
    let guard = {
        let Ok(reg) = registry().lock() else {
            return 1;
        };
        reg.guards
            .get(db_path)
            .or_else(|| reg.guards.get(path))
            .map(|(_, guard)| Arc::clone(guard))
    };
    match guard {
        Some(check) => c_int::from(check().is_err()),
        None => 0,
    }
}
