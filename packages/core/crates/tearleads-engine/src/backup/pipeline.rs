//! End-to-end streaming `.tbu` v19 local backup export and verified restore
//! pipelines uniting [`super::codec`], [`super::decoder`], [`super::database`],
//! [`crate::blobs::BlobStorePort`], and `tearleads_client::repos::incidents`.

use tearleads_client::backup::{BackupError, DocumentPurgeConflict};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, RngPort, SqlQuery, StoragePort};
use tearleads_client::repos::blob_thumbnails::list_blob_thumbnail_keys;
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_core::canonical::StringSet;

use crate::blobs::{BlobByteSource, BlobError, BlobStorePort, SliceBlobSource};
use crate::sync::attachments::cleanup_prior_thumbnails;
use crate::sync::hex_lower;

use super::codec::{
    BackupByteSink, BackupEncodeInput, BlobSourceRef, VecBackupSink, create_backup_file_name,
    encode_backup_to_sink_with_blobs,
};
use super::database::{
    RestoredDatabase, preflight_security_anchors, read_backup_database, restore_backup_database,
    validate_backup_schema,
};
use super::decoder::decode_backup_archive_from_source;
use super::{
    BackupPurgeConflictReport, EngineBackupError, ExportLocalBackupOptions,
    ExportLocalBackupResult, ExportLocalBackupStreamResult, IncidentRecordingOutcome,
    RestoreLocalBackupOptions, RestoreLocalBackupResult,
};

/// Streams a live SQLite database (excluding device-local and virtual/FTS5
/// tables) plus referenced attachment blobs directly into `sink` as an
/// optionally password-encrypted `.tbu` v19 archive without buffering all
/// attachments or the output archive in RAM.
///
/// # Errors
/// Returns [`EngineBackupError`] if reading SQLite, opening/streaming blobs,
/// encoding the `.tbu` archive, or writing to `sink` fails.
pub fn export_local_backup_to_sink<S, B, C, R, W>(
    storage: &mut S,
    blob_store: &mut B,
    crypto: &C,
    rng: &mut R,
    options: &ExportLocalBackupOptions<'_>,
    sink: &mut W,
) -> Result<ExportLocalBackupStreamResult, EngineBackupError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    W: BackupByteSink + ?Sized,
{
    let _ = storage.exec(&SqlQuery {
        sql: "BEGIN".to_owned(),
        bindings: Vec::new(),
    })?;
    let snapshot = match read_backup_database(storage) {
        Ok(data) => {
            if let Err(err) = storage.exec(&SqlQuery {
                sql: "COMMIT".to_owned(),
                bindings: Vec::new(),
            }) {
                let _ = storage.exec(&SqlQuery {
                    sql: "ROLLBACK".to_owned(),
                    bindings: Vec::new(),
                });
                return Err(err.into());
            }
            data
        }
        Err(err) => {
            let _ = storage.exec(&SqlQuery {
                sql: "ROLLBACK".to_owned(),
                bindings: Vec::new(),
            });
            return Err(err);
        }
    };
    let tables = snapshot.tables;
    let indexes = snapshot.indexes;
    let storage_keys = snapshot.storage_keys;

    // Probe presence and committed lengths first, dropping each source immediately
    // so only one attachment byte source is ever open during streaming export.
    let mut present_blobs: Vec<(String, u64)> = Vec::new();
    let mut missing_keys = Vec::new();
    if options.include_blobs {
        for key in storage_keys {
            match blob_store.open_byte_source(&key)? {
                Some(source) => present_blobs.push((key, source.byte_length())),
                None => missing_keys.push(key),
            }
        }
    } else {
        missing_keys = storage_keys;
    }

    let descriptors: Vec<(&str, u64)> = present_blobs
        .iter()
        .map(|(key, len)| (key.as_str(), *len))
        .collect();

    let encode_input = BackupEncodeInput {
        tables: &tables,
        indexes: &indexes,
        missing_blob_storage_keys: &missing_keys,
        source: &options.source,
        created_at: options.created_at,
        password: options.password,
        kdf_iterations: options.kdf_iterations,
    };
    let (manifest, bytes_written) = encode_backup_to_sink_with_blobs(
        crypto,
        rng,
        encode_input,
        &descriptors,
        sink,
        |_, key| {
            let source = blob_store.open_byte_source(key)?.ok_or_else(|| {
                EngineBackupError::Blob(BlobError::Io(format!(
                    "Backup blob \"{key}\" disappeared while exporting."
                )))
            })?;
            Ok(BlobSourceRef::Owned(source))
        },
    )?;
    let file_name = create_backup_file_name(&manifest);
    Ok(ExportLocalBackupStreamResult {
        file_name,
        manifest,
        bytes_written,
    })
}

/// Exports a live SQLite database plus referenced attachment blobs into an
/// in-memory `.tbu` v19 byte buffer (thin wrapper over
/// [`export_local_backup_to_sink`]).
///
/// # Errors
/// Returns [`EngineBackupError`] if reading SQLite, reading blobs, or encoding
/// the `.tbu` archive fails.
pub fn export_local_backup<S, B, C, R>(
    storage: &mut S,
    blob_store: &mut B,
    crypto: &C,
    rng: &mut R,
    options: &ExportLocalBackupOptions<'_>,
) -> Result<ExportLocalBackupResult, EngineBackupError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut sink = VecBackupSink::new();
    let streamed = export_local_backup_to_sink(
        storage,
        blob_store,
        crypto,
        rng,
        options,
        &mut sink as &mut dyn BackupByteSink,
    )?;
    Ok(ExportLocalBackupResult {
        file_name: streamed.file_name,
        manifest: streamed.manifest,
        bytes: sink.into_bytes(),
    })
}

enum BlobUndoEntry {
    /// A key that had no file when this restore wrote it. Rollback deletes it
    /// without asking for references: a row that names it had no file before
    /// either, and must not be given one from a refused archive.
    DeleteKey(String),
    RestoreFromStaged {
        storage_key: String,
        staged_key: String,
    },
}

// Overwritten blobs are staged under a unique `tearleads-restore-undo-<hash>`
// key during restore so rollback streams in bounded chunks instead of buffering
// gigabytes in RAM. Normal commit and rollback always delete every staged key;
// an abrupt process kill (`SIGKILL`) mid-restore may leave unreferenced staged
// blob(s) on disk (opaque HMAC-named disk stores cannot enumerate by prefix).
fn allocate_undo_storage_key<B: BlobStorePort + ?Sized, C: BulkCryptoPort + ?Sized>(
    blob_store: &mut B,
    crypto: &C,
    now_ms: u64,
    index: usize,
    storage_key: &str,
    reserved_keys: &StringSet,
) -> Result<String, EngineBackupError> {
    for attempt in 0_u32..16 {
        let seed = format!("tearleads-restore-undo:{now_ms}:{index}:{attempt}:{storage_key}");
        let digest = hex_lower(&crypto.sha256(seed.as_bytes()));
        let candidate = format!("tearleads-restore-undo-{digest}");
        if reserved_keys.contains(&candidate) {
            continue;
        }
        if blob_store.open_byte_source(&candidate)?.is_none() {
            return Ok(candidate);
        }
    }
    Err(EngineBackupError::InvalidArchive(
        "Could not allocate unique restore undo blob key.".to_owned(),
    ))
}

fn cleanup_staged_undo_blobs<B: BlobStorePort + ?Sized>(
    blob_store: &mut B,
    undo: &[BlobUndoEntry],
) {
    for entry in undo {
        if let BlobUndoEntry::RestoreFromStaged { staged_key, .. } = entry {
            let _ = blob_store.delete_blob(staged_key);
        }
    }
}

fn rollback_blob_writes<B: BlobStorePort + ?Sized>(
    blob_store: &mut B,
    undo: &[BlobUndoEntry],
) -> Vec<String> {
    let mut errors = Vec::new();
    for entry in undo.iter().rev() {
        match entry {
            BlobUndoEntry::DeleteKey(storage_key) => {
                if let Err(err) = blob_store.delete_blob(storage_key) {
                    errors.push(format!("{storage_key}: {err}"));
                }
            }
            BlobUndoEntry::RestoreFromStaged {
                storage_key,
                staged_key,
            } => {
                let restored = match blob_store.open_byte_source(staged_key) {
                    Ok(Some(staged_source)) => {
                        let write_res = blob_store.write_byte_source(storage_key, &*staged_source);
                        drop(staged_source);
                        write_res
                    }
                    Ok(None) => Err(crate::blobs::BlobError::Io(format!(
                        "staged undo blob '{staged_key}' missing during rollback"
                    ))),
                    Err(err) => Err(err),
                };
                match restored {
                    Ok(()) => {
                        if let Err(del_err) = blob_store.delete_blob(staged_key) {
                            errors.push(format!("{staged_key}: {del_err}"));
                        }
                    }
                    Err(err) => {
                        errors.push(format!("{storage_key}: {err}"));
                    }
                }
            }
        }
    }
    errors
}

fn record_purge_conflict_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    conflict: &DocumentPurgeConflict,
    trust_domain: Option<&str>,
    now_iso: &str,
) -> IncidentRecordingOutcome {
    let mut evidence = tearleads_core::canonical::StringMap::new();
    evidence.insert(
        "current_document_manifest_hash".to_owned(),
        conflict.current_document_manifest_hash.clone(),
    );
    evidence.insert(
        "current_purge_event_hash".to_owned(),
        conflict.current_purge_event_hash.clone(),
    );
    evidence.insert(
        "restored_document_manifest_hash".to_owned(),
        conflict.restored_document_manifest_hash.clone(),
    );
    evidence.insert(
        "restored_purge_event_hash".to_owned(),
        conflict.restored_purge_event_hash.clone(),
    );
    let write = SecurityIncidentWrite {
        trust_domain: trust_domain.map(str::to_owned),
        code: "object_mismatch".to_owned(),
        operation: "backup.restore".to_owned(),
        object_kind: "document".to_owned(),
        object_id: Some(conflict.document_id.clone()),
        organization_id: Some(conflict.organization_id.clone()),
        evidence_hashes: evidence,
        detected_at: now_iso.to_owned(),
        last_detected_at: now_iso.to_owned(),
        occurrence_count: 1,
    };
    match append_security_incident(storage, &write) {
        Ok(Some(rec)) => IncidentRecordingOutcome::Recorded {
            incident_id: rec.id,
        },
        Ok(None) => IncidentRecordingOutcome::NotRetained,
        Err(err) => IncidentRecordingOutcome::Failed(err.to_string()),
    }
}

/// Records the refused purge conflict, and returns the error that reports it.
fn purge_conflict_error<S: StoragePort + ?Sized>(
    storage: &mut S,
    conflict: DocumentPurgeConflict,
    options: &RestoreLocalBackupOptions<'_>,
    blob_rollback_errors: Vec<String>,
) -> EngineBackupError {
    let incident_recording =
        record_purge_conflict_incident(storage, &conflict, options.trust_domain, options.now_iso);
    EngineBackupError::PurgeConflict(Box::new(BackupPurgeConflictReport {
        conflict,
        incident_recording,
        blob_rollback_errors,
    }))
}

/// Streams, authenticates, and validates a `.tbu` v19 archive from
/// `archive_source`, preflights all 9 monotonic security anchors before
/// touching storage, streams restored attachment blobs via
/// [`BlobStorePort::write_byte_source`] with streaming staged-key rollback on
/// any failure, atomically restores SQLite + migrates schema + reconciles
/// purged documents + rebuilds all FTS5 virtual tables, and records a
/// `security_incidents` entry if a `document_purge_checkpoints` conflict stops
/// the restore.
///
/// # Errors
/// Returns [`EngineBackupError::PurgeConflict`] on purge-pin conflict (after
/// recording the security incident), or another [`EngineBackupError`] variant
/// leaving both SQLite and `blob_store` rolled back.
#[allow(clippy::cast_precision_loss)]
pub fn restore_local_backup_from_source<S, B, C, K, Src>(
    storage: &mut S,
    blob_store: &mut B,
    crypto: &C,
    rng: &mut dyn RngPort,
    clock: &K,
    archive_source: &Src,
    options: &RestoreLocalBackupOptions<'_>,
) -> Result<RestoreLocalBackupResult, EngineBackupError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    Src: BlobByteSource + ?Sized,
{
    let decoded = decode_backup_archive_from_source(crypto, archive_source, options.password)?;
    validate_backup_schema(&decoded.tables, &decoded.indexes)?;
    let now_ms = clock.now_ms();

    if let Err(err) = preflight_security_anchors(storage, &decoded.tables, now_ms as f64) {
        if let EngineBackupError::Validation(BackupError::PurgeConflict(conflict)) = err {
            return Err(purge_conflict_error(
                storage,
                *conflict,
                options,
                Vec::new(),
            ));
        }
        return Err(err);
    }

    let prior_thumbnail_keys = list_blob_thumbnail_keys(storage)?;
    let reserved_keys: StringSet = tearleads_core::canonical::StringSet::from_iter(
        decoded.blobs.iter().map(|blob| blob.storage_key.clone()),
    );
    let mut salt_bytes = [0_u8; 16];
    rng.fill_bytes(&mut salt_bytes)?;
    let peer_salt = hex_lower(&salt_bytes);
    let mut undo = Vec::with_capacity(decoded.blobs.len());
    let blobs = decoded.blobs.iter();
    let restored_files: Vec<&str> = blobs.map(|blob| blob.storage_key.as_str()).collect();
    let restore_outcome: Result<RestoredDatabase, EngineBackupError> = (|| {
        for (idx, blob) in decoded.blobs.iter().enumerate() {
            if let Some(existing_source) = blob_store.open_byte_source(&blob.storage_key)? {
                let staged_key = allocate_undo_storage_key(
                    blob_store,
                    crypto,
                    now_ms,
                    idx,
                    &blob.storage_key,
                    &reserved_keys,
                )?;
                let stage_res = blob_store.write_byte_source(&staged_key, &*existing_source);
                drop(existing_source);
                if let Err(stage_err) = stage_res {
                    let _ = blob_store.delete_blob(&staged_key);
                    return Err(stage_err.into());
                }
                undo.push(BlobUndoEntry::RestoreFromStaged {
                    storage_key: blob.storage_key.clone(),
                    staged_key,
                });
            } else {
                undo.push(BlobUndoEntry::DeleteKey(blob.storage_key.clone()));
            }
            let blob_source = decoded.open_blob_source(blob);
            blob_store.write_byte_source(&blob.storage_key, &blob_source)?;
        }
        restore_backup_database(
            storage,
            &decoded.tables,
            &decoded.indexes,
            &restored_files,
            &peer_salt,
            now_ms,
            options.now_iso,
        )
    })();

    match restore_outcome {
        Ok(database) => {
            cleanup_staged_undo_blobs(blob_store, &undo);
            cleanup_prior_thumbnails(storage, blob_store, &prior_thumbnail_keys);
            Ok(RestoreLocalBackupResult {
                manifest: decoded.manifest,
                restored_blob_count: decoded.blobs.len(),
                rebuilt_fts_tables: database.rebuilt_fts_tables,
                dropped_move_count: database.dropped_move_count,
                dropped_file_count: database.dropped_file_count,
            })
        }
        Err(err) => {
            let blob_rollback_errors = rollback_blob_writes(blob_store, &undo);
            if let EngineBackupError::Validation(BackupError::PurgeConflict(conflict)) = err {
                return Err(purge_conflict_error(
                    storage,
                    *conflict,
                    options,
                    blob_rollback_errors,
                ));
            }
            Err(attach_blob_rollback_errors(err, &blob_rollback_errors))
        }
    }
}

fn attach_blob_rollback_errors(
    err: EngineBackupError,
    blob_rollback_errors: &[String],
) -> EngineBackupError {
    if blob_rollback_errors.is_empty() {
        return err;
    }
    let detail = format!(
        "{err}; blob rollback also failed: {}",
        blob_rollback_errors.join("; ")
    );
    if err.is_storage_full() {
        match err {
            EngineBackupError::Blob(_) => {
                EngineBackupError::Blob(crate::blobs::BlobError::StorageFull(detail))
            }
            _ => EngineBackupError::Port(tearleads_client::ports::PortError::StorageFull(detail)),
        }
    } else {
        EngineBackupError::InvalidArchive(detail)
    }
}

/// Restores an in-memory `.tbu` v19 archive slice (thin compatibility wrapper
/// over [`restore_local_backup_from_source`]).
///
/// # Errors
/// Returns [`EngineBackupError::PurgeConflict`] on purge-pin conflict, or
/// another [`EngineBackupError`] leaving both SQLite and `blob_store` rolled back.
pub fn restore_local_backup<S, B, C, K>(
    storage: &mut S,
    blob_store: &mut B,
    crypto: &C,
    rng: &mut dyn RngPort,
    clock: &K,
    archive_bytes: &[u8],
    options: &RestoreLocalBackupOptions<'_>,
) -> Result<RestoreLocalBackupResult, EngineBackupError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let source = SliceBlobSource(archive_bytes);
    restore_local_backup_from_source(
        storage,
        blob_store,
        crypto,
        rng,
        clock,
        &source as &dyn BlobByteSource,
        options,
    )
}
