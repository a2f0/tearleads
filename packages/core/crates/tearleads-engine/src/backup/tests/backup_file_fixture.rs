//! Makes and restores the backup files of the tests.

#![allow(clippy::unwrap_used)]

use tearleads_client::backup::table::BackupTable;
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, DocumentPurgeCheckpoint, advance_access_manifest_checkpoint,
    record_document_purge_checkpoint,
};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::backup::codec::{BackupEncodeInput, encode_backup_archive};
use crate::backup::pipeline::{export_local_backup, restore_local_backup};
use crate::backup::{
    BackupArchiveBlob, BackupSourceMetadata, EngineBackupError, ExportLocalBackupOptions,
    ExportLocalBackupResult, RestoreLocalBackupOptions, RestoreLocalBackupResult,
};
use crate::blobs::{
    BlobStorePort, EncryptedBlobKey, EncryptedBlobStore, MemoryBlobStore, PureRustBulkCrypto,
};
use crate::test_support::{FixedClock, TestRng};

pub(crate) const BACKUP_TIME: &str = "2026-06-15T10:00:00.000Z";
pub(crate) const RESTORE_CLOCK: FixedClock = FixedClock(1_781_518_830_000);

pub(crate) const NO_SOURCE: BackupSourceMetadata = BackupSourceMetadata {
    database_id: None,
    signing_fingerprint: None,
    user_agent: None,
};

/// A backup with the attachments and without a password.
pub(crate) const EXPORT: ExportLocalBackupOptions<'static> = ExportLocalBackupOptions {
    password: None,
    kdf_iterations: None,
    include_blobs: true,
    created_at: BACKUP_TIME,
    source: NO_SOURCE,
};

pub(crate) const RESTORE: RestoreLocalBackupOptions<'static> = RestoreLocalBackupOptions {
    password: None,
    trust_domain: None,
    now_iso: BACKUP_TIME,
};

pub(crate) type EncryptedFiles = EncryptedBlobStore<MemoryBlobStore, PureRustBulkCrypto, TestRng>;

/// The attachments of a device whose key consists of this byte.
pub(crate) fn encrypted_files(namespace: &str, key: u8) -> EncryptedFiles {
    let key = EncryptedBlobKey::RawKey(Zeroizing::new([key; 32]));
    let (files, crypto) = (MemoryBlobStore::new(), PureRustBulkCrypto);
    EncryptedBlobStore::new(files, crypto, TestRng(1), namespace, key).unwrap()
}

pub(crate) fn export(
    db: &mut NativeSqliteConnection,
    blobs: &mut impl BlobStorePort,
    options: &ExportLocalBackupOptions<'_>,
) -> ExportLocalBackupResult {
    export_local_backup(db, blobs, &PureRustBulkCrypto, &mut TestRng(5), options).unwrap()
}

/// A backup file of the device, as [`EXPORT`] has it.
pub(crate) fn back_up(db: &mut NativeSqliteConnection, blobs: &mut impl BlobStorePort) -> Vec<u8> {
    export(db, blobs, &EXPORT).bytes
}

pub(crate) fn restore(
    db: &mut impl StoragePort,
    blobs: &mut impl BlobStorePort,
    file: &[u8],
    options: &RestoreLocalBackupOptions<'_>,
) -> Result<RestoreLocalBackupResult, EngineBackupError> {
    let (crypto, mut rng) = (PureRustBulkCrypto, TestRng(31));
    restore_local_backup(db, blobs, &crypto, &mut rng, &RESTORE_CLOCK, file, options)
}

/// A backup file with these tables and attachments, which no device has to have.
pub(crate) fn backup_file(tables: &[BackupTable], blobs: &[(&str, &[u8])]) -> Vec<u8> {
    let input = BackupEncodeInput {
        tables,
        indexes: &[],
        missing_blob_storage_keys: &[],
        source: &NO_SOURCE,
        created_at: BACKUP_TIME,
        password: None,
        kdf_iterations: None,
    };
    let blob = |&(key, bytes): &(&str, &[u8])| BackupArchiveBlob {
        storage_key: key.to_owned(),
        bytes: bytes.to_vec(),
    };
    let blobs: Vec<_> = blobs.iter().map(blob).collect();
    let file = encode_backup_archive(&PureRustBulkCrypto, &mut TestRng(7), input, &blobs);
    file.unwrap().1
}

/// A table without rows, which `sql` makes.
pub(crate) fn empty_table(name: &str, columns: &[&str], sql: &str) -> BackupTable {
    BackupTable {
        name: name.to_owned(),
        sql: sql.to_owned(),
        columns: columns.iter().map(|&column| column.to_owned()).collect(),
        rows: Vec::new(),
    }
}

/// The note has an attachment that waits to be uploaded.
pub(crate) fn attach(
    db: &mut NativeSqliteConnection,
    (local_id, slot_id): (&str, &str),
    storage_key: &str,
    byte_length: u64,
) {
    let pending = PendingAttachmentRecord {
        local_id: local_id.to_owned(),
        slot_id: slot_id.to_owned(),
        content_sha256: "a".repeat(64),
        storage_key: storage_key.to_owned(),
        name: format!("{slot_id}.bin"),
        byte_length: i64::try_from(byte_length).unwrap(),
        mime_type: None,
        created_at: "2026-06-01T00:00:00.000Z".to_owned(),
        requeued: false,
        upload: None,
    };
    upsert_pending_attachment(db, &pending).unwrap();
}

/// The device has read the folder up to `epoch`, where its manifest has a hash of `digit`s.
pub(crate) fn note_folder_epoch(
    db: &mut NativeSqliteConnection,
    folder: &str,
    (epoch, digit): (i64, &str),
    at: &str,
) {
    let checkpoint = AccessManifestCheckpoint {
        object_kind: "container".to_owned(),
        organization_id: "org-1".to_owned(),
        object_id: folder.to_owned(),
        epoch,
        manifest_hash: digit.repeat(64),
        updated_at: at.to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(db, &checkpoint).unwrap();
}

/// The device knows that the document was purged. The hashes of its manifest and of the
/// purge consist of these digits.
pub(crate) fn note_purge(
    db: &mut NativeSqliteConnection,
    document: &str,
    [manifest, purge]: [&str; 2],
    at: &str,
) {
    let checkpoint = DocumentPurgeCheckpoint {
        document_id: document.to_owned(),
        organization_id: "org-1".to_owned(),
        document_manifest_hash: manifest.repeat(64),
        purge_event_hash: purge.repeat(64),
        updated_at: at.to_owned(),
    };
    let _ = record_document_purge_checkpoint(db, &checkpoint).unwrap();
}

/// A database that fails to make the table with this name.
pub(crate) struct WithoutTable<'a>(
    pub(crate) &'a mut NativeSqliteConnection,
    pub(crate) &'a str,
);

impl StoragePort for WithoutTable<'_> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        let refused = format!(r#"CREATE TABLE "{}""#, self.1);
        if query.sql.starts_with(&refused) {
            return Err(PortError::Io("injected failure mid-restore".to_owned()));
        }
        self.0.exec(query)
    }

    fn exec_many(&mut self, sql: &str, bindings_batch: &[Vec<SqlValue>]) -> Result<u64, PortError> {
        self.0.exec_many(sql, bindings_batch)
    }
}
