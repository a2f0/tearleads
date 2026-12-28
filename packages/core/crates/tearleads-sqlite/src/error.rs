//! Error classification and SQLite diagnostic extraction for `tearleads-sqlite`.

use std::ffi::{CStr, c_int};

use tearleads_client::ports::PortError;
use thiserror::Error;

use crate::ffi;

/// Errors returned by [`crate::NativeSqliteConnection`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum NativeSqliteError {
    /// File is damaged or encrypted with a different key (`SQLITE_NOTADB`).
    #[error("{sqlite_message}")]
    NotADatabase {
        /// Underlying SQLite error text.
        sqlite_message: String,
    },
    /// Target path or rollback journal is a symbolic link (`ELOOP`).
    #[error("symbolic link refused at database path: {sqlite_message}")]
    SymlinkRefused {
        /// Underlying SQLite error text.
        sqlite_message: String,
    },
    /// SQLite attempted to create an unencrypted temporary file on disk.
    #[error("SQLite asked to open a temporary file, outside a store.")]
    TempFileRefused {
        /// Underlying SQLite error text.
        sqlite_message: String,
    },
    /// The caller's store write guard rejected a VFS lock, write, truncate,
    /// create, or delete operation.
    #[error("Store write guard refused SQLite I/O: {sqlite_message}")]
    LockLost {
        /// Underlying SQLite error text (e.g. `SQLITE_IOERR`).
        sqlite_message: String,
    },
    /// SQLite lock/busy error (`SQLITE_BUSY` / `SQLITE_LOCKED`).
    #[error("{sqlite_message}")]
    Busy {
        /// SQLite result code.
        code: i32,
        /// Underlying SQLite error text.
        sqlite_message: String,
    },
    /// Database or disk is full (`SQLITE_FULL`).
    #[error("{sqlite_message}")]
    StorageFull {
        /// SQLite result code.
        code: i32,
        /// Underlying SQLite error text.
        sqlite_message: String,
    },
    /// Invalid caller input (embedded NUL byte, bad key length, unsupported bind).
    #[error("{0}")]
    InvalidInput(String),
    /// Any other SQLite failure.
    #[error("{sqlite_message}")]
    Sqlite {
        /// SQLite result code.
        code: i32,
        /// Underlying SQLite error text.
        sqlite_message: String,
    },
}

impl NativeSqliteError {
    /// Returns the machine-readable error kind for FFI responses.
    #[must_use]
    pub const fn kind(&self) -> &'static str {
        match self {
            Self::NotADatabase { .. } => "notadb",
            Self::SymlinkRefused { .. } => "eloop",
            Self::TempFileRefused { .. } => "temp_file",
            Self::LockLost { .. } => "lock_lost",
            Self::Busy { .. } => "busy",
            Self::StorageFull { .. } => "storage_full",
            Self::InvalidInput(_) => "invalid",
            Self::Sqlite { .. } => "sqlite",
        }
    }

    /// Returns the underlying SQLite error message, if one was produced.
    #[must_use]
    pub fn sqlite_message(&self) -> Option<&str> {
        match self {
            Self::NotADatabase { sqlite_message }
            | Self::SymlinkRefused { sqlite_message }
            | Self::TempFileRefused { sqlite_message }
            | Self::LockLost { sqlite_message }
            | Self::Busy { sqlite_message, .. }
            | Self::StorageFull { sqlite_message, .. }
            | Self::Sqlite { sqlite_message, .. } => Some(sqlite_message.as_str()),
            Self::InvalidInput(_) => None,
        }
    }
}

impl From<NativeSqliteError> for PortError {
    fn from(err: NativeSqliteError) -> Self {
        match err {
            NativeSqliteError::Busy { sqlite_message, .. } => Self::Busy(sqlite_message),
            NativeSqliteError::StorageFull { sqlite_message, .. } => {
                Self::StorageFull(sqlite_message)
            }
            NativeSqliteError::InvalidInput(msg) => Self::InvalidInput(msg),
            other => Self::Io(other.to_string()),
        }
    }
}

pub(crate) fn sqlite_code_name(code: c_int) -> &'static str {
    match code & 0xff {
        ffi::SQLITE_BUSY => "SQLITE_BUSY",
        ffi::SQLITE_LOCKED => "SQLITE_LOCKED",
        ffi::SQLITE_IOERR => "SQLITE_IOERR",
        ffi::SQLITE_CORRUPT => "SQLITE_CORRUPT",
        ffi::SQLITE_FULL => "SQLITE_FULL",
        ffi::SQLITE_CANTOPEN => "SQLITE_CANTOPEN",
        ffi::SQLITE_CONSTRAINT => "SQLITE_CONSTRAINT",
        ffi::SQLITE_MISMATCH => "SQLITE_MISMATCH",
        ffi::SQLITE_MISUSE => "SQLITE_MISUSE",
        ffi::SQLITE_NOTADB => "SQLITE_NOTADB",
        _ => "SQLITE_ERROR",
    }
}

#[allow(unsafe_code)]
fn read_sqlite_message(db: *mut ffi::sqlite3, code: c_int) -> String {
    let detail = if db.is_null() {
        // SAFETY: `sqlite3_errstr` returns a static NUL-terminated ASCII string.
        let ptr = unsafe { ffi::sqlite3_errstr(code) };
        if ptr.is_null() {
            String::new()
        } else {
            // SAFETY: `ptr` is non-null and NUL-terminated.
            unsafe { CStr::from_ptr(ptr) }
                .to_string_lossy()
                .into_owned()
        }
    } else {
        // SAFETY: `db` is a valid SQLite handle; `sqlite3_errmsg` returns a
        // NUL-terminated UTF-8 string valid until the next API call on `db`.
        let ptr = unsafe { ffi::sqlite3_errmsg(db) };
        if ptr.is_null() {
            String::new()
        } else {
            // SAFETY: `ptr` is non-null and NUL-terminated.
            unsafe { CStr::from_ptr(ptr) }
                .to_string_lossy()
                .into_owned()
        }
    };
    let prefix = sqlite_code_name(code);
    if detail.is_empty() {
        prefix.to_owned()
    } else {
        format!("{prefix}: {detail}")
    }
}

#[allow(unsafe_code)]
pub(crate) fn classify_sqlite_error(db: *mut ffi::sqlite3, code: c_int) -> NativeSqliteError {
    // SAFETY: Reads and clears our thread-local open reason flag.
    let open_reason = unsafe { ffi::tearleads_sqlite_take_last_open_reason() };
    let sqlite_message = read_sqlite_message(db, code);
    match open_reason {
        ffi::TEARLEADS_OPEN_REASON_TEMP_FILE => {
            NativeSqliteError::TempFileRefused { sqlite_message }
        }
        ffi::TEARLEADS_OPEN_REASON_SYMLINK_ELOOP => {
            NativeSqliteError::SymlinkRefused { sqlite_message }
        }
        ffi::TEARLEADS_OPEN_REASON_LOCK_LOST => NativeSqliteError::LockLost { sqlite_message },
        _ => match code & 0xff {
            ffi::SQLITE_NOTADB => NativeSqliteError::NotADatabase { sqlite_message },
            ffi::SQLITE_BUSY | ffi::SQLITE_LOCKED => NativeSqliteError::Busy {
                code,
                sqlite_message,
            },
            ffi::SQLITE_FULL => NativeSqliteError::StorageFull {
                code,
                sqlite_message,
            },
            _ => NativeSqliteError::Sqlite {
                code,
                sqlite_message,
            },
        },
    }
}
