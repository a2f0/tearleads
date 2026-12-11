//! Stateful chunked streaming `.tbu` v19 backup export and restore command
//! handlers (`beginBackupExport`, `readBackupExportChunk`, `finishBackupExport`,
//! `beginBackupRestore`, `appendBackupRestoreChunk`, `finishBackupRestore`,
//! `abortBackupSession`).

use serde_json::{Value, json};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::backup::decoder::read_backup_file_header_from_source;
use tearleads_engine::backup::pipeline::{
    export_local_backup_to_sink, restore_local_backup_from_source,
};
use tearleads_engine::backup::{
    BackupByteSink, BackupSourceMetadata, ExportLocalBackupOptions, RestoreLocalBackupOptions,
};
use tearleads_engine::blobs::{BlobByteSource, BlobStorePort, PureRustBulkCrypto};
use zeroize::{Zeroize as _, Zeroizing};

use crate::backup_stream_store::{
    BackupStreamSession, DEFAULT_STREAM_CHUNK_BYTES, ExportBackupSession,
    MAX_STREAM_CHUNK_BASE64_LEN, MAX_STREAM_CHUNK_BYTES, MAX_STREAM_TOTAL_CHUNKS,
    MIN_STREAM_CHUNK_BYTES, RestoreBackupSession, StagedExportSink, StagedRestoreByteSource,
    StagedRestoreChunk, cleanup_session_chunks, export_chunk_key, restore_chunk_key,
};
use crate::commands::{opt_str, req_str};
use crate::commands_backup::{parse_optional_bool, parse_optional_kdf_iterations};
use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::session_state::WasmEngineState;

fn parse_chunk_size(params: &Value) -> Result<usize, (&'static str, String)> {
    match params.get("chunkSizeBytes") {
        None | Some(Value::Null) => Ok(DEFAULT_STREAM_CHUNK_BYTES),
        Some(raw) => {
            let n = raw.as_u64().ok_or_else(|| {
                (
                    "invalid_params",
                    "'chunkSizeBytes' must be a positive integer".to_owned(),
                )
            })?;
            let val = usize::try_from(n)
                .ok()
                .filter(|v| (MIN_STREAM_CHUNK_BYTES..=MAX_STREAM_CHUNK_BYTES).contains(v));
            val.ok_or_else(|| {
                (
                    "invalid_params",
                    format!(
                        "'chunkSizeBytes' must be in {MIN_STREAM_CHUNK_BYTES}..={MAX_STREAM_CHUNK_BYTES}"
                    ),
                )
            })
        }
    }
}

fn parse_optional_chunk_index(params: &Value) -> Result<Option<usize>, (&'static str, String)> {
    match params.get("chunkIndex") {
        None | Some(Value::Null) => Ok(None),
        Some(raw) => {
            let n = raw.as_u64().ok_or_else(|| {
                (
                    "invalid_params",
                    "'chunkIndex' must be a non-negative integer".to_owned(),
                )
            })?;
            Ok(Some(usize::try_from(n).map_err(|_| {
                ("invalid_params", "'chunkIndex' out of range".to_owned())
            })?))
        }
    }
}

pub(crate) fn cmd_begin_backup_export<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let password = match params.get("password") {
        None | Some(Value::Null) => None,
        Some(raw) => match raw.as_str() {
            Some(s) if !s.is_empty() => Some(s),
            _ => {
                return Err((
                    "invalid_params",
                    "beginBackupExport 'password' must be a non-empty string".to_owned(),
                ));
            }
        },
    };
    let allow_unencrypted = parse_optional_bool(params, "allowUnencrypted", false)?;
    if password.is_none() && !allow_unencrypted {
        return Err((
            "invalid_params",
            "beginBackupExport requires a non-empty 'password' unless 'allowUnencrypted' is true"
                .to_owned(),
        ));
    }
    let include_blobs = parse_optional_bool(params, "includeBlobs", true)?;
    let kdf_iterations = parse_optional_kdf_iterations(params)?;
    let chunk_size = parse_chunk_size(params)?;
    let database_id = opt_str(params, "databaseId")?.map(str::to_owned);
    let signing_fingerprint = opt_str(params, "signingFingerprint")?.map(str::to_owned);
    let user_agent = opt_str(params, "userAgent")?.map(str::to_owned);

    let blob_encryption = state.resolve_blob_encryption(params)?;
    let session_id = state.backup_sessions.alloc_session_id(host)?;
    let mut storage = HostStoragePort::new(host);
    let mut blobs = blob_encryption.open_store(host)?;
    let staging_store = blob_encryption.open_store(host)?;
    let mut rng = HostRng::new(host);
    let crypto = PureRustBulkCrypto;
    let now_iso = format_epoch_ms_iso(host.now_ms());

    let mut sink = StagedExportSink::new(session_id.clone(), chunk_size, staging_store);
    let exported = export_local_backup_to_sink(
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
        &mut sink as &mut dyn BackupByteSink,
    )
    .and_then(|res| {
        sink.flush_buffer()?;
        Ok(res)
    });

    let streamed = match exported {
        Ok(res) => res,
        Err(err) => {
            sink.cleanup_staged();
            return Err(("backup_error", err.to_string()));
        }
    };
    let chunk_count = sink.chunk_count;
    drop(sink);

    state.backup_sessions.sessions.insert(
        session_id.clone(),
        BackupStreamSession::Export(ExportBackupSession {
            file_name: streamed.file_name.clone(),
            total_bytes: streamed.bytes_written,
            chunk_count,
            next_chunk_index: 0,
            bytes_read: 0,
            blob_encryption,
        }),
    );

    Ok(json!({
        "sessionId": session_id,
        "fileName": streamed.file_name,
        "totalBytes": streamed.bytes_written,
        "chunkSizeBytes": chunk_size,
        "chunkCount": chunk_count,
        "tableCount": streamed.manifest.summary.table_count,
        "rowCount": streamed.manifest.summary.row_count,
        "blobCount": streamed.manifest.summary.blob_count,
        "blobBytes": streamed.manifest.summary.blob_bytes,
    }))
}

pub(crate) fn cmd_read_backup_export_chunk<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let session_id = req_str(params, "sessionId")?;
    let expected_idx = parse_optional_chunk_index(params)?;
    let Some(BackupStreamSession::Export(sess)) =
        state.backup_sessions.sessions.get_mut(session_id)
    else {
        return Err((
            "backup_session_not_found",
            format!("no active backup export session '{session_id}'"),
        ));
    };
    if let Some(req_idx) = expected_idx
        && req_idx != sess.next_chunk_index
    {
        return Err((
            "invalid_params",
            format!(
                "expected chunkIndex {}, got {req_idx}",
                sess.next_chunk_index
            ),
        ));
    }
    if sess.next_chunk_index >= sess.chunk_count {
        return Ok(json!({
            "sessionId": session_id,
            "chunkIndex": sess.next_chunk_index,
            "dataBase64": "",
            "byteLength": 0,
            "bytesRead": sess.bytes_read,
            "totalBytes": sess.total_bytes,
            "done": true,
        }));
    }

    let idx = sess.next_chunk_index;
    let key = export_chunk_key(session_id, idx);
    let mut store = sess.blob_encryption.open_store(host)?;
    let Some(mut bytes) = store
        .read_blob(&key)
        .map_err(|e| ("blob_error", e.to_string()))?
    else {
        return Err((
            "backup_error",
            format!("staged backup export chunk {idx} is missing"),
        ));
    };
    let _ = store.delete_blob(&key);
    let byte_length = bytes.len();
    let encoded = encode_canonical_base64(&bytes);
    bytes.zeroize();

    sess.next_chunk_index += 1;
    sess.bytes_read = sess
        .bytes_read
        .saturating_add(u64::try_from(byte_length).unwrap_or(0));
    Ok(json!({
        "sessionId": session_id,
        "chunkIndex": idx,
        "dataBase64": encoded,
        "byteLength": byte_length,
        "bytesRead": sess.bytes_read,
        "totalBytes": sess.total_bytes,
        "done": sess.next_chunk_index >= sess.chunk_count,
    }))
}

pub(crate) fn cmd_finish_backup_export<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let session_id = req_str(params, "sessionId")?;
    let session = state.backup_sessions.take_export(session_id)?;
    cleanup_session_chunks(host, session_id, &session);
    let BackupStreamSession::Export(exp) = session else {
        return Err((
            "backup_session_not_found",
            format!("no active backup export session '{session_id}'"),
        ));
    };
    Ok(json!({
        "sessionId": session_id,
        "fileName": exp.file_name,
        "totalBytes": exp.total_bytes,
        "bytesRead": exp.bytes_read,
        "completed": exp.next_chunk_index >= exp.chunk_count,
    }))
}

pub(crate) fn cmd_begin_backup_restore<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let password = opt_str(params, "password")?.map(|s| Zeroizing::new(s.to_owned()));
    let allow_unencrypted = parse_optional_bool(params, "allowUnencrypted", false)?;
    let trust_domain = opt_str(params, "trustDomain")?.map(str::to_owned);
    let expected_total_bytes = match params.get("totalBytes") {
        None | Some(Value::Null) => None,
        Some(raw) => Some(raw.as_u64().filter(|&n| n > 0).ok_or_else(|| {
            (
                "invalid_params",
                "'totalBytes' must be a positive integer".to_owned(),
            )
        })?),
    };
    let blob_encryption = state.resolve_blob_encryption(params)?;
    let session_id = state.backup_sessions.alloc_session_id(host)?;
    state.backup_sessions.sessions.insert(
        session_id.clone(),
        BackupStreamSession::Restore(RestoreBackupSession {
            password,
            allow_unencrypted,
            trust_domain,
            expected_total_bytes,
            chunks: Vec::new(),
            total_bytes_received: 0,
            blob_encryption,
        }),
    );
    Ok(json!({ "sessionId": session_id }))
}

pub(crate) fn cmd_append_backup_restore_chunk<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let session_id = req_str(params, "sessionId")?;
    let encoded = req_str(params, "dataBase64")?;
    if encoded.len() > MAX_STREAM_CHUNK_BASE64_LEN {
        return Err((
            "invalid_params",
            format!("dataBase64 exceeds {MAX_STREAM_CHUNK_BYTES}-byte chunk limit"),
        ));
    }
    let expected_idx = parse_optional_chunk_index(params)?;
    let Some(BackupStreamSession::Restore(sess)) =
        state.backup_sessions.sessions.get_mut(session_id)
    else {
        return Err((
            "backup_session_not_found",
            format!("no active backup restore session '{session_id}'"),
        ));
    };
    let next_idx = sess.chunks.len();
    if let Some(req_idx) = expected_idx
        && req_idx != next_idx
    {
        return Err((
            "invalid_params",
            format!("expected chunkIndex {next_idx}, got {req_idx}"),
        ));
    }
    if next_idx >= MAX_STREAM_TOTAL_CHUNKS {
        return Err((
            "invalid_params",
            format!("backup restore exceeded maximum of {MAX_STREAM_TOTAL_CHUNKS} chunks"),
        ));
    }
    let mut bytes = decode_canonical_base64(encoded).ok_or_else(|| {
        (
            "invalid_params",
            "dataBase64 must be canonical base64".to_owned(),
        )
    })?;
    if bytes.is_empty() || bytes.len() > MAX_STREAM_CHUNK_BYTES {
        bytes.zeroize();
        return Err((
            "invalid_params",
            format!("backup restore chunk must be 1..={MAX_STREAM_CHUNK_BYTES} bytes"),
        ));
    }
    let chunk_len = bytes.len();
    let chunk_len_u64 = u64::try_from(chunk_len).unwrap_or(0);
    let next_total = sess
        .total_bytes_received
        .checked_add(chunk_len_u64)
        .ok_or_else(|| {
            bytes.zeroize();
            ("invalid_params", "backup restore size overflow".to_owned())
        })?;
    if let Some(expected) = sess.expected_total_bytes
        && next_total > expected
    {
        bytes.zeroize();
        return Err((
            "invalid_params",
            format!("received bytes ({next_total}) exceed declared totalBytes ({expected})"),
        ));
    }

    let key = restore_chunk_key(session_id, next_idx);
    let mut store = sess.blob_encryption.open_store(host)?;
    let write_res = store.write_blob(&key, &bytes);
    bytes.zeroize();
    write_res.map_err(|e| ("blob_error", e.to_string()))?;

    let start_offset = sess.total_bytes_received;
    sess.chunks.push(StagedRestoreChunk {
        start_offset,
        byte_length: chunk_len,
    });
    sess.total_bytes_received = next_total;

    Ok(json!({
        "sessionId": session_id,
        "chunkIndex": next_idx,
        "byteLength": chunk_len,
        "totalBytesReceived": next_total,
    }))
}

pub(crate) fn cmd_finish_backup_restore<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let session_id = req_str(params, "sessionId")?;
    let session = state.backup_sessions.take_restore(session_id)?;

    let outcome = (|| -> Result<Value, (&'static str, String)> {
        let BackupStreamSession::Restore(ref res) = session else {
            return Err((
                "backup_session_not_found",
                format!("no active backup restore session '{session_id}'"),
            ));
        };
        if res.total_bytes_received == 0 {
            return Err((
                "invalid_params",
                "backup restore session received zero bytes".to_owned(),
            ));
        }
        if let Some(expected) = res.expected_total_bytes
            && res.total_bytes_received != expected
        {
            return Err((
                "invalid_params",
                format!(
                    "received bytes ({}) do not match declared totalBytes ({expected})",
                    res.total_bytes_received
                ),
            ));
        }

        let source = StagedRestoreByteSource::new(
            host,
            session_id,
            &res.blob_encryption,
            &res.chunks,
            res.total_bytes_received,
        );
        let dyn_source: &dyn BlobByteSource = &source;
        let hdr = read_backup_file_header_from_source(dyn_source)
            .map_err(|e| ("backup_error", e.to_string()))?;
        if !hdr.encrypted && !res.allow_unencrypted {
            return Err((
                "invalid_params",
                "finishBackupRestore requires 'allowUnencrypted: true' to restore an unencrypted archive"
                    .to_owned(),
            ));
        }
        let now_ms = host.now_ms();
        let now_iso = format_epoch_ms_iso(now_ms);
        let mut storage = HostStoragePort::new(host);
        let mut blobs = res.blob_encryption.open_store(host)?;
        let crypto = PureRustBulkCrypto;
        let clock = FixedClock(now_ms);
        let restored = restore_local_backup_from_source(
            &mut storage,
            &mut blobs,
            &crypto,
            &clock,
            dyn_source,
            &RestoreLocalBackupOptions {
                password: res.password.as_deref().map(String::as_str),
                trust_domain: res.trust_domain.as_deref(),
                now_iso: &now_iso,
            },
        )
        .map_err(|e| ("backup_error", e.to_string()))?;

        Ok(json!({
            "tableCount": restored.manifest.summary.table_count,
            "rowCount": restored.manifest.summary.row_count,
            "restoredBlobCount": restored.restored_blob_count,
            "rebuiltFtsTables": restored.rebuilt_fts_tables,
            "signingFingerprint": restored.manifest.source.signing_fingerprint,
        }))
    })();

    cleanup_session_chunks(host, session_id, &session);
    outcome
}

pub(crate) fn cmd_abort_backup_session<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let session_id = req_str(params, "sessionId")?;
    let aborted = if let Some(session) = state.backup_sessions.sessions.remove(session_id) {
        cleanup_session_chunks(host, session_id, &session);
        true
    } else {
        false
    };
    Ok(json!({
        "sessionId": session_id,
        "aborted": aborted,
    }))
}
