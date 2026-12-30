//! JSON command wrappers for chunked streaming `.tbu` v19 backup export and
//! restore (`beginBackupExport`, `readBackupExportChunk`, `finishBackupExport`,
//! `beginBackupRestore`, `appendBackupRestoreChunk`, `finishBackupRestore`,
//! `abortBackupSession`).

use serde_json::{Value, json};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::{Zeroize as _, Zeroizing};

use crate::backup::backup_stream_ops::{
    AppendBackupRestoreChunkOutcome, BeginBackupExportOutcome, FinishBackupExportOutcome,
    ReadBackupExportChunkOutcome, abort_backup_session_core, append_backup_restore_chunk_core,
    begin_backup_export_core, begin_backup_restore_core, finish_backup_export_core,
    finish_backup_restore_core, invalid, read_backup_export_chunk_core,
};
use crate::backup::backup_stream_store::{
    MAX_STREAM_CHUNK_BASE64_LEN, MAX_STREAM_CHUNK_BYTES, parse_chunk_size,
    parse_optional_chunk_index,
};
use crate::backup::commands_backup::{
    BackupExportInput, encode_restore_outcome_json, parse_optional_bool,
    parse_optional_kdf_iterations,
};
use crate::commands::{opt_str, req_str};
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;

impl BeginBackupExportOutcome {
    fn into_json(self) -> Value {
        json!({
            "sessionId": self.session_id,
            "fileName": self.file_name,
            "totalBytes": self.total_bytes,
            "chunkSizeBytes": self.chunk_size_bytes,
            "chunkCount": self.chunk_count,
            "tableCount": self.table_count,
            "rowCount": self.row_count,
            "blobCount": self.blob_count,
            "blobBytes": self.blob_bytes,
        })
    }
}

impl ReadBackupExportChunkOutcome {
    fn into_json(mut self, session_id: &str) -> Value {
        let encoded = if self.bytes.is_empty() {
            String::new()
        } else {
            encode_canonical_base64(&self.bytes)
        };
        self.bytes.zeroize();
        json!({
            "sessionId": session_id,
            "chunkIndex": self.chunk_index,
            "dataBase64": encoded,
            "byteLength": self.byte_length,
            "bytesRead": self.bytes_read,
            "totalBytes": self.total_bytes,
            "done": self.done,
        })
    }
}

impl FinishBackupExportOutcome {
    fn into_json(self, session_id: &str) -> Value {
        json!({
            "sessionId": session_id,
            "fileName": self.file_name,
            "totalBytes": self.total_bytes,
            "bytesRead": self.bytes_read,
            "completed": self.completed,
        })
    }
}

impl AppendBackupRestoreChunkOutcome {
    fn into_json(self, session_id: &str) -> Value {
        json!({
            "sessionId": session_id,
            "chunkIndex": self.chunk_index,
            "byteLength": self.byte_length,
            "totalBytesReceived": self.total_bytes_received,
        })
    }
}

pub(crate) fn cmd_begin_backup_export<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let out = begin_backup_export_core(
        host,
        state,
        state.resolve_blob_encryption(params)?,
        BackupExportInput {
            password: opt_str(params, "password")?,
            allow_unencrypted: parse_optional_bool(params, "allowUnencrypted", false)?,
            include_blobs: parse_optional_bool(params, "includeBlobs", true)?,
            kdf_iterations: parse_optional_kdf_iterations(params)?,
            database_id: opt_str(params, "databaseId")?.map(str::to_owned),
            signing_fingerprint: opt_str(params, "signingFingerprint")?.map(str::to_owned),
            user_agent: opt_str(params, "userAgent")?.map(str::to_owned),
        },
        parse_chunk_size(params)?,
    )?;
    Ok(out.into_json())
}

pub(crate) fn cmd_read_backup_export_chunk<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let sid = req_str(params, "sessionId")?;
    let out = read_backup_export_chunk_core(host, state, sid, parse_optional_chunk_index(params)?)?;
    Ok(out.into_json(sid))
}

pub(crate) fn cmd_finish_backup_export<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let sid = req_str(params, "sessionId")?;
    Ok(finish_backup_export_core(host, state, sid)?.into_json(sid))
}

pub(crate) fn cmd_begin_backup_restore<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let expected_total_bytes = match params.get("totalBytes") {
        None | Some(Value::Null) => None,
        Some(raw) => Some(
            raw.as_u64()
                .ok_or_else(|| invalid("'totalBytes' must be a positive integer"))?,
        ),
    };
    let sid = begin_backup_restore_core(
        host,
        state,
        state.resolve_blob_encryption(params)?,
        opt_str(params, "password")?.map(|s| Zeroizing::new(s.to_owned())),
        parse_optional_bool(params, "allowUnencrypted", false)?,
        opt_str(params, "trustDomain")?.map(str::to_owned),
        expected_total_bytes,
    )?;
    Ok(json!({ "sessionId": sid }))
}

fn decode_restore_chunk_bytes(encoded: &str) -> Result<Zeroizing<Vec<u8>>, (&'static str, String)> {
    if encoded.len() > MAX_STREAM_CHUNK_BASE64_LEN {
        return Err(invalid(format!(
            "dataBase64 exceeds {MAX_STREAM_CHUNK_BYTES}-byte chunk limit"
        )));
    }
    Ok(Zeroizing::new(
        decode_canonical_base64(encoded)
            .ok_or_else(|| invalid("dataBase64 must be canonical base64"))?,
    ))
}

pub(crate) fn cmd_append_backup_restore_chunk<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let sid = req_str(params, "sessionId")?;
    let bytes = decode_restore_chunk_bytes(req_str(params, "dataBase64")?)?;
    let out = append_backup_restore_chunk_core(
        host,
        state,
        sid,
        &bytes,
        parse_optional_chunk_index(params)?,
    )?;
    drop(bytes);
    Ok(out.into_json(sid))
}

pub(crate) fn cmd_finish_backup_restore<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let restored = finish_backup_restore_core(
        host,
        state,
        req_str(params, "sessionId")?,
        opt_str(params, "password")?,
    )?;
    Ok(encode_restore_outcome_json(&restored))
}

pub(crate) fn cmd_abort_backup_session<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let sid = req_str(params, "sessionId")?;
    Ok(json!({ "sessionId": sid, "aborted": abort_backup_session_core(host, state, sid) }))
}
