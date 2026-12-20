//! Per-account local encrypted storage bundle composing [`StoreLock`],
//! `NativeSqliteConnection` (`ChaCha20` + `WriteGuard`),
//! `ensure_full_database_schema`, and `EncryptedBlobStore` (persistent on-disk
//! or ephemeral in-memory).

use std::fmt;
use std::path::Path;

use tearleads_client::ports::RngPort;
use tearleads_client::schema::{ensure_full_database_schema, run_local_repairs};
use tearleads_engine::blobs::{
    BlobByteSource, BlobError, BlobStorePort, EncryptedBlobKey, EncryptedBlobStore,
    MemoryBlobStore, PureRustBulkCrypto,
};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::clock_rng::NativeRng;
use crate::disk_blobs::{EncryptedDiskBlobStore, open_encrypted_disk_blob_store};
use crate::disk_paths::{StoreLocation, ensure_store_directories, store_location};
use crate::error::HostError;
use crate::identity_index::{StorageKeyPurpose, derive_storage_key};
use crate::store_lock::{StoreLock, StoreLockOptions};
use crate::targets::TargetName;

/// Encrypted blob store backend owned by [`NativeAccountStore`].
#[derive(Debug)]
pub enum AccountBlobStore {
    /// Persistent on-disk HMAC-named AES-256-GCM encrypted blob store.
    Disk(EncryptedDiskBlobStore),
    /// Ephemeral in-memory AES-256-GCM encrypted blob store.
    Memory(EncryptedBlobStore<MemoryBlobStore, PureRustBulkCrypto, NativeRng>),
}

impl BlobStorePort for AccountBlobStore {
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        match self {
            Self::Disk(store) => store.read_blob(storage_key),
            Self::Memory(store) => store.read_blob(storage_key),
        }
    }

    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        match self {
            Self::Disk(store) => store.write_blob(storage_key, bytes),
            Self::Memory(store) => store.write_blob(storage_key, bytes),
        }
    }

    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
        match self {
            Self::Disk(store) => store.delete_blob(storage_key),
            Self::Memory(store) => store.delete_blob(storage_key),
        }
    }

    fn open_byte_source(
        &mut self,
        storage_key: &str,
    ) -> Result<Option<Box<dyn BlobByteSource>>, BlobError> {
        match self {
            Self::Disk(store) => store.open_byte_source(storage_key),
            Self::Memory(store) => store.open_byte_source(storage_key),
        }
    }

    fn write_byte_source(
        &mut self,
        storage_key: &str,
        source: &dyn BlobByteSource,
    ) -> Result<(), BlobError> {
        match self {
            Self::Disk(store) => store.write_byte_source(storage_key, source),
            Self::Memory(store) => store.write_byte_source(storage_key, source),
        }
    }
}

/// Closed lifecycle mode for [`NativeAccountStore`] (`Persistent`, `Ephemeral`,
/// or `Closed`), preventing impossible states such as `location: Some` after close.
#[derive(Debug)]
enum AccountStoreMode {
    Persistent {
        lock: StoreLock,
        location: StoreLocation,
    },
    Ephemeral,
    Closed,
}

/// Complete native encrypted SQLite + encrypted blob store for one Tearleads account.
///
/// For persistent stores, holds the exclusive [`StoreLock`] from before opening
/// SQLite/blobs until after SQLite closes on [`Self::close_now`] or `Drop`.
pub struct NativeAccountStore {
    db: NativeSqliteConnection,
    blobs: AccountBlobStore,
    mode: AccountStoreMode,
    target: TargetName,
    signing_fingerprint: String,
}

impl fmt::Debug for NativeAccountStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let state_tag = match &self.mode {
            AccountStoreMode::Persistent { .. } => "Persistent",
            AccountStoreMode::Ephemeral => "Ephemeral",
            AccountStoreMode::Closed => "Closed",
        };
        f.debug_struct("NativeAccountStore")
            .field("target", &self.target)
            .field("signing_fingerprint", &self.signing_fingerprint)
            .field("state", &state_tag)
            .field("db", &self.db)
            .field("blobs", &self.blobs)
            .finish_non_exhaustive()
    }
}

impl Drop for NativeAccountStore {
    fn drop(&mut self) {
        self.close_now();
    }
}

impl NativeAccountStore {
    /// Opens (or initializes) a persistent lock-guarded `ChaCha20`-encrypted
    /// SQLite store and HMAC-named AES-256-GCM disk blob store under `data_dir`
    /// using default [`StoreLockOptions`].
    ///
    /// # Errors
    /// Returns [`HostError`] on invalid fingerprint, lock contention
    /// (`StoreBusy`), symlink refusal, key mismatch (`NotADatabase`), schema
    /// migration error, or I/O failure.
    pub fn open_persistent(
        data_dir: &Path,
        target: TargetName,
        signing_fingerprint: &str,
        signing_private_key: &[u8],
        now_ms: i64,
    ) -> Result<Self, HostError> {
        Self::open_persistent_with_lock_options(
            data_dir,
            target,
            signing_fingerprint,
            signing_private_key,
            now_ms,
            &StoreLockOptions::default(),
        )
    }

    /// Opens (or initializes) a persistent lock-guarded store with explicit
    /// [`StoreLockOptions`] (for configuring wait/stale timeouts).
    ///
    /// # Errors
    /// Returns [`HostError`] on invalid fingerprint, lock contention, symlink
    /// refusal, key mismatch, schema error, or I/O failure.
    pub fn open_persistent_with_lock_options(
        data_dir: &Path,
        target: TargetName,
        signing_fingerprint: &str,
        signing_private_key: &[u8],
        now_ms: i64,
        lock_options: &StoreLockOptions,
    ) -> Result<Self, HostError> {
        let location = store_location(data_dir, target, signing_fingerprint)?;
        ensure_store_directories(data_dir, target, &location)?;

        let lock = StoreLock::acquire(location.lock_file.clone(), lock_options)?;
        let write_guard = lock.write_guard();

        let sqlite_key =
            derive_storage_key(signing_private_key, StorageKeyPurpose::Sqlite, target)?;
        let blobs_key = derive_storage_key(signing_private_key, StorageKeyPurpose::Blobs, target)?;
        let name_key =
            derive_storage_key(signing_private_key, StorageKeyPurpose::BlobNames, target)?;

        let db_path = location.database_file.to_str().ok_or_else(|| {
            HostError::InvalidInput("database file path is not valid UTF-8".to_owned())
        })?;
        let mut db = NativeSqliteConnection::open_persistent_with_guard(
            db_path,
            &sqlite_key,
            Some(&write_guard),
        )?;
        ensure_full_database_schema(&mut db, now_ms)?;
        run_local_repairs(&mut db, now_ms);

        // Scope the encrypted disk blob store under the identity's signing
        // fingerprint namespace so per-identity blobs stay isolated on disk.
        let blobs = open_encrypted_disk_blob_store(
            location.blob_directory.clone(),
            signing_fingerprint,
            blobs_key,
            name_key,
            write_guard,
        )?;

        Ok(Self {
            db,
            blobs: AccountBlobStore::Disk(blobs),
            mode: AccountStoreMode::Persistent { lock, location },
            target,
            signing_fingerprint: signing_fingerprint.to_owned(),
        })
    }

    /// Opens an ephemeral in-memory SQLite + encrypted blob store (for `--no-store`,
    /// CI scripts, or transient sessions that leave nothing on disk).
    ///
    /// # Errors
    /// Returns [`HostError`] on SQLite, schema, CSPRNG, or blob setup failure.
    pub fn open_ephemeral(
        target: TargetName,
        signing_fingerprint: impl Into<String>,
        now_ms: i64,
    ) -> Result<Self, HostError> {
        let signing_fingerprint = signing_fingerprint.into();
        let mut db = NativeSqliteConnection::open_memory()?;
        ensure_full_database_schema(&mut db, now_ms)?;
        let mut rng = NativeRng;
        let mut key = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(key.as_mut_slice())?;
        let namespace = format!(
            "tearleads-ephemeral:{}:{signing_fingerprint}",
            target.as_str()
        );
        let blobs = EncryptedBlobStore::new(
            MemoryBlobStore::new(),
            PureRustBulkCrypto,
            NativeRng,
            namespace,
            EncryptedBlobKey::RawKey(key),
        )?;
        Ok(Self {
            db,
            blobs: AccountBlobStore::Memory(blobs),
            mode: AccountStoreMode::Ephemeral,
            target,
            signing_fingerprint,
        })
    }

    /// Immutable reference to the `SQLite3MultipleCiphers` connection.
    #[must_use]
    pub const fn db(&self) -> &NativeSqliteConnection {
        &self.db
    }

    /// Mutable reference to the `SQLite3MultipleCiphers` connection (`StoragePort`).
    #[must_use]
    pub fn db_mut(&mut self) -> &mut NativeSqliteConnection {
        &mut self.db
    }

    /// Mutable reference to the encrypted [`AccountBlobStore`] (`BlobStorePort`).
    #[must_use]
    pub fn blobs_mut(&mut self) -> &mut AccountBlobStore {
        &mut self.blobs
    }

    /// Simultaneous mutable borrows of `(db, blobs)` for engine / VFS calls.
    #[must_use]
    pub fn split_mut(&mut self) -> (&mut NativeSqliteConnection, &mut AccountBlobStore) {
        (&mut self.db, &mut self.blobs)
    }

    /// On-disk [`StoreLocation`], or `None` when ephemeral or closed.
    #[must_use]
    pub const fn location(&self) -> Option<&StoreLocation> {
        match &self.mode {
            AccountStoreMode::Persistent { location, .. } => Some(location),
            AccountStoreMode::Ephemeral | AccountStoreMode::Closed => None,
        }
    }

    /// Returns `true` after [`Self::close_now`] has closed the store.
    #[must_use]
    pub const fn is_closed(&self) -> bool {
        matches!(self.mode, AccountStoreMode::Closed)
    }

    /// Target associated with this account store.
    #[must_use]
    pub const fn target(&self) -> TargetName {
        self.target
    }

    /// 64-hex signing fingerprint identifying this store.
    #[must_use]
    pub fn signing_fingerprint(&self) -> &str {
        &self.signing_fingerprint
    }

    /// Verifies that the exclusive store lock is still held (`Ok(())` for active
    /// ephemeral stores; errors when closed or lock was lost).
    ///
    /// # Errors
    /// Returns [`HostError::StoreBusy`] if another process took over the lock
    /// or [`HostError::InvalidInput`] if this store has already been closed.
    pub fn assert_lock_held(&self) -> Result<(), HostError> {
        match &self.mode {
            AccountStoreMode::Persistent { lock, .. } => {
                lock.assert_held().map_err(HostError::StoreBusy)
            }
            AccountStoreMode::Ephemeral => Ok(()),
            AccountStoreMode::Closed => Err(HostError::InvalidInput(
                "account store is closed".to_owned(),
            )),
        }
    }

    /// Explicitly closes SQLite first and then releases the exclusive store lock,
    /// transitioning the store into the terminal `Closed` state.
    pub fn close_now(&mut self) {
        // Close SQLite (including rollback/journal cleanup) BEFORE releasing
        // the exclusive store lock so the VFS guard remains active until close.
        self.db.close_now();
        if let AccountStoreMode::Persistent { lock, .. } =
            std::mem::replace(&mut self.mode, AccountStoreMode::Closed)
        {
            lock.release();
        }
    }
}
