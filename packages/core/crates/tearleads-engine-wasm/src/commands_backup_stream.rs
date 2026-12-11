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
    BackupStreamSession, ExportBackupSession, MAX_STREAM_CHUNK_BASE64_LEN, MAX_STREAM_CHUNK_BYTES,
    MAX_STREAM_TOTAL_BYTES, MAX_STREAM_TOTAL_CHUNKS, RestoreBackupSession, StagedExportSink,
    StagedRestoreByteSource, StagedRestoreChunk, cleanup_session_chunks, export_chunk_key,
    parse_chunk_size, parse_optional_chunk_index, restore_chunk_key,
};
use crate::commands::{opt_str, req_str};
use crate::commands_backup::{parse_optional_bool, parse_optional_kdf_iterations};
use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::session_state::WasmEngineState;

fn invalid(msg: impl Into<String>) -> (&'static str, String) {
    ("invalid_params", msg.into())
}

fn missing_session(kind: &str, id: &str) -> (&'static str, String) {
    (
        "backup_session_not_found",
        format!("no active backup {kind} session '{id}'"),
    )
}

pub(crate) fn cmd_begin_backup_export<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let password = opt_str(params, "password")?;
    let allow_unencrypted = parse_optional_bool(params, "allowUnencrypted", false)?;
    if password.is_none() && !allow_unencrypted {
        return Err(invalid(
            "beginBackupExport requires a non-empty 'password' unless 'allowUnencrypted' is true",
        ));
    }
    if password.is_some() && allow_unencrypted {
        return Err(invalid(
            "beginBackupExport cannot combine 'password' with 'allowUnencrypted: true'",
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

    let other_sessions = state.backup_sessions.snapshot_index_entries();
    let mut sink = StagedExportSink::new(
        host,
        session_id.clone(),
        chunk_size,
        other_sessions,
        staging_store,
    );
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
    state.backup_sessions.sync_staging_index(host);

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
        return Err(missing_session("export", session_id));
    };
    let retry_prev = expected_idx
        .is_some_and(|req| sess.next_chunk_index > 0 && req == sess.next_chunk_index - 1);
    if let Some(req_idx) = expected_idx
        && !retry_prev
        && req_idx != sess.next_chunk_index
    {
        return Err(invalid(format!(
            "expected chunkIndex {}, got {req_idx}",
            sess.next_chunk_index
        )));
    }
    if !retry_prev && sess.next_chunk_index >= sess.chunk_count {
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

    let idx = if retry_prev {
        sess.next_chunk_index - 1
    } else {
        sess.next_chunk_index
    };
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
    if !retry_prev && idx > 0 {
        let _ = store.delete_blob(&export_chunk_key(session_id, idx - 1));
    }
    let byte_length = bytes.len();
    let encoded = encode_canonical_base64(&bytes);
    bytes.zeroize();

    if !retry_prev {
        sess.next_chunk_index += 1;
        sess.bytes_read = sess
            .bytes_read
            .saturating_add(u64::try_from(byte_length).unwrap_or(0));
    }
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
    state.backup_sessions.sync_staging_index(host);
    let BackupStreamSession::Export(exp) = session else {
        return Err(missing_session("export", session_id));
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
        Some(raw) => {
            let n = raw.as_u64().filter(|&n| n > 0).ok_or_else(|| {
                (
                    "invalid_params",
                    "'totalBytes' must be a positive integer".to_owned(),
                )
            })?;
            if n > MAX_STREAM_TOTAL_BYTES {
                return Err((
                    "invalid_params",
                    format!("totalBytes ({n}) exceeds {MAX_STREAM_TOTAL_BYTES}-byte restore cap"),
                ));
            }
            Some(n)
        }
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
    state.backup_sessions.sync_staging_index(host);
    Ok(json!({ "sessionId": session_id }))
}

fn decode_restore_chunk_bytes(encoded: &str) -> Result<Zeroizing<Vec<u8>>, (&'static str, String)> {
    if encoded.len() > MAX_STREAM_CHUNK_BASE64_LEN {
        return Err(invalid(format!(
            "dataBase64 exceeds {MAX_STREAM_CHUNK_BYTES}-byte chunk limit"
        )));
    }
    let bytes = Zeroizing::new(
        decode_canonical_base64(encoded)
            .ok_or_else(|| invalid("dataBase64 must be canonical base64"))?,
    );
    if bytes.is_empty() || bytes.len() > MAX_STREAM_CHUNK_BYTES {
        return Err(invalid(format!(
            "backup restore chunk must be 1..={MAX_STREAM_CHUNK_BYTES} bytes"
        )));
    }
    Ok(bytes)
}

fn verify_retry_restore_chunk<H: EngineHostCallbacks>(
    host: &H,
    session_id: &str,
    sess: &RestoreBackupSession,
    prev_idx: usize,
    bytes: &[u8],
) -> Result<Value, (&'static str, String)> {
    let mut store = sess.blob_encryption.open_store(host)?;
    let staged = store
        .read_blob(&restore_chunk_key(session_id, prev_idx))
        .map_err(|e| ("blob_error", e.to_string()))?;
    if staged.as_deref() != Some(bytes) {
        return Err(invalid(format!(
            "retry of chunkIndex {prev_idx} does not match previously staged bytes"
        )));
    }
    Ok(json!({
        "sessionId": session_id,
        "chunkIndex": prev_idx,
        "byteLength": bytes.len(),
        "totalBytesReceived": sess.total_bytes_received,
    }))
}

pub(crate) fn cmd_append_backup_restore_chunk<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let session_id = req_str(params, "sessionId")?;
    let bytes = decode_restore_chunk_bytes(req_str(params, "dataBase64")?)?;
    let expected_idx = parse_optional_chunk_index(params)?;
    let Some(BackupStreamSession::Restore(sess)) = state.backup_sessions.sessions.get(session_id)
    else {
        return Err(missing_session("restore", session_id));
    };
    let next_idx = sess.chunks.len();
    if expected_idx.is_some_and(|req| next_idx > 0 && req == next_idx - 1) {
        return verify_retry_restore_chunk(host, session_id, sess, next_idx - 1, &bytes);
    }
    if let Some(req_idx) = expected_idx
        && req_idx != next_idx
    {
        return Err(invalid(format!(
            "expected chunkIndex {next_idx}, got {req_idx}"
        )));
    }
    if next_idx >= MAX_STREAM_TOTAL_CHUNKS {
        return Err(invalid(format!(
            "backup restore exceeded maximum of {MAX_STREAM_TOTAL_CHUNKS} chunks"
        )));
    }
    let chunk_len = bytes.len();
    let chunk_len_u64 = u64::try_from(chunk_len).unwrap_or(0);
    let next_total = sess
        .total_bytes_received
        .checked_add(chunk_len_u64)
        .ok_or_else(|| invalid("backup restore size overflow"))?;
    if next_total > MAX_STREAM_TOTAL_BYTES {
        return Err(invalid(format!(
            "received bytes ({next_total}) exceed {MAX_STREAM_TOTAL_BYTES}-byte restore cap"
        )));
    }
    if let Some(expected) = sess.expected_total_bytes
        && next_total > expected
    {
        return Err(invalid(format!(
            "received bytes ({next_total}) exceed declared totalBytes ({expected})"
        )));
    }

    let mut store = sess.blob_encryption.open_store(host)?;
    let start_offset = sess.total_bytes_received;
    state
        .backup_sessions
        .record_staging_ahead(host, session_id, "restore", next_idx + 1);
    store
        .write_blob(&restore_chunk_key(session_id, next_idx), &bytes)
        .map_err(|e| ("blob_error", e.to_string()))?;
    drop(bytes);

    if let Some(BackupStreamSession::Restore(sess)) =
        state.backup_sessions.sessions.get_mut(session_id)
    {
        sess.chunks.push(StagedRestoreChunk {
            start_offset,
            byte_length: chunk_len,
        });
        sess.total_bytes_received = next_total;
    }
    state.backup_sessions.sync_staging_index(host);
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
    state.backup_sessions.sync_staging_index(host);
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
        state.backup_sessions.sync_staging_index(host);
        true
    } else {
        false
    };
    Ok(json!({
        "sessionId": session_id,
        "aborted": aborted,
    }))
}
