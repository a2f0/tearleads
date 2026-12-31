//! Streaming `.tbu` v19 binary archive encoder matching
//! `packages/client-sdk/src/data/backup/backupStreamEncoder.ts`.

use tearleads_client::backup::header::{
    BACKUP_FORMAT_VERSION, BACKUP_IV_BYTES, BACKUP_SALT_BYTES, encode_backup_file_header,
};
use tearleads_client::backup::table::{BackupIndex, BackupTable};
use tearleads_client::ports::{BulkCryptoPort, RngPort};

#[cfg(test)]
use crate::blobs::SliceBlobSource;
use crate::blobs::{BlobByteSource, derive_pbkdf2_sha256_key};

#[cfg(test)]
use super::BackupArchiveBlob;
#[cfg(test)]
pub(crate) use super::BackupBlobStreamEntry;
use super::codec_chunks::{
    ChunkEncoder, write_manifest_and_schema, write_single_blob_part_chunks, write_table_row_chunks,
};
use super::{
    BACKUP_CHUNK_END, BACKUP_DEFAULT_KDF_ITERATIONS, BACKUP_MANIFEST_FORMAT, BackupManifest,
    BackupSourceMetadata, BackupSummary, EngineBackupError,
};
pub use super::{
    BackupByteSink, VecBackupSink, create_backup_file_name, create_backup_file_name_from_parts,
};

pub(super) enum BlobSourceRef<'a> {
    #[cfg(test)]
    Borrowed(&'a dyn BlobByteSource),
    Owned(Box<dyn BlobByteSource + 'a>),
}

impl BlobSourceRef<'_> {
    fn as_source(&self) -> &dyn BlobByteSource {
        match self {
            #[cfg(test)]
            Self::Borrowed(src) => *src,
            Self::Owned(src) => &**src,
        }
    }
}

/// Metadata, tables, indexes, and encryption options for encoding a `.tbu` v19 backup.
#[derive(Clone, Copy)]
pub(crate) struct BackupEncodeInput<'a> {
    /// Exported SQLite table schemas and rows.
    pub(crate) tables: &'a [BackupTable],
    /// Exported SQLite index definitions.
    pub(crate) indexes: &'a [BackupIndex],
    /// Optional PBKDF2-HMAC-SHA256 iteration count override.
    pub(crate) kdf_iterations: Option<u32>,
    /// Storage keys of referenced blobs missing from local storage.
    pub(crate) missing_blob_storage_keys: &'a [String],
    /// Backup source provenance metadata.
    pub(crate) source: &'a BackupSourceMetadata,
    /// ISO-8601 archive creation timestamp.
    pub(crate) created_at: &'a str,
    /// Optional password protecting the archive.
    pub(crate) password: Option<&'a str>,
}

impl std::fmt::Debug for BackupEncodeInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BackupEncodeInput")
            .field("table_count", &self.tables.len())
            .field("index_count", &self.indexes.len())
            .field("missing_blob_count", &self.missing_blob_storage_keys.len())
            .field("source", &self.source)
            .field("created_at", &self.created_at)
            .field("has_password", &self.password.is_some())
            .field("kdf_iterations", &self.kdf_iterations)
            .finish()
    }
}

/// Streams tables, indexes, and attachment blob byte sources into a `.tbu` v19
/// binary archive written incrementally to `sink`, returning the committed
/// manifest and total wire bytes written.
///
/// # Errors
/// Returns [`EngineBackupError`] on invalid password/KDF bounds, oversized
/// rows, blob source read failures, crypto/RNG failure, or sink write errors.
#[cfg(test)]
pub(crate) fn encode_backup_to_sink<
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    W: BackupByteSink + ?Sized,
>(
    crypto: &C,
    rng: &mut R,
    input: BackupEncodeInput<'_>,
    blobs: &[BackupBlobStreamEntry<'_>],
    sink: &mut W,
) -> Result<(BackupManifest, u64), EngineBackupError> {
    let descriptors: Vec<(&str, u64)> = blobs
        .iter()
        .map(|blob| (blob.storage_key, blob.source.byte_length()))
        .collect();
    encode_backup_to_sink_with_blobs(crypto, rng, input, &descriptors, sink, |idx, _| {
        blobs
            .get(idx)
            .map(|b| b.source)
            .ok_or_else(|| {
                EngineBackupError::InvalidArchive("Backup blob index out of range.".to_owned())
            })
            .map(BlobSourceRef::Borrowed)
    })
}

pub(super) fn encode_backup_to_sink_with_blobs<
    'a,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    W: BackupByteSink + ?Sized,
    F,
>(
    crypto: &C,
    rng: &mut R,
    input: BackupEncodeInput<'_>,
    blob_descriptors: &[(&str, u64)],
    sink: &mut W,
    mut open_blob: F,
) -> Result<(BackupManifest, u64), EngineBackupError>
where
    F: FnMut(usize, &str) -> Result<BlobSourceRef<'a>, EngineBackupError>,
{
    let mut total_blob_bytes = 0_u64;
    for &(_, byte_len) in blob_descriptors {
        total_blob_bytes = total_blob_bytes.checked_add(byte_len).ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup total blob byte length overflow.".to_owned())
        })?;
    }
    let summary = BackupSummary {
        blob_bytes: total_blob_bytes,
        blob_count: u64::try_from(blob_descriptors.len()).unwrap_or(0),
        missing_blob_count: u64::try_from(input.missing_blob_storage_keys.len()).unwrap_or(0),
        row_count: input
            .tables
            .iter()
            .map(|t| u64::try_from(t.rows.len()).unwrap_or(0))
            .sum(),
        table_count: u64::try_from(input.tables.len()).unwrap_or(0),
    };
    let manifest = BackupManifest {
        created_at: input.created_at.to_owned(),
        format: BACKUP_MANIFEST_FORMAT.to_owned(),
        missing_blob_storage_keys: input.missing_blob_storage_keys.to_vec(),
        source: input.source.clone(),
        summary: summary.clone(),
        version: BACKUP_FORMAT_VERSION,
    };

    let (file_header, key, base_iv) = match input.password {
        None => (
            encode_backup_file_header(false, None, &[], &[])?,
            None,
            None,
        ),
        Some(pw) => {
            if pw.is_empty() {
                return Err(EngineBackupError::Authentication(
                    "Enter a backup password.".to_owned(),
                ));
            }
            let iterations = input
                .kdf_iterations
                .unwrap_or(BACKUP_DEFAULT_KDF_ITERATIONS);
            let mut salt = [0_u8; BACKUP_SALT_BYTES];
            let mut iv = [0_u8; BACKUP_IV_BYTES];
            rng.fill_bytes(&mut salt)?;
            rng.fill_bytes(&mut iv)?;
            let header = encode_backup_file_header(true, Some(f64::from(iterations)), &salt, &iv)?;
            let derived = derive_pbkdf2_sha256_key(pw.as_bytes(), &salt, iterations)?;
            (header, Some(derived), Some(iv))
        }
    };

    let mut enc = ChunkEncoder {
        crypto,
        file_header,
        key,
        base_iv,
        chunk_index: 0,
        sink,
        bytes_written: 0,
    };
    enc.emit_raw(&file_header)?;

    write_manifest_and_schema(&mut enc, &manifest, input.tables, input.indexes)?;
    write_table_row_chunks(&mut enc, input.tables)?;
    for (idx, &(storage_key, expected_len)) in blob_descriptors.iter().enumerate() {
        let blob_ref = open_blob(idx, storage_key)?;
        write_single_blob_part_chunks(&mut enc, storage_key, expected_len, blob_ref.as_source())?;
        drop(blob_ref);
    }

    let end_json = crate::json_obj! {
        "blobBytes": summary.blob_bytes,
        "blobCount": summary.blob_count,
        "chunkCount": u64::from(enc.chunk_index) + 1,
        "missingBlobCount": summary.missing_blob_count,
        "rowCount": summary.row_count,
        "tableCount": summary.table_count,
    };
    enc.write_json_chunk(BACKUP_CHUNK_END, &end_json)?;
    Ok((manifest, enc.bytes_written))
}

/// Encodes tables, indexes, and attachment blobs into an in-memory `.tbu` v19
/// binary archive (thin wrapper over [`encode_backup_to_sink`]).
///
/// # Errors
/// Returns [`EngineBackupError`] on invalid password/KDF bounds, oversized
/// rows, or crypto/RNG failure.
#[cfg(test)]
pub(crate) fn encode_backup_archive<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    input: BackupEncodeInput<'_>,
    blobs: &[BackupArchiveBlob],
) -> Result<(BackupManifest, Vec<u8>), EngineBackupError> {
    let sources: Vec<SliceBlobSource<'_>> =
        blobs.iter().map(|b| SliceBlobSource(&b.bytes)).collect();
    let entries: Vec<BackupBlobStreamEntry<'_>> = blobs
        .iter()
        .zip(sources.iter())
        .map(|(blob, src)| BackupBlobStreamEntry {
            storage_key: &blob.storage_key,
            source: src,
        })
        .collect();
    let mut sink = VecBackupSink::new();
    let (manifest, _) = encode_backup_to_sink(crypto, rng, input, &entries, &mut sink)?;
    Ok((manifest, sink.into_bytes()))
}
