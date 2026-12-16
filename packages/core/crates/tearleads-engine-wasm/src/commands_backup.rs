//! Synchronous `.tbu` v19 backup export, manifest inspect, verified restore,
//! and blob-write command handlers for `tearleads-engine-wasm`.

use serde_json::{Value, json};
use tearleads_client::backup::header::parse_backup_file_header;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::backup::decoder::inspect_backup_manifest;
use tearleads_engine::backup::pipeline::{export_local_backup, restore_local_backup};
use tearleads_engine::backup::{
    BackupSourceMetadata, ExportLocalBackupOptions, RestoreLocalBackupOptions,
};
use tearleads_engine::blobs::{BlobStorePort, EncryptedBlobStore, PureRustBulkCrypto};
use zeroize::Zeroize as _;

use crate::commands::{opt_str, req_str};
use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostBlobStore, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::session_state::{InstalledBlobEncryption, WasmEngineState};

/// Upper bound on backup archive size accepted or emitted through
/// `tearleads-engine-wasm` (256 MiB).
///
/// Note: archives currently cross the JSON+base64 command envelope in both
/// directions, which expands peak WASM + JS memory to roughly 5× the archive
/// byte length and retains grown WASM linear memory until `dispose()`. Keep
/// browser Dedicated Worker backups well below this hard ceiling until binary
/// chunked streaming lands in Stage 4B-2.
pub(crate) const MAX_BACKUP_ARCHIVE_BYTES: usize = 256 * 1024 * 1024;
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

pub(crate) type HostEncryptedBlobStore<'a, H> =
    EncryptedBlobStore<HostBlobStore<'a, H>, PureRustBulkCrypto, HostRng<'a, H>>;

pub(crate) fn write_blob_with_encryption<H: EngineHostCallbacks>(
    host: &H,
    enc: &InstalledBlobEncryption,
    storage_key: &str,
    bytes: &[u8],
) -> Result<(), (&'static str, String)> {
    if bytes.len() > MAX_BACKUP_ARCHIVE_BYTES {
        return Err((
            "resource_exhausted",
            format!(
                "blob payload ({} bytes) exceeds {MAX_BACKUP_ARCHIVE_BYTES}-byte limit",
                bytes.len()
            ),
        ));
    }
    let mut blobs = enc.open_store(host)?;
    blobs
        .write_blob(storage_key, bytes)
        .map_err(crate::cmd_errors::blob_err)
}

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

pub(crate) fn cmd_write_blob<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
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
    Ok(json!({
        "storageKey": storage_key,
        "byteLength": byte_length,
    }))
}

pub(crate) fn cmd_read_blob<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let storage_key = req_str(params, "storageKey")?;
    let enc = state.resolve_blob_encryption(params)?;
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
    Ok(json!({
        "storageKey": storage_key,
        "dataBase64": data_b64,
    }))
}

pub(crate) fn cmd_delete_blob<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let storage_key = req_str(params, "storageKey")?;
    let enc = state.resolve_blob_encryption(params)?;
    delete_blob_with_encryption(host, &enc, storage_key)?;
    Ok(json!({
        "storageKey": storage_key,
        "deleted": true,
    }))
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
    if password.is_none() && !allow_unencrypted {
        return Err((
            "invalid_params",
            "exportBackup requires a non-empty 'password' unless 'allowUnencrypted' is true"
                .to_owned(),
        ));
    }
    let include_blobs = parse_optional_bool(params, "includeBlobs", true)?;
    let kdf_iterations = parse_optional_kdf_iterations(params)?;
    let database_id = opt_str(params, "databaseId")?.map(str::to_owned);
    let signing_fingerprint = opt_str(params, "signingFingerprint")?.map(str::to_owned);
    let user_agent = opt_str(params, "userAgent")?.map(str::to_owned);

    let mut storage = HostStoragePort::new(host);
    let mut blobs = state.open_encrypted_blob_store(host, params)?;
    let mut rng = HostRng::new(host);
    let crypto = PureRustBulkCrypto;
    let now_iso = format_epoch_ms_iso(host.now_ms());

    let mut exported = export_local_backup(
        &mut storage,
        &mut blobs,
        &crypto,
        &mut rng,
        &ExportLocalBackupOptions {
            password,
            kdf_iterations,
            include_blobs,
            created_at: &now_iso,
            source: BackupSourceMetadata {
                database_id,
                signing_fingerprint,
                user_agent,
            },
        },
    )
    .map_err(crate::cmd_errors::backup_err)?;

    if exported.bytes.len() > MAX_BACKUP_ARCHIVE_BYTES {
        let size = exported.bytes.len();
        exported.bytes.zeroize();
        return Err((
            "backup_error",
            format!("exported backup ({size} bytes) exceeds {MAX_BACKUP_ARCHIVE_BYTES}-byte limit"),
        ));
    }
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
    let crypto = PureRustBulkCrypto;
    let inspected = inspect_backup_manifest(&crypto, &archive_bytes, password);
    archive_bytes.zeroize();
    let (hdr, manifest) = inspected.map_err(crate::cmd_errors::backup_err)?;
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
    let now_ms = host.now_ms();
    let now_iso = format_epoch_ms_iso(now_ms);

    let crypto = PureRustBulkCrypto;
    let hdr = match parse_backup_file_header(&archive_bytes) {
        Ok(parsed) => parsed,
        Err(e) => {
            archive_bytes.zeroize();
            return Err(("backup_error", e.to_string()));
        }
    };
    if !hdr.encrypted && !allow_unencrypted {
        archive_bytes.zeroize();
        return Err((
            "invalid_params",
            "restoreBackup requires 'allowUnencrypted: true' to restore an unencrypted archive"
                .to_owned(),
        ));
    }

    let mut storage = HostStoragePort::new(host);
    let mut blobs = match state.open_encrypted_blob_store(host, params) {
        Ok(store) => store,
        Err(err) => {
            archive_bytes.zeroize();
            return Err(err);
        }
    };
    let clock = FixedClock(now_ms);
    let outcome = restore_local_backup(
        &mut storage,
        &mut blobs,
        &crypto,
        &clock,
        &archive_bytes,
        &RestoreLocalBackupOptions {
            password,
            trust_domain,
            now_iso: &now_iso,
        },
    );
    archive_bytes.zeroize();
    let restored = outcome.map_err(crate::cmd_errors::backup_err)?;

    Ok(json!({
        "tableCount": restored.manifest.summary.table_count,
        "rowCount": restored.manifest.summary.row_count,
        "restoredBlobCount": restored.restored_blob_count,
        "rebuiltFtsTables": restored.rebuilt_fts_tables,
        "signingFingerprint": restored.manifest.source.signing_fingerprint,
    }))
}
