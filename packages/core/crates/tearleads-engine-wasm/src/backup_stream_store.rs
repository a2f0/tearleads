//! Staged encrypted chunk I/O and per-instance session store backing streaming
//! `.tbu` v19 backup export and restore commands (`commands_backup_stream.rs`).

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fmt;

use serde_json::Value;
use tearleads_engine::backup::{BackupByteSink, EngineBackupError};
use tearleads_engine::blobs::{BlobByteSource, BlobError, BlobStorePort};
use tearleads_engine::sync::hex_lower;
use zeroize::{Zeroize as _, Zeroizing};

use crate::commands_backup::HostEncryptedBlobStore;
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::InstalledBlobEncryption;

pub(crate) const MAX_ACTIVE_BACKUP_SESSIONS: usize = 4;
pub(crate) const DEFAULT_STREAM_CHUNK_BYTES: usize = 1024 * 1024;
pub(crate) const MIN_STREAM_CHUNK_BYTES: usize = 1024;
pub(crate) const MAX_STREAM_CHUNK_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const MAX_STREAM_CHUNK_BASE64_LEN: usize = MAX_STREAM_CHUNK_BYTES.div_ceil(3) * 4;
pub(crate) const MAX_STREAM_TOTAL_CHUNKS: usize = 65_536;
/// Hard cap on total bytes staged by a single streaming backup restore session (4 GiB).
pub(crate) const MAX_STREAM_TOTAL_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const BACKUP_STREAM_INDEX_KEY: &str = "tearleads-backup-stream:index";

pub(crate) fn export_chunk_key(session_id: &str, chunk_index: usize) -> String {
    format!("tearleads-backup-stream:export:{session_id}:{chunk_index}")
}

pub(crate) fn restore_chunk_key(session_id: &str, chunk_index: usize) -> String {
    format!("tearleads-backup-stream:restore:{session_id}:{chunk_index}")
}

pub(crate) fn parse_chunk_size(params: &Value) -> Result<usize, (&'static str, String)> {
    let Some(raw) = params.get("chunkSizeBytes").filter(|v| !v.is_null()) else {
        return Ok(DEFAULT_STREAM_CHUNK_BYTES);
    };
    raw.as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .filter(|v| (MIN_STREAM_CHUNK_BYTES..=MAX_STREAM_CHUNK_BYTES).contains(v))
        .ok_or_else(|| {
            (
                "invalid_params",
                format!(
                    "'chunkSizeBytes' must be in {MIN_STREAM_CHUNK_BYTES}..={MAX_STREAM_CHUNK_BYTES}"
                ),
            )
        })
}

pub(crate) fn parse_optional_chunk_index(
    params: &Value,
) -> Result<Option<usize>, (&'static str, String)> {
    let Some(raw) = params.get("chunkIndex").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let parsed = raw
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| {
            (
                "invalid_params",
                "'chunkIndex' must be a non-negative integer".to_owned(),
            )
        })?;
    Ok(Some(parsed))
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct StagedRestoreChunk {
    pub(crate) start_offset: u64,
    pub(crate) byte_length: usize,
}

#[derive(Debug)]
pub(crate) struct ExportBackupSession {
    pub(crate) file_name: String,
    pub(crate) total_bytes: u64,
    pub(crate) chunk_count: usize,
    pub(crate) next_chunk_index: usize,
    pub(crate) bytes_read: u64,
    pub(crate) blob_encryption: InstalledBlobEncryption,
}

pub(crate) struct RestoreBackupSession {
    pub(crate) password: Option<Zeroizing<String>>,
    pub(crate) allow_unencrypted: bool,
    pub(crate) trust_domain: Option<String>,
    pub(crate) expected_total_bytes: Option<u64>,
    pub(crate) chunks: Vec<StagedRestoreChunk>,
    pub(crate) total_bytes_received: u64,
    pub(crate) blob_encryption: InstalledBlobEncryption,
}

impl fmt::Debug for RestoreBackupSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RestoreBackupSession")
            .field("has_password", &self.password.is_some())
            .field("allow_unencrypted", &self.allow_unencrypted)
            .field("trust_domain", &self.trust_domain)
            .field("expected_total_bytes", &self.expected_total_bytes)
            .field("chunk_count", &self.chunks.len())
            .field("total_bytes_received", &self.total_bytes_received)
            .field("blob_encryption", &self.blob_encryption)
            .finish()
    }
}

#[derive(Debug)]
pub(crate) enum BackupStreamSession {
    Export(ExportBackupSession),
    Restore(RestoreBackupSession),
}

/// Per-instance registry of active streaming `.tbu` v19 backup sessions.
#[derive(Debug, Default)]
pub(crate) struct BackupStreamSessionStore {
    pub(crate) sessions: BTreeMap<String, BackupStreamSession>,
}

impl BackupStreamSessionStore {
    pub(crate) fn clear_metadata_only(&mut self) {
        self.sessions.clear();
    }

    pub(crate) fn cleanup_all<H: EngineHostCallbacks>(&mut self, host: &H) {
        let drained: Vec<(String, BackupStreamSession)> =
            std::mem::take(&mut self.sessions).into_iter().collect();
        for (session_id, session) in drained {
            cleanup_session_chunks(host, &session_id, &session);
        }
        self.sync_staging_index(host);
    }

    pub(crate) fn snapshot_index_entries(&self) -> Vec<(String, &'static str, usize)> {
        self.sessions
            .iter()
            .map(|(id, session)| match session {
                BackupStreamSession::Export(exp) => (id.clone(), "export", exp.chunk_count),
                BackupStreamSession::Restore(res) => (id.clone(), "restore", res.chunks.len()),
            })
            .collect()
    }

    /// Persists the list of active staged sessions to `tearleads-backup-stream:index`
    /// (or removes the index blob when empty) so a later engine start can sweep
    /// chunks abandoned by an abrupt worker crash or process termination.
    pub(crate) fn sync_staging_index<H: EngineHostCallbacks>(&self, host: &H) {
        write_staging_index_entries(host, &self.snapshot_index_entries());
    }

    /// Writes `tearleads-backup-stream:index` ahead of a chunk write so even a
    /// crash mid-write leaves the chunk discoverable by [`Self::sweep_orphaned_chunks`].
    pub(crate) fn record_staging_ahead<H: EngineHostCallbacks>(
        &self,
        host: &H,
        session_id: &str,
        kind: &'static str,
        next_chunks: usize,
    ) {
        let mut entries = self.snapshot_index_entries();
        if let Some(existing) = entries.iter_mut().find(|(id, _, _)| id == session_id) {
            existing.2 = next_chunks;
        } else {
            entries.push((session_id.to_owned(), kind, next_chunks));
        }
        write_staging_index_entries(host, &entries);
    }

    /// Deletes staged backup chunks recorded in `tearleads-backup-stream:index`
    /// that do not belong to any active in-memory session (e.g. after a crash).
    ///
    /// Assumes single-owner exclusive access to the persistent SQLite/blob
    /// scope (enforced by Web Locks in browser workers and per-scope locking in
    /// native hosts).
    pub(crate) fn sweep_orphaned_chunks<H: EngineHostCallbacks>(&self, host: &H) {
        let Ok(Some(raw)) = host.read_blob_direct(BACKUP_STREAM_INDEX_KEY) else {
            return;
        };
        let Ok(parsed) = serde_json::from_slice::<Value>(&raw) else {
            let _ = host.delete_blob_direct(BACKUP_STREAM_INDEX_KEY);
            return;
        };
        if let Some(entries) = parsed.get("sessions").and_then(Value::as_array) {
            for entry in entries {
                let Some(id) = entry.get("id").and_then(Value::as_str) else {
                    continue;
                };
                if self.sessions.contains_key(id) {
                    continue;
                }
                let kind = entry.get("kind").and_then(Value::as_str).unwrap_or("");
                let chunks = entry
                    .get("chunks")
                    .and_then(Value::as_u64)
                    .and_then(|n| usize::try_from(n).ok())
                    .unwrap_or(0)
                    .min(MAX_STREAM_TOTAL_CHUNKS);
                for idx in 0..chunks {
                    let key = match kind {
                        "export" => export_chunk_key(id, idx),
                        "restore" => restore_chunk_key(id, idx),
                        _ => continue,
                    };
                    let _ = host.delete_blob_direct(&key);
                }
            }
        }
        self.sync_staging_index(host);
    }

    pub(crate) fn alloc_session_id<H: EngineHostCallbacks>(
        &self,
        host: &H,
    ) -> Result<String, (&'static str, String)> {
        if self.sessions.len() >= MAX_ACTIVE_BACKUP_SESSIONS {
            return Err((
                "backup_session_limit",
                format!("too many active backup sessions (max {MAX_ACTIVE_BACKUP_SESSIONS})"),
            ));
        }
        let mut rand_bytes = [0_u8; 16];
        host.fill_random(&mut rand_bytes)
            .map_err(|e| ("rng_error", e.to_string()))?;
        Ok(hex_lower(&rand_bytes))
    }

    fn take_matching(
        &mut self,
        session_id: &str,
        label: &str,
        matches_kind: impl FnOnce(&BackupStreamSession) -> bool,
    ) -> Result<BackupStreamSession, (&'static str, String)> {
        if !self.sessions.get(session_id).is_some_and(matches_kind) {
            return Err((
                "backup_session_not_found",
                format!("no active backup {label} session '{session_id}'"),
            ));
        }
        self.sessions.remove(session_id).ok_or_else(|| {
            (
                "backup_session_not_found",
                format!("no active backup {label} session '{session_id}'"),
            )
        })
    }

    pub(crate) fn take_export(
        &mut self,
        session_id: &str,
    ) -> Result<BackupStreamSession, (&'static str, String)> {
        self.take_matching(session_id, "export", |s| {
            matches!(s, BackupStreamSession::Export(_))
        })
    }

    pub(crate) fn take_restore(
        &mut self,
        session_id: &str,
    ) -> Result<BackupStreamSession, (&'static str, String)> {
        self.take_matching(session_id, "restore", |s| {
            matches!(s, BackupStreamSession::Restore(_))
        })
    }
}

pub(crate) fn cleanup_session_chunks<H: EngineHostCallbacks>(
    host: &H,
    session_id: &str,
    session: &BackupStreamSession,
) {
    match session {
        BackupStreamSession::Export(exp) => {
            if let Ok(mut store) = exp.blob_encryption.open_store(host) {
                for idx in 0..exp.chunk_count {
                    let _ = store.delete_blob(&export_chunk_key(session_id, idx));
                }
            }
        }
        BackupStreamSession::Restore(res) => {
            if let Ok(mut store) = res.blob_encryption.open_store(host) {
                for idx in 0..res.chunks.len() {
                    let _ = store.delete_blob(&restore_chunk_key(session_id, idx));
                }
            }
        }
    }
}

pub(crate) fn write_staging_index_entries<H: EngineHostCallbacks>(
    host: &H,
    entries: &[(String, &'static str, usize)],
) {
    if entries.is_empty() {
        let _ = host.delete_blob_direct(BACKUP_STREAM_INDEX_KEY);
        return;
    }
    let json_entries: Vec<Value> = entries
        .iter()
        .map(|(id, kind, chunks)| serde_json::json!({ "id": id, "kind": kind, "chunks": chunks }))
        .collect();
    if let Ok(bytes) = serde_json::to_vec(&serde_json::json!({ "sessions": json_entries })) {
        let _ = host.write_blob_direct(BACKUP_STREAM_INDEX_KEY, &bytes);
    }
}

pub(crate) struct StagedExportSink<'a, H: EngineHostCallbacks> {
    host: &'a H,
    session_id: String,
    chunk_size: usize,
    buffer: Vec<u8>,
    pub(crate) chunk_count: usize,
    other_sessions: Vec<(String, &'static str, usize)>,
    staging_store: HostEncryptedBlobStore<'a, H>,
}

impl<'a, H: EngineHostCallbacks> StagedExportSink<'a, H> {
    pub(crate) fn new(
        host: &'a H,
        session_id: String,
        chunk_size: usize,
        other_sessions: Vec<(String, &'static str, usize)>,
        staging_store: HostEncryptedBlobStore<'a, H>,
    ) -> Self {
        Self {
            host,
            session_id,
            chunk_size,
            buffer: Vec::with_capacity(chunk_size.min(64 * 1024)),
            chunk_count: 0,
            other_sessions,
            staging_store,
        }
    }

    pub(crate) fn flush_buffer(&mut self) -> Result<(), EngineBackupError> {
        if self.buffer.is_empty() {
            return Ok(());
        }
        if self.chunk_count >= MAX_STREAM_TOTAL_CHUNKS {
            return Err(EngineBackupError::InvalidArchive(format!(
                "backup stream exceeded maximum of {MAX_STREAM_TOTAL_CHUNKS} chunks"
            )));
        }
        let mut entries = self.other_sessions.clone();
        entries.push((self.session_id.clone(), "export", self.chunk_count + 1));
        write_staging_index_entries(self.host, &entries);
        let key = export_chunk_key(&self.session_id, self.chunk_count);
        let write_res = self.staging_store.write_blob(&key, &self.buffer);
        self.buffer.zeroize();
        self.buffer.clear();
        write_res?;
        self.chunk_count += 1;
        Ok(())
    }

    pub(crate) fn cleanup_staged(&mut self) {
        self.buffer.zeroize();
        self.buffer.clear();
        for idx in 0..self.chunk_count {
            let _ = self
                .staging_store
                .delete_blob(&export_chunk_key(&self.session_id, idx));
        }
        write_staging_index_entries(self.host, &self.other_sessions);
    }
}

impl<H: EngineHostCallbacks> BackupByteSink for StagedExportSink<'_, H> {
    fn write_chunk(&mut self, bytes: &[u8]) -> Result<(), EngineBackupError> {
        let mut rest = bytes;
        while !rest.is_empty() {
            let room = self.chunk_size.saturating_sub(self.buffer.len());
            let take = rest.len().min(room);
            let Some((head, tail)) = rest.split_at_checked(take) else {
                break;
            };
            self.buffer.extend_from_slice(head);
            rest = tail;
            if self.buffer.len() >= self.chunk_size {
                self.flush_buffer()?;
            }
        }
        Ok(())
    }
}

pub(crate) struct StagedRestoreByteSource<'a, H: EngineHostCallbacks> {
    host: &'a H,
    session_id: &'a str,
    blob_encryption: &'a InstalledBlobEncryption,
    chunks: &'a [StagedRestoreChunk],
    total_bytes: u64,
    cached: RefCell<Option<(usize, Zeroizing<Vec<u8>>)>>,
}

impl<'a, H: EngineHostCallbacks> StagedRestoreByteSource<'a, H> {
    pub(crate) const fn new(
        host: &'a H,
        session_id: &'a str,
        blob_encryption: &'a InstalledBlobEncryption,
        chunks: &'a [StagedRestoreChunk],
        total_bytes: u64,
    ) -> Self {
        Self {
            host,
            session_id,
            blob_encryption,
            chunks,
            total_bytes,
            cached: RefCell::new(None),
        }
    }

    fn load_chunk(&self, idx: usize) -> Result<Vec<u8>, BlobError> {
        let mut store = self
            .blob_encryption
            .open_store(self.host)
            .map_err(|(_, msg)| BlobError::Io(msg))?;
        let key = restore_chunk_key(self.session_id, idx);
        store
            .read_blob(&key)?
            .ok_or_else(|| BlobError::Io(format!("staged backup restore chunk {idx} is missing")))
    }
}

impl<H: EngineHostCallbacks> BlobByteSource for StagedRestoreByteSource<'_, H> {
    fn byte_length(&self) -> u64 {
        self.total_bytes
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        let len_u64 = u64::try_from(len)
            .map_err(|_| BlobError::InvalidInput("backup read length exceeds u64".to_owned()))?;
        let end_offset = offset
            .checked_add(len_u64)
            .ok_or_else(|| BlobError::InvalidInput("backup read range overflow".to_owned()))?;
        if end_offset > self.total_bytes {
            return Err(BlobError::InvalidInput(
                "backup stream read range is out of bounds".to_owned(),
            ));
        }
        if len == 0 {
            return Ok(Vec::new());
        }
        let mut out = Vec::with_capacity(len);
        let mut cursor = offset;
        let mut remaining = len;
        let start_idx = self.chunks.partition_point(|chunk| {
            let chunk_end = chunk
                .start_offset
                .saturating_add(u64::try_from(chunk.byte_length).unwrap_or(0));
            chunk_end <= cursor
        });
        for (rel_idx, chunk) in self
            .chunks
            .get(start_idx..)
            .unwrap_or(&[])
            .iter()
            .enumerate()
        {
            if remaining == 0 || chunk.start_offset >= end_offset {
                break;
            }
            let chunk_idx = start_idx + rel_idx;
            let in_chunk_start = usize::try_from(cursor - chunk.start_offset)
                .map_err(|_| BlobError::Io("backup chunk offset exceeds usize".to_owned()))?;
            let avail = chunk.byte_length.saturating_sub(in_chunk_start);
            let copy_len = remaining.min(avail);
            let mut cache = self.cached.borrow_mut();
            let needs_load = !matches!(&*cache, Some((cached_idx, _)) if *cached_idx == chunk_idx);
            if needs_load {
                let loaded = self.load_chunk(chunk_idx)?;
                *cache = Some((chunk_idx, Zeroizing::new(loaded)));
            }
            let Some((_, ref data)) = *cache else {
                return Err(BlobError::Io("backup chunk cache unavailable".to_owned()));
            };
            let Some(slice) = data.get(in_chunk_start..in_chunk_start + copy_len) else {
                return Err(BlobError::Integrity(
                    "staged backup restore chunk truncated".to_owned(),
                ));
            };
            out.extend_from_slice(slice);
            cursor = cursor.saturating_add(u64::try_from(copy_len).unwrap_or(0));
            remaining -= copy_len;
        }
        if remaining != 0 {
            return Err(BlobError::Integrity(
                "staged backup restore stream did not cover requested range".to_owned(),
            ));
        }
        Ok(out)
    }
}
