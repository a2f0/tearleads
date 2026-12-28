//! Synchronous `.tbu` v19 backup export, manifest inspect, verified restore,
//! and blob-write command handlers for `tearleads-engine-wasm`.

use tearleads_client::backup::header::{ParsedBackupFileHeader, parse_backup_file_header};
use tearleads_engine::backup::decoder::inspect_backup_manifest;
use tearleads_engine::backup::pipeline::{export_local_backup, restore_local_backup};
use tearleads_engine::backup::{
    BackupManifest, BackupSourceMetadata, ExportLocalBackupOptions, ExportLocalBackupResult,
    RestoreLocalBackupOptions, RestoreLocalBackupResult,
};
use tearleads_engine::blobs::{BlobStorePort, EncryptedBlobStore, PureRustBulkCrypto};
use zeroize::Zeroize as _;

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostBlobStore, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::session_state::InstalledBlobEncryption;

/// Upper bound on single-call backup archive size accepted or emitted through
/// `tearleads-engine-wasm` (256 MiB).
///
/// Sync WASM, native hosts, and `AsyncEngineHost` channels providing
/// `callRawProto` (such as Electrobun's binary loopback bridge) transfer
/// archives and 4 MiB streaming chunks over binary Protobuf
/// (`EngineBackupService`, zero base64); channels without `callRawProto`
/// (currently Capacitor) fall back to JSON+base64. Prefer the chunked
/// streaming RPCs for large browser Dedicated Worker backups so WASM linear
/// memory stays bounded.
pub(crate) const MAX_BACKUP_ARCHIVE_BYTES: usize = 256 * 1024 * 1024;

pub(crate) type HostEncryptedBlobStore<'a, H> =
    EncryptedBlobStore<HostBlobStore<'a, H>, PureRustBulkCrypto, HostRng<'a, H>>;

pub(crate) fn read_blob_with_encryption<H: EngineHostCallbacks>(
    host: &H,
    enc: &InstalledBlobEncryption,
    storage_key: &str,
) -> Result<Option<Vec<u8>>, (&'static str, String)> {
    let mut blobs = enc.open_store(host)?;
    let Some(mut plain) = blobs
        .read_blob(storage_key)
        .map_err(crate::cmd_errors::blob_err)?
    else {
        return Ok(None);
    };
    if plain.len() > MAX_BACKUP_ARCHIVE_BYTES {
        let len = plain.len();
        plain.zeroize();
        return Err((
            "resource_exhausted",
            format!("blob payload ({len} bytes) exceeds {MAX_BACKUP_ARCHIVE_BYTES}-byte limit"),
        ));
    }
    Ok(Some(plain))
}

pub(crate) fn write_blob_with_encryption<H: EngineHostCallbacks>(
    host: &H,
    enc: &InstalledBlobEncryption,
    storage_key: &str,
    bytes: &[u8],
) -> Result<(), (&'static str, String)> {
    if bytes.len() > MAX_BACKUP_ARCHIVE_BYTES {
        let size = bytes.len();
        let message =
            format!("blob payload ({size} bytes) exceeds {MAX_BACKUP_ARCHIVE_BYTES}-byte limit");
        return Err(("resource_exhausted", message));
    }
    enc.open_store(host)?
        .write_blob(storage_key, bytes)
        .map_err(crate::cmd_errors::blob_err)
}

pub(crate) fn delete_blob_with_encryption<H: EngineHostCallbacks>(
    host: &H,
    enc: &InstalledBlobEncryption,
    storage_key: &str,
) -> Result<(), (&'static str, String)> {
    let mut blobs = enc.open_store(host)?;
    blobs
        .delete_blob(storage_key)
        .map_err(crate::cmd_errors::blob_err)
}

pub(crate) struct BackupExportInput<'a> {
    pub(crate) password: Option<&'a str>,
    pub(crate) allow_unencrypted: bool,
    pub(crate) include_blobs: bool,
    pub(crate) kdf_iterations: Option<u32>,
    pub(crate) database_id: Option<String>,
    pub(crate) signing_fingerprint: Option<String>,
    pub(crate) user_agent: Option<String>,
}

impl<'a> BackupExportInput<'a> {
    pub(crate) fn into_options(
        self,
        kdf_iterations: Option<u32>,
        created_at: &'a str,
    ) -> ExportLocalBackupOptions<'a> {
        ExportLocalBackupOptions {
            password: self.password,
            kdf_iterations,
            include_blobs: self.include_blobs,
            created_at,
            source: BackupSourceMetadata {
                database_id: self.database_id,
                signing_fingerprint: self.signing_fingerprint,
                user_agent: self.user_agent,
            },
        }
    }
}

fn validate_archive_bytes(archive_bytes: &[u8]) -> Result<(), (&'static str, String)> {
    if archive_bytes.is_empty() {
        return Err((
            "invalid_params",
            "backup archive must not be empty".to_owned(),
        ));
    }
    if archive_bytes.len() > MAX_BACKUP_ARCHIVE_BYTES {
        return Err((
            "invalid_params",
            format!(
                "backup archive ({} bytes) exceeds {MAX_BACKUP_ARCHIVE_BYTES}-byte limit",
                archive_bytes.len()
            ),
        ));
    }
    Ok(())
}

pub(crate) fn validate_kdf_iterations(
    kdf_iterations: Option<u32>,
) -> Result<Option<u32>, (&'static str, String)> {
    match kdf_iterations {
        None => Ok(None),
        Some(0) => Err((
            "invalid_params",
            "kdfIterations must be a positive 32-bit integer".to_owned(),
        )),
        Some(v) => Ok(Some(v)),
    }
}

pub(crate) fn validate_export_encryption(
    op_name: &str,
    password: Option<&str>,
    allow_unencrypted: bool,
) -> Result<(), (&'static str, String)> {
    if password.is_none() && !allow_unencrypted {
        return Err((
            "invalid_params",
            format!("{op_name} requires a non-empty 'password' unless 'allowUnencrypted' is true"),
        ));
    }
    if password.is_some() && allow_unencrypted {
        return Err((
            "invalid_params",
            format!("{op_name} cannot combine 'password' with 'allowUnencrypted: true'"),
        ));
    }
    Ok(())
}

pub(crate) fn export_backup_core<H: EngineHostCallbacks>(
    host: &H,
    enc: &InstalledBlobEncryption,
    input: BackupExportInput<'_>,
) -> Result<ExportLocalBackupResult, (&'static str, String)> {
    validate_export_encryption("exportBackup", input.password, input.allow_unencrypted)?;
    let kdf_iterations = validate_kdf_iterations(input.kdf_iterations)?;
    let mut storage = HostStoragePort::new(host);
    let mut blobs = enc.open_store(host)?;
    let mut rng = HostRng::new(host);
    let crypto = PureRustBulkCrypto;
    let now_iso = format_epoch_ms_iso(host.now_ms());

    let opts = input.into_options(kdf_iterations, &now_iso);
    let mut exported = export_local_backup(&mut storage, &mut blobs, &crypto, &mut rng, &opts)
        .map_err(crate::cmd_errors::backup_err)?;

    if exported.bytes.len() > MAX_BACKUP_ARCHIVE_BYTES {
        let size = exported.bytes.len();
        exported.bytes.zeroize();
        return Err((
            "backup_error",
            format!("exported backup ({size} bytes) exceeds {MAX_BACKUP_ARCHIVE_BYTES}-byte limit"),
        ));
    }
    Ok(exported)
}

pub(crate) fn inspect_backup_core(
    archive_bytes: &[u8],
    password: Option<&str>,
) -> Result<(ParsedBackupFileHeader, BackupManifest), (&'static str, String)> {
    validate_archive_bytes(archive_bytes)?;
    let crypto = PureRustBulkCrypto;
    inspect_backup_manifest(&crypto, archive_bytes, password).map_err(crate::cmd_errors::backup_err)
}

pub(crate) fn restore_backup_core<H: EngineHostCallbacks>(
    host: &H,
    enc: &InstalledBlobEncryption,
    archive_bytes: &[u8],
    password: Option<&str>,
    allow_unencrypted: bool,
    trust_domain: Option<&str>,
) -> Result<RestoreLocalBackupResult, (&'static str, String)> {
    validate_archive_bytes(archive_bytes)?;
    let hdr =
        parse_backup_file_header(archive_bytes).map_err(|e| ("backup_error", e.to_string()))?;
    if !hdr.encrypted && !allow_unencrypted {
        return Err((
            "invalid_params",
            "restoreBackup requires 'allowUnencrypted: true' to restore an unencrypted archive"
                .to_owned(),
        ));
    }
    let now_ms = host.now_ms();
    let now_iso = format_epoch_ms_iso(now_ms);
    let mut storage = HostStoragePort::new(host);
    let mut blobs = enc.open_store(host)?;
    let clock = FixedClock(now_ms);
    restore_local_backup(
        &mut storage,
        &mut blobs,
        &PureRustBulkCrypto,
        &mut HostRng::new(host),
        &clock,
        archive_bytes,
        &RestoreLocalBackupOptions {
            password,
            trust_domain,
            now_iso: &now_iso,
        },
    )
    .map_err(crate::cmd_errors::backup_err)
}

#[cfg(test)]
pub(crate) use json_cmds::{
    cmd_delete_blob, cmd_export_backup, cmd_inspect_backup, cmd_read_blob, cmd_restore_backup,
    cmd_write_blob, encode_restore_outcome_json, parse_optional_bool,
    parse_optional_kdf_iterations,
};

#[cfg(test)]
mod json_cmds {
    use serde_json::{Value, json};
    use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
    use tearleads_engine::backup::RestoreLocalBackupResult;
    use zeroize::Zeroize as _;

    use super::{
        BackupExportInput, MAX_BACKUP_ARCHIVE_BYTES, delete_blob_with_encryption,
        export_backup_core, inspect_backup_core, read_blob_with_encryption, restore_backup_core,
        write_blob_with_encryption,
    };
    use crate::commands::{opt_str, req_str};
    use crate::host_bridge::EngineHostCallbacks;
    use crate::session_state::{InstalledBlobEncryption, WasmEngineState};

    const MAX_BACKUP_BASE64_LEN: usize = MAX_BACKUP_ARCHIVE_BYTES.div_ceil(3) * 4;

    fn decode_bounded_base64(
        params: &Value,
        field: &str,
        label: &str,
    ) -> Result<Vec<u8>, (&'static str, String)> {
        let encoded = req_str(params, field)?;
        if encoded.len() > MAX_BACKUP_BASE64_LEN {
            return Err((
                "invalid_params",
                format!("{field} exceeds {MAX_BACKUP_ARCHIVE_BYTES}-byte limit"),
            ));
        }
        let bytes = decode_canonical_base64(encoded).ok_or_else(|| {
            (
                "invalid_params",
                format!("{field} must be canonical base64"),
            )
        })?;
        if bytes.len() > MAX_BACKUP_ARCHIVE_BYTES {
            return Err((
                "invalid_params",
                format!(
                    "{label} ({} bytes) exceeds {MAX_BACKUP_ARCHIVE_BYTES}-byte limit",
                    bytes.len()
                ),
            ));
        }
        Ok(bytes)
    }

    pub(crate) fn parse_optional_bool(
        params: &Value,
        field: &str,
        default: bool,
    ) -> Result<bool, (&'static str, String)> {
        let Some(raw) = params.get(field) else {
            return Ok(default);
        };
        raw.as_bool()
            .ok_or_else(|| ("invalid_params", format!("'{field}' must be a boolean")))
    }

    pub(crate) fn parse_optional_kdf_iterations(
        params: &Value,
    ) -> Result<Option<u32>, (&'static str, String)> {
        let Some(raw) = params.get("kdfIterations") else {
            return Ok(None);
        };
        if raw.is_null() {
            return Ok(None);
        }
        let parsed = raw
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&v| v > 0)
            .ok_or_else(|| {
                (
                    "invalid_params",
                    "kdfIterations must be a positive 32-bit integer".to_owned(),
                )
            })?;
        Ok(Some(parsed))
    }

    fn resolve_blob_key_and_enc<'a>(
        state: &WasmEngineState,
        params: &'a Value,
    ) -> Result<(&'a str, InstalledBlobEncryption), (&'static str, String)> {
        Ok((
            req_str(params, "storageKey")?,
            state.resolve_blob_encryption(params)?,
        ))
    }

    pub(crate) fn encode_restore_outcome_json(restored: &RestoreLocalBackupResult) -> Value {
        json!({
            "tableCount": restored.manifest.summary.table_count,
            "rowCount": restored.manifest.summary.row_count,
            "restoredBlobCount": restored.restored_blob_count,
            "rebuiltFtsTables": restored.rebuilt_fts_tables,
            "droppedMoveCount": restored.dropped_move_count,
            "droppedFileCount": restored.dropped_file_count,
            "signingFingerprint": restored.manifest.source.signing_fingerprint,
        })
    }

    pub(crate) fn cmd_write_blob<H: EngineHostCallbacks>(
        host: &H,
        state: &mut WasmEngineState,
        params: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let storage_key = req_str(params, "storageKey")?;
        let mut bytes = decode_bounded_base64(params, "dataBase64", "blob payload")?;
        let byte_length = bytes.len();
        let res = state
            .resolve_blob_encryption(params)
            .and_then(|enc| write_blob_with_encryption(host, &enc, storage_key, &bytes));
        bytes.zeroize();
        res?;
        Ok(json!({ "storageKey": storage_key, "byteLength": byte_length }))
    }

    pub(crate) fn cmd_read_blob<H: EngineHostCallbacks>(
        host: &H,
        state: &WasmEngineState,
        params: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let (storage_key, enc) = resolve_blob_key_and_enc(state, params)?;
        let maybe_bytes =
            read_blob_with_encryption(host, &enc, storage_key).map_err(|(tag, msg)| {
                (
                    if tag == "resource_exhausted" {
                        "blob_error"
                    } else {
                        tag
                    },
                    msg,
                )
            })?;
        let data_b64 = maybe_bytes.map(|mut plain| {
            let encoded = encode_canonical_base64(&plain);
            plain.zeroize();
            encoded
        });
        Ok(json!({ "storageKey": storage_key, "dataBase64": data_b64 }))
    }

    pub(crate) fn cmd_delete_blob<H: EngineHostCallbacks>(
        host: &H,
        state: &WasmEngineState,
        params: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let (storage_key, enc) = resolve_blob_key_and_enc(state, params)?;
        delete_blob_with_encryption(host, &enc, storage_key)?;
        Ok(json!({ "storageKey": storage_key, "deleted": true }))
    }

    pub(crate) fn cmd_export_backup<H: EngineHostCallbacks>(
        host: &H,
        state: &WasmEngineState,
        params: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let password = match params.get("password") {
            None => None,
            Some(raw) => match raw.as_str() {
                Some(s) if !s.is_empty() => Some(s),
                _ => {
                    return Err(crate::cmd_errors::err_msg(
                        "invalid_params",
                        "exportBackup 'password' must be a non-empty string",
                    ));
                }
            },
        };
        let allow_unencrypted = parse_optional_bool(params, "allowUnencrypted", false)?;
        let include_blobs = parse_optional_bool(params, "includeBlobs", true)?;
        let kdf_iterations = parse_optional_kdf_iterations(params)?;
        let database_id = opt_str(params, "databaseId")?.map(str::to_owned);
        let signing_fingerprint = opt_str(params, "signingFingerprint")?.map(str::to_owned);
        let user_agent = opt_str(params, "userAgent")?.map(str::to_owned);
        let enc = state.resolve_blob_encryption(params)?;

        let mut exported = export_backup_core(
            host,
            &enc,
            BackupExportInput {
                password,
                allow_unencrypted,
                include_blobs,
                kdf_iterations,
                database_id,
                signing_fingerprint,
                user_agent,
            },
        )?;
        let archive_b64 = encode_canonical_base64(&exported.bytes);
        exported.bytes.zeroize();

        Ok(json!({
            "fileName": exported.file_name,
            "archiveBase64": archive_b64,
            "tableCount": exported.manifest.summary.table_count,
            "rowCount": exported.manifest.summary.row_count,
            "blobCount": exported.manifest.summary.blob_count,
            "blobBytes": exported.manifest.summary.blob_bytes,
        }))
    }

    pub(crate) fn cmd_inspect_backup(params: &Value) -> Result<Value, (&'static str, String)> {
        let mut archive_bytes = decode_bounded_base64(params, "archiveBase64", "backup archive")?;
        let password = opt_str(params, "password")?;
        let inspected = inspect_backup_core(&archive_bytes, password);
        archive_bytes.zeroize();
        let (hdr, manifest) = inspected?;
        Ok(json!({
            "format": manifest.format,
            "version": manifest.version,
            "encrypted": hdr.encrypted,
            "createdAt": manifest.created_at,
            "signingFingerprint": manifest.source.signing_fingerprint,
            "tableCount": manifest.summary.table_count,
            "rowCount": manifest.summary.row_count,
            "blobCount": manifest.summary.blob_count,
            "blobBytes": manifest.summary.blob_bytes,
        }))
    }

    pub(crate) fn cmd_restore_backup<H: EngineHostCallbacks>(
        host: &H,
        state: &WasmEngineState,
        params: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let mut archive_bytes = decode_bounded_base64(params, "archiveBase64", "backup archive")?;
        let password = opt_str(params, "password")?;
        let allow_unencrypted = parse_optional_bool(params, "allowUnencrypted", false)?;
        let trust_domain = opt_str(params, "trustDomain")?;
        let outcome = state.resolve_blob_encryption(params).and_then(|enc| {
            restore_backup_core(
                host,
                &enc,
                &archive_bytes,
                password,
                allow_unencrypted,
                trust_domain,
            )
        });
        archive_bytes.zeroize();
        let restored = outcome?;
        Ok(encode_restore_outcome_json(&restored))
    }
}
