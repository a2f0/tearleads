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

fn strip_windows_extended_prefix(path: &str) -> String {
    if let Some(rest) = path
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| path.strip_prefix("//?/UNC/"))
    {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = path
        .strip_prefix(r"\\?\")
        .or_else(|| path.strip_prefix("//?/"))
    {
        return rest.to_owned();
    }
    path.to_owned()
}

#[cfg(any(windows, test))]
fn normalize_windows_path(path: &str) -> String {
    let mut normalized = path.replace('/', r"\");
    // Drive letters are case-insensitive on Windows while `fs::canonicalize`
    // and SQLite `xFullPathname` may disagree on drive casing.
    let bytes = normalized.as_bytes();
    if let (Some(&drive), Some(&b':')) = (bytes.first(), bytes.get(1))
        && drive.is_ascii_alphabetic()
    {
        let lower_drive = char::from(drive.to_ascii_lowercase());
        normalized.replace_range(0..1, &lower_drive.to_string());
    }
    normalized
}

fn normalize_guard_key(path: &str) -> String {
    let stripped = strip_windows_extended_prefix(path);
    #[cfg(windows)]
    {
        normalize_windows_path(&stripped)
    }
    #[cfg(not(windows))]
    {
        stripped
    }
}

fn canonicalize_db_path(path: &str) -> String {
    let p = Path::new(path);
    if let (Some(parent), Some(file_name)) = (p.parent(), p.file_name())
        && !parent.as_os_str().is_empty()
        && let Ok(canon_parent) = fs::canonicalize(parent)
    {
        return normalize_guard_key(&canon_parent.join(file_name).to_string_lossy());
    }
    normalize_guard_key(path)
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
        let normalized_input = normalize_guard_key(path);
        let mut keys = vec![canonical];
        if !keys.contains(&normalized_input) {
            keys.push(normalized_input);
        }
        if !keys.iter().any(|existing| existing == path) {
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
    let normalized_db_path = normalize_guard_key(db_path);
    let normalized_path = normalize_guard_key(path);
    let entry = {
        let Ok(reg) = registry().lock() else {
            return 1;
        };
        reg.guards
            .get(&normalized_db_path)
            .or_else(|| reg.guards.get(db_path))
            .or_else(|| reg.guards.get(&normalized_path))
            .or_else(|| reg.guards.get(path))
            .map(|(_, entry)| entry.clone())
    };
    match entry {
        Some(GuardEntry::Guarded(check)) => c_int::from(check().is_err()),
        Some(GuardEntry::Unguarded) => 0,
        None => 1,
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::CString;

    use super::*;

    #[test]
    fn strip_windows_extended_prefix_handles_drive_and_unc_paths() {
        assert_eq!(
            strip_windows_extended_prefix(r"\\?\C:\Users\app\store.sqlite3"),
            r"C:\Users\app\store.sqlite3"
        );
        assert_eq!(
            strip_windows_extended_prefix("//?/C:/Users/app/store.sqlite3"),
            "C:/Users/app/store.sqlite3"
        );
        assert_eq!(
            strip_windows_extended_prefix(r"\\?\UNC\server\share\store.sqlite3"),
            r"\\server\share\store.sqlite3"
        );
        assert_eq!(
            strip_windows_extended_prefix("/tmp/tearleads/store.sqlite3"),
            "/tmp/tearleads/store.sqlite3"
        );
        assert_eq!(
            normalize_windows_path("C:/Users/app/store.sqlite3"),
            r"c:\Users\app\store.sqlite3"
        );
    }

    #[test]
    fn path_guard_matches_extended_prefix_and_journal_variants() {
        let registered = r"\\?\C:\Users\tearleads\test-guard-prefix.sqlite3";
        let _guard = GuardRegistration::register(registered, None)
            .expect("registering synthetic Windows extended path should succeed");

        let plain = CString::new(r"C:\Users\tearleads\test-guard-prefix.sqlite3")
            .expect("plain path is valid CString");
        let journal = CString::new(r"C:\Users\tearleads\test-guard-prefix.sqlite3-journal")
            .expect("journal path is valid CString");
        let extended_journal =
            CString::new(r"\\?\C:\Users\tearleads\test-guard-prefix.sqlite3-journal")
                .expect("extended journal path is valid CString");
        let unregistered = CString::new(r"C:\Users\tearleads\other-db.sqlite3")
            .expect("other path is valid CString");

        assert_eq!(tearleads_sqlite_path_guard(plain.as_ptr()), 0);
        assert_eq!(tearleads_sqlite_path_guard(journal.as_ptr()), 0);
        assert_eq!(tearleads_sqlite_path_guard(extended_journal.as_ptr()), 0);
        assert_eq!(tearleads_sqlite_path_guard(unregistered.as_ptr()), 1);
    }
}
