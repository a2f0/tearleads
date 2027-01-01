//! Native `SQLite3MultipleCiphers` connection and [`tearleads_client::ports::StoragePort`]
//! adapter for non-`wasm32` Tearleads hosts (CLI, desktop, mobile).

#[cfg(not(target_arch = "wasm32"))]
mod error;
#[cfg(not(target_arch = "wasm32"))]
mod ffi;
#[cfg(not(target_arch = "wasm32"))]
mod guard;
#[cfg(not(target_arch = "wasm32"))]
mod json_exec;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod migration_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repair_hidden_folder_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repair_manifest_epoch_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_attribution_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_calendar_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_container_access_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_containers_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_create_adoption_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_device_chain_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_directory_key_epoch_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_discovery_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_display_identities_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_docs_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_enrollment_precommit_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_folders_left_out_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_manifest_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_org_identity_pins_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_org_read_model_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_org_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_peer_claim_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_principal_cache_clear_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_principal_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_provenance_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_quarantine_moves_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_restored_checkpoints_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_runtime_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_search_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_security_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_thumbnails_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_tombstone_holds_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_transparency_pins_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_typed_places_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_unchanged_writes_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_unused_files_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_verdicts_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod repo_waiting_moves_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod row_layout_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod schema_tests;
#[cfg(not(target_arch = "wasm32"))]
mod stmt_cache;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod stmt_cache_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod storage_full_tests;
#[cfg(not(target_arch = "wasm32"))]
mod storage_port;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod test_support;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod wasm_compat_tests;

#[cfg(not(target_arch = "wasm32"))]
pub use error::NativeSqliteError;
#[cfg(not(target_arch = "wasm32"))]
pub use guard::WriteGuard;
#[cfg(not(target_arch = "wasm32"))]
pub use json_exec::RowMode;

#[cfg(not(target_arch = "wasm32"))]
mod connection {
    use std::ffi::CString;
    use std::fmt;
    use std::ptr;
    use std::sync::OnceLock;

    use zeroize::Zeroizing;

    use crate::error::{NativeSqliteError, classify_sqlite_error, sqlite_code_name};
    use crate::guard::{GuardRegistration, WriteGuard, tearleads_sqlite_path_guard};
    use crate::stmt_cache::StatementCache;
    use crate::{RowMode, ffi};

    static INIT_RESULT: OnceLock<Result<(), i32>> = OnceLock::new();

    pub(crate) struct RawStmt(pub(crate) *mut ffi::sqlite3_stmt);

    impl Drop for RawStmt {
        #[allow(unsafe_code)]
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is an owned statement handle from `sqlite3_prepare_v3`.
                unsafe {
                    let _ = ffi::sqlite3_finalize(self.0);
                }
            }
        }
    }

    /// Owned native `SQLite3MultipleCiphers` connection.
    ///
    /// The connection is opened with `SQLITE_OPEN_NOMUTEX`, so SQLite does
    /// not serialize calls on it: it may move between threads, but only one
    /// thread may use it at a time. The type enforces that. It is `Send` and
    /// not `Sync`, and every method that reaches SQLite takes `&mut self`, so
    /// sharing it takes a lock such as `Mutex<NativeSqliteConnection>`.
    pub struct NativeSqliteConnection {
        db: *mut ffi::sqlite3,
        /// Prepared statements of `db`. `close_now` finalizes them before it
        /// closes `db`.
        pub(crate) stmt_cache: StatementCache,
        guard_registration: Option<GuardRegistration>,
    }

    // SAFETY: SQLite is compiled with `SQLITE_THREADSAFE=1`, so its global
    // state (allocator, page cache, VFS list) is guarded by its own mutexes
    // and a connection has no affinity to the thread that opened it. The
    // connection itself is opened with `SQLITE_OPEN_NOMUTEX` and so must be
    // used by one thread at a time: this type is not `Sync` (see the check
    // below), `raw_db` is crate-private, and every SQLite call on `db` or on
    // a statement of it is made from a `&mut self` method or from `Drop`.
    // The cached statement handles belong to `db`, are reachable only through
    // `&mut self`, and move between threads only together with it.
    #[allow(unsafe_code)]
    unsafe impl Send for NativeSqliteConnection {}

    /// Fails to compile if [`NativeSqliteConnection`] ever becomes `Sync`,
    /// which `SQLITE_OPEN_NOMUTEX` forbids: with both impls applicable the
    /// call below is ambiguous.
    trait NotSync<Marker> {
        fn check() {}
    }
    impl<T: ?Sized> NotSync<()> for T {}
    impl<T: ?Sized + Sync> NotSync<u8> for T {}
    const _: fn() = <NativeSqliteConnection as NotSync<_>>::check;

    impl fmt::Debug for NativeSqliteConnection {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.debug_struct("NativeSqliteConnection")
                .field("open", &(!self.db.is_null()))
                .field("guarded", &self.guard_registration.is_some())
                .field("cached_statements", &self.stmt_cache.len())
                .finish()
        }
    }

    impl Drop for NativeSqliteConnection {
        fn drop(&mut self) {
            self.close_now();
        }
    }

    fn ensure_initialized() -> Result<(), NativeSqliteError> {
        #[allow(unsafe_code)]
        let result = INIT_RESULT.get_or_init(|| {
            // SAFETY: `tearleads_sqlite_init` is guarded by `OnceLock` so it runs once.
            let rc = unsafe { ffi::tearleads_sqlite_init(tearleads_sqlite_path_guard) };
            if rc == ffi::SQLITE_OK {
                Ok(())
            } else {
                Err(rc)
            }
        });
        match result {
            Ok(()) => Ok(()),
            Err(code) => Err(NativeSqliteError::Sqlite {
                code: *code,
                sqlite_message: format!(
                    "{}: failed to initialize SQLite3MultipleCiphers",
                    sqlite_code_name(*code)
                ),
            }),
        }
    }

    fn encode_lower_hex(bytes: &[u8]) -> Zeroizing<String> {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = Zeroizing::new(String::with_capacity(bytes.len() * 2));
        for &byte in bytes {
            let hi = usize::from(byte >> 4);
            let lo = usize::from(byte & 0x0f);
            if let (Some(&h), Some(&l)) = (HEX.get(hi), HEX.get(lo)) {
                out.push(char::from(h));
                out.push(char::from(l));
            }
        }
        out
    }

    impl NativeSqliteConnection {
        /// Synchronously closes the underlying SQLite connection (while its
        /// write guard is still active) and releases its path registration.
        /// Calling more than once is a no-op.
        #[allow(unsafe_code)]
        pub fn close_now(&mut self) {
            // Finalize cached statements first: `sqlite3_close_v2` keeps a
            // connection with unfinalized statements open as a zombie, which
            // would keep the database file open past this call.
            self.stmt_cache.clear();
            if !self.db.is_null() {
                // SAFETY: `self.db` is an owned connection handle from `sqlite3_open_v2`.
                // Close while `guard_registration` is still active so any rollback or
                // journal deletion obeys the store write guard.
                unsafe {
                    let _ = ffi::sqlite3_close_v2(self.db);
                }
                self.db = ptr::null_mut();
            }
            self.guard_registration = None;
        }

        pub(crate) fn raw_db(&self) -> Result<*mut ffi::sqlite3, NativeSqliteError> {
            if self.db.is_null() {
                return Err(NativeSqliteError::InvalidInput(
                    "SQLite connection is closed.".to_owned(),
                ));
            }
            Ok(self.db)
        }

        /// Opens a fresh ephemeral in-memory database backed by native SQLite.
        ///
        /// Uses the Tearleads VFS so even if a statement later switches
        /// `PRAGMA temp_store=FILE`, temporary files on disk are still refused.
        ///
        /// # Errors
        /// Returns [`NativeSqliteError`] if SQLite fails to initialize or open `:memory:`.
        #[allow(unsafe_code)]
        pub fn open_memory() -> Result<Self, NativeSqliteError> {
            ensure_initialized()?;
            let mut db: *mut ffi::sqlite3 = ptr::null_mut();
            let filename = c":memory:";
            let flags = ffi::SQLITE_OPEN_READWRITE
                | ffi::SQLITE_OPEN_CREATE
                | ffi::SQLITE_OPEN_MEMORY
                | ffi::SQLITE_OPEN_NOMUTEX;
            // SAFETY: Clears thread-local open reason and retrieves static VFS name.
            let vfs_name = unsafe {
                ffi::tearleads_sqlite_clear_last_open_reason();
                ffi::tearleads_sqlite_cipher_vfs_name()
            };
            // SAFETY: `filename` and `vfs_name` are static NUL-terminated strings and `db` is an out-pointer.
            let rc =
                unsafe { ffi::sqlite3_open_v2(filename.as_ptr(), &raw mut db, flags, vfs_name) };
            let mut conn = Self {
                db,
                stmt_cache: StatementCache::new(),
                guard_registration: None,
            };
            if rc != ffi::SQLITE_OK {
                return Err(classify_sqlite_error(conn.db, rc));
            }
            conn.exec_simple("PRAGMA temp_store=MEMORY")?;
            Ok(conn)
        }

        /// Opens a persistent ChaCha20-encrypted database at `path` using the
        /// Tearleads POSIX VFS wrapper (`0600` file mode, symlink refusal,
        /// temporary-file refusal).
        ///
        /// # Errors
        /// Returns [`NativeSqliteError::NotADatabase`] for wrong key/corrupt file,
        /// [`NativeSqliteError::SymlinkRefused`] for symbolic links, or another
        /// [`NativeSqliteError`] on SQLite/input failure.
        pub fn open_persistent(path: &str, key: &[u8; 32]) -> Result<Self, NativeSqliteError> {
            Self::open_persistent_with_guard(path, key, None)
        }

        /// Opens a persistent ChaCha20-encrypted database at `path`, optionally
        /// enforcing `guard` inside the native VFS before every file lock,
        /// write, truncate, creation, and journal deletion (including during
        /// `Drop` rollback).
        ///
        /// # Errors
        /// Returns [`NativeSqliteError::NotADatabase`] for wrong key/corrupt file,
        /// [`NativeSqliteError::SymlinkRefused`] for symbolic links,
        /// [`NativeSqliteError::LockLost`] when `guard` rejects VFS I/O, or
        /// another [`NativeSqliteError`] on SQLite/input failure.
        #[allow(unsafe_code)]
        pub fn open_persistent_with_guard(
            path: &str,
            key: &[u8; 32],
            guard: Option<&WriteGuard>,
        ) -> Result<Self, NativeSqliteError> {
            ensure_initialized()?;
            if path.is_empty() {
                return Err(NativeSqliteError::InvalidInput(
                    "Database path must not be empty.".to_owned(),
                ));
            }
            let c_path = CString::new(path).map_err(|_| {
                NativeSqliteError::InvalidInput("Database path contains NUL byte.".to_owned())
            })?;
            let guard_registration = Some(GuardRegistration::register(path, guard)?);
            let mut db: *mut ffi::sqlite3 = ptr::null_mut();
            let flags =
                ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_CREATE | ffi::SQLITE_OPEN_NOMUTEX;

            // SAFETY: Clears thread-local open reason and retrieves static VFS name.
            let vfs_name = unsafe {
                ffi::tearleads_sqlite_clear_last_open_reason();
                ffi::tearleads_sqlite_cipher_vfs_name()
            };
            // SAFETY: `c_path` and `vfs_name` are NUL-terminated; `db` is an out-pointer.
            let rc = unsafe { ffi::sqlite3_open_v2(c_path.as_ptr(), &raw mut db, flags, vfs_name) };
            let mut conn = Self {
                db,
                stmt_cache: StatementCache::new(),
                guard_registration,
            };
            if rc != ffi::SQLITE_OK {
                return Err(classify_sqlite_error(conn.db, rc));
            }

            conn.exec_simple("PRAGMA cipher='chacha20'")?;
            // Pass the hex passphrase directly via `sqlite3_key_v2` so key bytes
            // never enter SQL text or SQLite's prepared statement cache.
            let hex_key = encode_lower_hex(key);
            let key_len = std::ffi::c_int::try_from(hex_key.len()).map_err(|_| {
                NativeSqliteError::InvalidInput("Encoded store key length overflow.".to_owned())
            })?;
            // SAFETY: `conn.db` is valid, `"main"` is NUL-terminated, and
            // `hex_key` points to `key_len` readable bytes.
            let key_rc = unsafe {
                ffi::sqlite3_key_v2(conn.db, c"main".as_ptr(), hex_key.as_ptr().cast(), key_len)
            };
            if key_rc != ffi::SQLITE_OK {
                return Err(classify_sqlite_error(conn.db, key_rc));
            }
            conn.exec_simple("PRAGMA temp_store=MEMORY")?;
            conn.exec_simple("PRAGMA journal_mode=DELETE")?;
            // First read verifies the key and file header immediately.
            conn.exec_simple("SELECT count(*) FROM sqlite_master")?;
            Ok(conn)
        }

        fn exec_simple(&mut self, sql: &str) -> Result<(), NativeSqliteError> {
            let _ = self.exec_json(sql, None, RowMode::Array)?;
            Ok(())
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub use connection::NativeSqliteConnection;
#[cfg(not(target_arch = "wasm32"))]
pub(crate) use connection::RawStmt;
