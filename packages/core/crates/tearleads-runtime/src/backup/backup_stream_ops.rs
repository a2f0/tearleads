//! Core typed chunked streaming `.tbu` v19 backup export and restore operations
//! shared by both JSON (`commands_backup_stream.rs`) and Protobuf (`proto_backup.rs`).

use tearleads_engine::backup::decoder::read_backup_file_header_from_source;
use tearleads_engine::backup::pipeline::{
    export_local_backup_to_sink, restore_local_backup_from_source,
};
use tearleads_engine::backup::{
    BackupByteSink, RestoreLocalBackupOptions, RestoreLocalBackupResult,
};
use tearleads_engine::blobs::{BlobByteSource, BlobStorePort, PureRustBulkCrypto};
use zeroize::Zeroizing;

use crate::backup::backup_stream_store::{
    BackupStreamSession, DEFAULT_STREAM_CHUNK_BYTES, ExportBackupSession, MAX_STREAM_CHUNK_BYTES,
    MAX_STREAM_TOTAL_BYTES, MAX_STREAM_TOTAL_CHUNKS, MIN_STREAM_CHUNK_BYTES, RestoreBackupSession,
    StagedExportSink, StagedRestoreByteSource, StagedRestoreChunk, cleanup_session_chunks,
    export_chunk_key, restore_chunk_key,
};
use crate::backup::commands_backup::{
    BackupExportInput, validate_export_encryption, validate_kdf_iterations,
};
use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::session_state::{InstalledBlobEncryption, WasmEngineState};

pub(crate) fn invalid(msg: impl Into<String>) -> (&'static str, String) {
    ("invalid_params", msg.into())
}

pub(crate) fn validate_chunk_size(raw: Option<u64>) -> Result<usize, (&'static str, String)> {
    let Some(n) = raw else {
        return Ok(DEFAULT_STREAM_CHUNK_BYTES);
    };
    usize::try_from(n)
        .ok()
        .filter(|v| (MIN_STREAM_CHUNK_BYTES..=MAX_STREAM_CHUNK_BYTES).contains(v))
        .ok_or_else(|| {
            invalid(format!(
                "'chunkSizeBytes' must be in {MIN_STREAM_CHUNK_BYTES}..={MAX_STREAM_CHUNK_BYTES}"
            ))
        })
}

fn missing_session(kind: &str, id: &str) -> (&'static str, String) {
    (
        "backup_session_not_found",
        format!("no active backup {kind} session '{id}'"),
    )
}

pub(crate) struct BeginBackupExportOutcome {
    pub(crate) session_id: String,
    pub(crate) file_name: String,
    pub(crate) total_bytes: u64,
    pub(crate) chunk_size_bytes: usize,
    pub(crate) chunk_count: usize,
    pub(crate) table_count: u64,
    pub(crate) row_count: u64,
    pub(crate) blob_count: u64,
    pub(crate) blob_bytes: u64,
}

pub(crate) struct ReadBackupExportChunkOutcome {
    pub(crate) chunk_index: usize,
    pub(crate) bytes: Vec<u8>,
    pub(crate) byte_length: usize,
    pub(crate) bytes_read: u64,
    pub(crate) total_bytes: u64,
    pub(crate) done: bool,
}

pub(crate) struct FinishBackupExportOutcome {
    pub(crate) file_name: String,
    pub(crate) total_bytes: u64,
    pub(crate) bytes_read: u64,
    pub(crate) completed: bool,
}

pub(crate) struct AppendBackupRestoreChunkOutcome {
    pub(crate) chunk_index: usize,
    pub(crate) byte_length: usize,
    pub(crate) total_bytes_received: u64,
}

pub(crate) fn begin_backup_export_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    blob_encryption: InstalledBlobEncryption,
    input: BackupExportInput<'_>,
    chunk_size: usize,
) -> Result<BeginBackupExportOutcome, (&'static str, String)> {
    validate_export_encryption("beginBackupExport", input.password, input.allow_unencrypted)?;
    let kdf_iterations = validate_kdf_iterations(input.kdf_iterations)?;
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
    let opts = input.into_options(kdf_iterations, &now_iso);
    let exported = export_local_backup_to_sink(
        &mut storage,
        &mut blobs,
        &crypto,
        &mut rng,
        &opts,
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
            return Err(crate::cmd_errors::backup_err(err));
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

    Ok(BeginBackupExportOutcome {
        session_id,
        file_name: streamed.file_name,
        total_bytes: streamed.bytes_written,
        chunk_size_bytes: chunk_size,
        chunk_count,
        table_count: streamed.manifest.summary.table_count,
        row_count: streamed.manifest.summary.row_count,
        blob_count: streamed.manifest.summary.blob_count,
        blob_bytes: streamed.manifest.summary.blob_bytes,
    })
}

pub(crate) fn read_backup_export_chunk_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    session_id: &str,
    expected_idx: Option<usize>,
) -> Result<ReadBackupExportChunkOutcome, (&'static str, String)> {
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
        return Ok(ReadBackupExportChunkOutcome {
            chunk_index: sess.next_chunk_index,
            bytes: Vec::new(),
            byte_length: 0,
            bytes_read: sess.bytes_read,
            total_bytes: sess.total_bytes,
            done: true,
        });
    }

    let idx = if retry_prev {
        sess.next_chunk_index - 1
    } else {
        sess.next_chunk_index
    };
    let key = export_chunk_key(session_id, idx);
    let mut store = sess.blob_encryption.open_store(host)?;
    let Some(bytes) = store.read_blob(&key).map_err(crate::cmd_errors::blob_err)? else {
        return Err((
            "backup_error",
            format!("staged backup export chunk {idx} is missing"),
        ));
    };
    if !retry_prev && idx > 0 {
        let _ = store.delete_blob(&export_chunk_key(session_id, idx - 1));
    }
    let byte_length = bytes.len();

    if !retry_prev {
        sess.next_chunk_index += 1;
        sess.bytes_read = sess
            .bytes_read
            .saturating_add(u64::try_from(byte_length).unwrap_or(0));
    }
    Ok(ReadBackupExportChunkOutcome {
        chunk_index: idx,
        bytes,
        byte_length,
        bytes_read: sess.bytes_read,
        total_bytes: sess.total_bytes,
        done: sess.next_chunk_index >= sess.chunk_count,
    })
}

pub(crate) fn finish_backup_export_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    session_id: &str,
) -> Result<FinishBackupExportOutcome, (&'static str, String)> {
    let session = state.backup_sessions.take_export(session_id)?;
    cleanup_session_chunks(host, session_id, &session);
    state.backup_sessions.sync_staging_index(host);
    let BackupStreamSession::Export(exp) = session else {
        return Err(missing_session("export", session_id));
    };
    Ok(FinishBackupExportOutcome {
        file_name: exp.file_name,
        total_bytes: exp.total_bytes,
        bytes_read: exp.bytes_read,
        completed: exp.next_chunk_index >= exp.chunk_count,
    })
}

pub(crate) fn begin_backup_restore_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    blob_encryption: InstalledBlobEncryption,
    password: Option<Zeroizing<String>>,
    allow_unencrypted: bool,
    trust_domain: Option<String>,
    expected_total_bytes: Option<u64>,
) -> Result<String, (&'static str, String)> {
    if let Some(n) = expected_total_bytes {
        if n == 0 {
            return Err(invalid("'totalBytes' must be a positive integer"));
        }
        if n > MAX_STREAM_TOTAL_BYTES {
            return Err(invalid(format!(
                "totalBytes ({n}) exceeds {MAX_STREAM_TOTAL_BYTES}-byte restore cap"
            )));
        }
    }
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
    Ok(session_id)
}

fn verify_retry_restore_chunk<H: EngineHostCallbacks>(
    host: &H,
    session_id: &str,
    sess: &RestoreBackupSession,
    prev_idx: usize,
    bytes: &[u8],
) -> Result<AppendBackupRestoreChunkOutcome, (&'static str, String)> {
    let mut store = sess.blob_encryption.open_store(host)?;
    let staged = store
        .read_blob(&restore_chunk_key(session_id, prev_idx))
        .map_err(crate::cmd_errors::blob_err)?;
    if staged.as_deref() != Some(bytes) {
        return Err(invalid(format!(
            "retry of chunkIndex {prev_idx} does not match previously staged bytes"
        )));
    }
    Ok(AppendBackupRestoreChunkOutcome {
        chunk_index: prev_idx,
        byte_length: bytes.len(),
        total_bytes_received: sess.total_bytes_received,
    })
}

pub(crate) fn append_backup_restore_chunk_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    session_id: &str,
    bytes: &[u8],
    expected_idx: Option<usize>,
) -> Result<AppendBackupRestoreChunkOutcome, (&'static str, String)> {
    if bytes.is_empty() || bytes.len() > MAX_STREAM_CHUNK_BYTES {
        return Err(invalid(format!(
            "backup restore chunk must be 1..={MAX_STREAM_CHUNK_BYTES} bytes"
        )));
    }
    let Some(BackupStreamSession::Restore(sess)) = state.backup_sessions.sessions.get(session_id)
    else {
        return Err(missing_session("restore", session_id));
    };
    let next_idx = sess.chunks.len();
    if expected_idx.is_some_and(|req| next_idx > 0 && req == next_idx - 1) {
        return verify_retry_restore_chunk(host, session_id, sess, next_idx - 1, bytes);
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
    let write_res = store.write_blob(&restore_chunk_key(session_id, next_idx), bytes);
    if let Err(err) = write_res {
        let _ = host.delete_blob_direct(&restore_chunk_key(session_id, next_idx));
        state.backup_sessions.sync_staging_index(host);
        return Err(crate::cmd_errors::blob_err(err));
    }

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
    Ok(AppendBackupRestoreChunkOutcome {
        chunk_index: next_idx,
        byte_length: chunk_len,
        total_bytes_received: next_total,
    })
}

pub(crate) fn finish_backup_restore_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    session_id: &str,
    password_override: Option<&str>,
) -> Result<RestoreLocalBackupResult, (&'static str, String)> {
    let Some(BackupStreamSession::Restore(res)) = state.backup_sessions.sessions.get(session_id)
    else {
        return Err(missing_session("restore", session_id));
    };
    if res.total_bytes_received == 0 {
        return Err(invalid("backup restore session received zero bytes"));
    }
    if let Some(expected) = res.expected_total_bytes
        && res.total_bytes_received != expected
    {
        return Err(invalid(format!(
            "received bytes ({}) do not match declared totalBytes ({expected})",
            res.total_bytes_received
        )));
    }
    let source = StagedRestoreByteSource::new(
        host,
        session_id,
        &res.blob_encryption,
        &res.chunks,
        res.total_bytes_received,
    );
    let dyn_source: &dyn BlobByteSource = &source;
    let hdr =
        read_backup_file_header_from_source(dyn_source).map_err(crate::cmd_errors::backup_err)?;
    if !hdr.encrypted && !res.allow_unencrypted {
        return Err(invalid(
            "finishBackupRestore requires 'allowUnencrypted: true' to restore an unencrypted archive",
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
        &mut HostRng::new(host),
        &clock,
        dyn_source,
        &RestoreLocalBackupOptions {
            password: password_override.or_else(|| res.password.as_deref().map(String::as_str)),
            trust_domain: res.trust_domain.as_deref(),
            now_iso: &now_iso,
        },
    )
    .map_err(crate::cmd_errors::backup_err)?;

    if let Ok(session) = state.backup_sessions.take_restore(session_id) {
        cleanup_session_chunks(host, session_id, &session);
        state.backup_sessions.sync_staging_index(host);
    }
    Ok(restored)
}

pub(crate) fn abort_backup_session_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    session_id: &str,
) -> bool {
    if let Some(session) = state.backup_sessions.sessions.remove(session_id) {
        cleanup_session_chunks(host, session_id, &session);
        state.backup_sessions.sync_staging_index(host);
        true
    } else {
        false
    }
}
