//! Per-account local encrypted storage bundle composing `NativeSqliteConnection`
//! (`ChaCha20`), `ensure_full_database_schema`, and `EncryptedBlobStore`
//! (persistent on-disk or ephemeral in-memory).

use std::fmt;
use std::path::Path;

use tearleads_client::ports::RngPort;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_engine::blobs::{
    BlobError, BlobStorePort, EncryptedBlobKey, EncryptedBlobStore, MemoryBlobStore,
    PureRustBulkCrypto,
};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::clock_rng::NativeRng;
use crate::disk_blobs::{EncryptedDiskBlobStore, open_encrypted_disk_blob_store};
use crate::disk_paths::{StoreLocation, ensure_store_directories, store_location};
use crate::error::HostError;
use crate::identity_index::{StorageKeyPurpose, derive_storage_key};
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
}

/// Complete native encrypted SQLite + encrypted blob store for one Tearleads account.
pub struct NativeAccountStore {
    db: NativeSqliteConnection,
    blobs: AccountBlobStore,
    location: Option<StoreLocation>,
    target: TargetName,
    signing_fingerprint: String,
}

impl fmt::Debug for NativeAccountStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NativeAccountStore")
            .field("target", &self.target)
            .field("signing_fingerprint", &self.signing_fingerprint)
            .field("persistent", &self.location.is_some())
            .field("db", &self.db)
            .field("blobs", &self.blobs)
            .finish()
    }
}

impl NativeAccountStore {
    /// Opens (or initializes) a persistent `ChaCha20`-encrypted SQLite store
    /// and HMAC-named AES-256-GCM disk blob store under `data_dir`.
    ///
    /// # Errors
    /// Returns [`HostError`] on invalid fingerprint, symlink refusal, key
    /// mismatch (`NotADatabase`), schema migration error, or I/O failure.
    pub fn open_persistent(
        data_dir: &Path,
        target: TargetName,
        signing_fingerprint: &str,
        signing_private_key: &[u8],
        now_ms: i64,
    ) -> Result<Self, HostError> {
        let location = store_location(data_dir, target, signing_fingerprint)?;
        ensure_store_directories(data_dir, target, &location)?;

        let sqlite_key =
            derive_storage_key(signing_private_key, StorageKeyPurpose::Sqlite, target)?;
        let blobs_key = derive_storage_key(signing_private_key, StorageKeyPurpose::Blobs, target)?;
        let name_key =
            derive_storage_key(signing_private_key, StorageKeyPurpose::BlobNames, target)?;

        let db_path = location.database_file.to_str().ok_or_else(|| {
            HostError::InvalidInput("database file path is not valid UTF-8".to_owned())
        })?;
        let mut db = NativeSqliteConnection::open_persistent(db_path, &sqlite_key)?;
        ensure_full_database_schema(&mut db, now_ms)?;

        let namespace = format!("tearleads-host:{}:{signing_fingerprint}", target.as_str());
        let blobs = open_encrypted_disk_blob_store(
            location.blob_directory.clone(),
            namespace,
            blobs_key,
            name_key,
        )?;

        Ok(Self {
            db,
            blobs: AccountBlobStore::Disk(blobs),
            location: Some(location),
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
            location: None,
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

    /// On-disk [`StoreLocation`], or `None` when opened ephemerally.
    #[must_use]
    pub const fn location(&self) -> Option<&StoreLocation> {
        self.location.as_ref()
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

    /// Explicitly closes the underlying SQLite connection immediately.
    pub fn close_now(&mut self) {
        self.db.close_now();
    }
}
