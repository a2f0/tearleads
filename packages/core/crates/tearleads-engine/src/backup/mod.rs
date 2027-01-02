//! End-to-end `.tbu` v19 local backup codec, SQLite snapshot export, and
//! security-anchor-verified atomic restore pipeline over [`StoragePort`],
//! [`crate::blobs::BlobStorePort`], [`BulkCryptoPort`], [`RngPort`], and
//! [`ClockPort`].

mod anchors_reconcile;
/// Streaming chunked `.tbu` v19 binary archive encoder.
pub mod codec;
mod codec_chunks;
/// SQLite snapshot reader, all-9 security-anchor merge, schema migration,
/// restored document reconciliation, and FTS5 rebuild helpers.
pub mod database;
/// Streaming chunked `.tbu` v19 binary archive authenticating decoder with
/// lazy pass-2 indexed blob reads.
pub mod decoder;
mod decoder_chunks;
mod decoder_stream;
mod device_tables;
mod gzip;
#[cfg(test)]
mod incident_recording_tests;
mod own_definitions;
/// End-to-end streaming `export_local_backup_to_sink` and
/// `restore_local_backup_from_source` orchestrators (with slice wrappers).
pub mod pipeline;
#[cfg(test)]
pub(crate) mod prepared_file;
/// Backup DDL, migration ledger, and principal-identity format validation.
pub mod validation;
mod waiting_moves;
mod waiting_work;

use tearleads_client::backup::table::{BackupIndex, BackupTable};
use tearleads_client::backup::{BackupError, DocumentPurgeConflict};
use tearleads_client::ports::{PortError, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_client::schema::SchemaError;
use thiserror::Error;

#[cfg(test)]
use crate::blobs::BlobByteSource;
use crate::blobs::BlobError;

/// `.tbu` manifest format identifier (`BACKUP_MANIFEST_FORMAT`).
pub const BACKUP_MANIFEST_FORMAT: &str = "tearleads.local-backup.manifest";
/// File extension for `.tbu` archives.
pub const BACKUP_FILE_EXTENSION: &str = ".tbu";
/// Default PBKDF2-HMAC-SHA256 iteration count (`600,000`).
pub const BACKUP_DEFAULT_KDF_ITERATIONS: u32 = 600_000;
/// Maximum raw attachment part size (`5 MiB`).
pub const BACKUP_BLOB_CHUNK_SIZE_BYTES: usize = 5 * 1024 * 1024;
/// Target uncompressed JSON size for each `TABLE_ROWS` chunk (`4 MiB`).
pub const BACKUP_TARGET_TABLE_ROWS_CHUNK_BYTES: usize = 4 * 1024 * 1024;
/// Hard ceiling on any single decompressed chunk (`32 MiB`) blocking zip bombs.
pub const MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES: usize = 32 * 1024 * 1024;

/// Chunk type tag for manifest chunk (`0`).
pub const BACKUP_CHUNK_MANIFEST: u8 = 0;
/// Chunk type tag for schema chunk (`1`).
pub const BACKUP_CHUNK_SCHEMA: u8 = 1;
/// Chunk type tag for batched table rows chunk (`2`).
pub const BACKUP_CHUNK_TABLE_ROWS: u8 = 2;
/// Chunk type tag for raw attachment blob part chunk (`3`).
pub const BACKUP_CHUNK_BLOB_PART: u8 = 3;
/// Chunk type tag for authenticated end-of-stream commitment chunk (`4`).
pub const BACKUP_CHUNK_END: u8 = 4;

/// Outcome of attempting to persist a purge-conflict row in `security_incidents`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IncidentRecordingOutcome {
    /// Incident row was durably recorded in `security_incidents`.
    Recorded {
        /// Deterministic `incident_v1_<sha256>` row id.
        incident_id: String,
    },
    /// Recording was skipped or pruned at retention cap (`None` returned).
    NotRetained,
    /// Recording failed without displacing the restore refusal.
    Failed(String),
}

impl IncidentRecordingOutcome {
    /// Stores `incident`, and tells how that went instead of failing: the refusal that it
    /// reports comes first.
    pub(crate) fn of_recording<S: StoragePort + ?Sized>(
        storage: &mut S,
        incident: &SecurityIncidentWrite,
    ) -> Self {
        match append_security_incident(storage, incident) {
            Ok(Some(recorded)) => Self::Recorded {
                incident_id: recorded.id,
            },
            Ok(None) => Self::NotRetained,
            Err(err) => Self::Failed(err.to_string()),
        }
    }
}

/// Structured conflict report returned when a backup's
/// `document_purge_checkpoints` row disagrees with a live verified pin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupPurgeConflictReport {
    /// Conflicting purge checkpoint evidence.
    pub conflict: DocumentPurgeConflict,
    /// Durability status of the recorded `security_incidents` entry.
    pub incident_recording: IncidentRecordingOutcome,
    /// Non-empty when blob rollback after refusal also encountered failures.
    pub blob_rollback_errors: Vec<String>,
}

/// Errors returned by `.tbu` v19 backup encoding, decoding, export, and restore.
#[derive(Debug, Error)]
pub enum EngineBackupError {
    /// Archive format, header, chunk order, summary, or password check failed.
    #[error("{0}")]
    InvalidArchive(String),
    /// Backup encryption/decryption password missing or wrong.
    #[error("{0}")]
    Authentication(String),
    /// DDL validation or monotonic security-anchor merge refused the backup.
    #[error(transparent)]
    Validation(#[from] BackupError),
    /// Backup's `document_purge_checkpoints` disagreed with a live local pin.
    #[error("Backup disagrees with the local document purge checkpoint")]
    PurgeConflict(Box<BackupPurgeConflictReport>),
    /// Blob store read/write/rollback error.
    #[error(transparent)]
    Blob(#[from] BlobError),
    /// SQLite repository error.
    #[error(transparent)]
    Repo(#[from] RepoError),
    /// SQLite schema migration error during restore.
    #[error(transparent)]
    Schema(#[from] SchemaError),
    /// Direct [`StoragePort`] / [`RngPort`] / [`BulkCryptoPort`] error.
    #[error(transparent)]
    Port(#[from] PortError),
}

impl EngineBackupError {
    /// Returns `true` when this error stems from exhausted local disk space or
    /// browser storage quota.
    #[must_use]
    pub const fn is_storage_full(&self) -> bool {
        match self {
            Self::Blob(err) => err.is_storage_full(),
            Self::Repo(err) => err.is_storage_full(),
            Self::Schema(err) => err.is_storage_full(),
            Self::Port(err) => err.is_storage_full(),
            _ => false,
        }
    }
}

/// Provenance metadata recorded inside the `.tbu` v19 manifest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupSourceMetadata {
    /// Local database identifier, if assigned.
    pub database_id: Option<String>,
    /// Signing key fingerprint prefix source, if signed in.
    pub signing_fingerprint: Option<String>,
    /// Host/runtime user agent string, if available.
    pub user_agent: Option<String>,
}

/// Counts committed in both the opening `MANIFEST` chunk and closing `END` chunk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupSummary {
    /// Total attachment bytes included in `BLOB_PART` chunks.
    pub blob_bytes: u64,
    /// Number of attachment blobs archived.
    pub blob_count: u64,
    /// Number of referenced attachment blobs absent from local storage at export.
    pub missing_blob_count: u64,
    /// Total SQL rows across all archived tables.
    pub row_count: u64,
    /// Total archived tables.
    pub table_count: u64,
}

/// Validated `.tbu` v19 manifest chunk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupManifest {
    /// ISO-8601 creation timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`).
    pub created_at: String,
    /// Always `"tearleads.local-backup.manifest"`.
    pub format: String,
    /// Referenced storage keys absent when the backup was created.
    pub missing_blob_storage_keys: Vec<String>,
    /// Source device/identity provenance metadata.
    pub source: BackupSourceMetadata,
    /// Committed table/row/blob counts.
    pub summary: BackupSummary,
    /// Always `19`.
    pub version: u16,
}

/// Target-neutral sequential byte sink for streaming `.tbu` v19 archive output
/// without materializing the entire archive in RAM.
pub trait BackupByteSink {
    /// Appends `bytes` to the outgoing `.tbu` archive stream.
    ///
    /// # Errors
    /// Returns [`EngineBackupError`] on underlying sink write failure.
    fn write_chunk(&mut self, bytes: &[u8]) -> Result<(), EngineBackupError>;
}

/// In-memory [`BackupByteSink`] accumulating `.tbu` archive bytes in a `Vec<u8>`.
#[derive(Debug, Default, Clone)]
pub struct VecBackupSink {
    bytes: Vec<u8>,
}

impl VecBackupSink {
    /// Creates an empty in-memory backup sink.
    #[must_use]
    pub fn new() -> Self {
        Self {
            bytes: Vec::with_capacity(4096),
        }
    }

    /// Consumes the sink and returns the serialized archive bytes.
    #[must_use]
    pub fn into_bytes(self) -> Vec<u8> {
        self.bytes
    }
}

impl BackupByteSink for VecBackupSink {
    fn write_chunk(&mut self, bytes: &[u8]) -> Result<(), EngineBackupError> {
        self.bytes.extend_from_slice(bytes);
        Ok(())
    }
}

/// Streaming attachment blob entry supplied to the backup stream encoder in tests.
#[cfg(test)]
pub(crate) struct BackupBlobStreamEntry<'a> {
    /// Attachment storage key.
    pub(crate) storage_key: &'a str,
    /// Random-access byte source read in 5 MiB parts during encoding.
    pub(crate) source: &'a dyn BlobByteSource,
}

#[cfg(test)]
tearleads_core::debug_fields! { |it| BackupBlobStreamEntry<'_> {
    storage_key, byte_length = it.source.byte_length()
} }

/// Formats the canonical `.tbu` backup filename from `created_at` and optional
/// `signing_fingerprint` (matching `createBackupFileName`).
#[must_use]
pub fn create_backup_file_name_from_parts(
    created_at: &str,
    signing_fingerprint: Option<&str>,
) -> String {
    let timestamp = created_at
        .replace([':', '.'], "")
        .replace('T', "-")
        .replace('Z', "");
    let fp_prefix = match signing_fingerprint {
        Some(fp) if !fp.is_empty() => {
            let short: String = fp.chars().take(12).collect();
            format!("{short}-")
        }
        _ => String::new(),
    };
    format!("tearleads-local-backup-{fp_prefix}{timestamp}{BACKUP_FILE_EXTENSION}")
}

/// Formats the canonical `.tbu` backup filename matching `createBackupFileName`.
#[must_use]
pub fn create_backup_file_name(manifest: &BackupManifest) -> String {
    create_backup_file_name_from_parts(
        &manifest.created_at,
        manifest.source.signing_fingerprint.as_deref(),
    )
}

/// One attachment blob stored inside a `.tbu` archive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupArchiveBlob {
    /// Attachment storage key.
    pub storage_key: String,
    /// Plaintext (or store-level) blob bytes.
    pub bytes: Vec<u8>,
}

/// Complete decoded and authenticated `.tbu` v19 backup archive.
#[derive(Debug, Clone, PartialEq)]
pub struct DecodedBackupArchive {
    /// Validated manifest.
    pub manifest: BackupManifest,
    /// Whether the wire archive was AES-256-GCM encrypted.
    pub encrypted: bool,
    /// Archived SQLite tables and rows.
    pub tables: Vec<BackupTable>,
    /// Archived SQLite indexes.
    pub indexes: Vec<BackupIndex>,
    /// Authenticated attachment blobs.
    pub blobs: Vec<BackupArchiveBlob>,
}

/// Options controlling [`pipeline::export_local_backup`].
#[derive(Clone)]
pub struct ExportLocalBackupOptions<'a> {
    /// Optional password encrypting the `.tbu` v19 stream (`None` = unencrypted).
    pub password: Option<&'a str>,
    /// Optional PBKDF2 iteration override (`None` = `600,000`).
    pub kdf_iterations: Option<u32>,
    /// Whether to include attachment blobs from `BlobStorePort` (`true` by default).
    pub include_blobs: bool,
    /// ISO-8601 creation timestamp stamped in the manifest.
    pub created_at: &'a str,
    /// Provenance metadata recorded in the manifest.
    pub source: BackupSourceMetadata,
}

tearleads_core::debug_fields! { |it| ExportLocalBackupOptions<'_> {
    password = it.password.map(|_| "[REDACTED]"), kdf_iterations, include_blobs, created_at, source
} }

/// Result returned by [`pipeline::export_local_backup_to_sink`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportLocalBackupStreamResult {
    /// Suggested `.tbu` filename matching `createBackupFileName`.
    pub file_name: String,
    /// Validated backup manifest.
    pub manifest: BackupManifest,
    /// Total serialized `.tbu` v19 bytes written to the sink.
    pub bytes_written: u64,
}

/// Result returned by [`pipeline::export_local_backup`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportLocalBackupResult {
    /// Suggested `.tbu` filename matching `createBackupFileName`.
    pub file_name: String,
    /// Validated backup manifest.
    pub manifest: BackupManifest,
    /// Serialized `.tbu` v19 archive bytes.
    pub bytes: Vec<u8>,
}

/// Options controlling [`pipeline::restore_local_backup`].
#[derive(Clone)]
pub struct RestoreLocalBackupOptions<'a> {
    /// Password required when restoring an encrypted `.tbu` v19 archive.
    pub password: Option<&'a str>,
    /// Canonical trust domain URL stamped if a purge conflict incident is recorded.
    pub trust_domain: Option<&'a str>,
    /// Canonical ISO-8601 current timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`) used for
    /// reconciled purge detachments and purge conflict incident timestamps.
    pub now_iso: &'a str,
}

tearleads_core::debug_fields! { |it| RestoreLocalBackupOptions<'_> {
    password = it.password.map(|_| "[REDACTED]"), trust_domain, now_iso
} }

/// Result returned by [`pipeline::restore_local_backup`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreLocalBackupResult {
    /// Validated manifest from the restored `.tbu` v19 archive.
    pub manifest: BackupManifest,
    /// Number of attachment blobs written into `BlobStorePort`.
    pub restored_blob_count: usize,
    /// Number of external-content FTS5 virtual tables rebuilt post-restore.
    pub rebuilt_fts_tables: usize,
    /// Number of moves and links that waited in the file to be sent, and were left out.
    pub dropped_move_count: usize,
    /// Number of attachments that waited in the file to be uploaded, and were left out, as the
    /// file does not have their content.
    pub dropped_file_count: usize,
}

#[cfg(test)]
pub(crate) mod tests;
