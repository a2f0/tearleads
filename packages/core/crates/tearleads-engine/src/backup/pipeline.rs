//! End-to-end `.tbu` v19 local backup export and verified restore pipelines
//! uniting [`super::codec`], [`super::decoder`], [`super::database`],
//! [`crate::blobs::BlobStorePort`], and `tearleads_client::repos::incidents`.

use std::collections::BTreeMap;

use tearleads_client::backup::{BackupError, DocumentPurgeConflict};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, RngPort, SqlQuery, StoragePort};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};

use crate::blobs::BlobStorePort;

use super::codec::{create_backup_file_name, encode_backup_archive};
use super::database::{
    preflight_security_anchors, read_backup_database, restore_backup_database,
    validate_backup_schema,
};
use super::decoder::decode_backup_archive;
use super::{
    BackupArchiveBlob, BackupPurgeConflictReport, EngineBackupError, ExportLocalBackupOptions,
    ExportLocalBackupResult, IncidentRecordingOutcome, RestoreLocalBackupOptions,
    RestoreLocalBackupResult,
};

/// Exports a live SQLite database (excluding device-local and virtual/FTS5
/// tables) plus referenced attachment blobs into an optionally password-encrypted
/// `.tbu` v19 archive.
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
    let _ = storage.exec(&SqlQuery {
        sql: "BEGIN IMMEDIATE".to_owned(),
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

    let mut blobs = Vec::new();
    let mut missing_keys = Vec::new();
    if options.include_blobs {
        for key in storage_keys {
            match blob_store.read_blob(&key)? {
                Some(bytes) => blobs.push(BackupArchiveBlob {
                    storage_key: key,
                    bytes,
                }),
                None => missing_keys.push(key),
            }
        }
    } else {
        missing_keys = storage_keys;
    }

    let (manifest, bytes) = encode_backup_archive(
        crypto,
        rng,
        &tables,
        &indexes,
        &blobs,
        &missing_keys,
        options.source.clone(),
        options.created_at,
        options.password,
        options.kdf_iterations,
    )?;
    let file_name = create_backup_file_name(&manifest);
    Ok(ExportLocalBackupResult {
        file_name,
        manifest,
        bytes,
    })
}

struct BlobUndoEntry {
    storage_key: String,
    previous_bytes: Option<Vec<u8>>,
}

fn rollback_blob_writes<B: BlobStorePort + ?Sized>(
    blob_store: &mut B,
    undo: &[BlobUndoEntry],
) -> Vec<String> {
    let mut errors = Vec::new();
    for entry in undo.iter().rev() {
        let res = match &entry.previous_bytes {
            Some(bytes) => blob_store.write_blob(&entry.storage_key, bytes),
            None => blob_store.delete_blob(&entry.storage_key),
        };
        if let Err(err) = res {
            errors.push(format!("{}: {err}", entry.storage_key));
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
    let mut evidence = BTreeMap::new();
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

/// Authenticates and validates a `.tbu` v19 archive, preflights all 7 monotonic
/// security anchors before touching storage, writes restored attachment blobs
/// (rolling them back on any failure), atomically restores SQLite + migrates
/// schema + reconciles purged documents + rebuilds all FTS5 virtual tables, and
/// records a `security_incidents` entry if a `document_purge_checkpoints`
/// conflict stops the restore.
///
/// # Errors
/// Returns [`EngineBackupError::PurgeConflict`] on purge-pin conflict (after
/// recording the security incident), or another [`EngineBackupError`] variant
/// leaving both SQLite and `blob_store` rolled back.
#[allow(clippy::cast_precision_loss)]
pub fn restore_local_backup<S, B, C, K>(
    storage: &mut S,
    blob_store: &mut B,
    crypto: &C,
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
    let decoded = decode_backup_archive(crypto, archive_bytes, options.password)?;
    validate_backup_schema(&decoded.tables, &decoded.indexes)?;
    let now_ms = clock.now_ms();

    if let Err(err) = preflight_security_anchors(storage, &decoded.tables, now_ms as f64) {
        if let EngineBackupError::Validation(BackupError::PurgeConflict(conflict)) = err {
            let incident_recording = record_purge_conflict_incident(
                storage,
                &conflict,
                options.trust_domain,
                options.now_iso,
            );
            return Err(EngineBackupError::PurgeConflict(Box::new(
                BackupPurgeConflictReport {
                    conflict: *conflict,
                    incident_recording,
                    blob_rollback_errors: Vec::new(),
                },
            )));
        }
        return Err(err);
    }

    let mut undo = Vec::with_capacity(decoded.blobs.len());
    let restore_outcome: Result<usize, EngineBackupError> = (|| {
        for blob in &decoded.blobs {
            let previous_bytes = blob_store.read_blob(&blob.storage_key)?;
            undo.push(BlobUndoEntry {
                storage_key: blob.storage_key.clone(),
                previous_bytes,
            });
            blob_store.write_blob(&blob.storage_key, &blob.bytes)?;
        }
        restore_backup_database(
            storage,
            &decoded.tables,
            &decoded.indexes,
            now_ms,
            options.now_iso,
        )
    })();

    match restore_outcome {
        Ok(rebuilt_fts_tables) => Ok(RestoreLocalBackupResult {
            manifest: decoded.manifest,
            restored_blob_count: decoded.blobs.len(),
            rebuilt_fts_tables,
        }),
        Err(err) => {
            let blob_rollback_errors = rollback_blob_writes(blob_store, &undo);
            if let EngineBackupError::Validation(BackupError::PurgeConflict(conflict)) = err {
                let incident_recording = record_purge_conflict_incident(
                    storage,
                    &conflict,
                    options.trust_domain,
                    options.now_iso,
                );
                return Err(EngineBackupError::PurgeConflict(Box::new(
                    BackupPurgeConflictReport {
                        conflict: *conflict,
                        incident_recording,
                        blob_rollback_errors,
                    },
                )));
            }
            if !blob_rollback_errors.is_empty() {
                return Err(EngineBackupError::InvalidArchive(format!(
                    "{err}; blob rollback also failed: {}",
                    blob_rollback_errors.join("; ")
                )));
            }
            Err(err)
        }
    }
}
