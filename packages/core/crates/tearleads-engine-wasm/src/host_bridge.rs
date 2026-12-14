//! Pure-Rust host callback seam adapting [`EngineHostCallbacks`] into
//! `tearleads_client::ports::{StoragePort, ClockPort, RngPort}` and
//! `tearleads_engine::blobs::BlobStorePort` with zero `unsafe`.

use serde_json::Value;
use tearleads_client::ports::{
    ClockPort, PortError, RngPort, SqlQuery, SqlQueryResult, StoragePort,
};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::blobs::{BlobError, BlobStorePort};
use zeroize::{Zeroize as _, Zeroizing};

use crate::sql_codec::{
    decode_blob_response, decode_sql_response, encode_blob_request, encode_sql_request,
};

/// Synchronous host callbacks provided by either the `wasm32` Dedicated Worker
/// JS glue (`wasm_abi.rs`) or native Rust hosts (`tearleads-native` / tests).
///
/// Uses `&self` so `HostStoragePort`, `HostBlobStore`, and `HostRng` can be
/// borrowed simultaneously by pipelines such as `export_local_backup` and
/// `restore_local_backup` without borrow-checker conflicts.
///
/// Native hosts may override [`Self::exec_sql_direct`] and the
/// `*_blob_direct` methods to execute directly against `NativeSqliteConnection`
/// and native blob storage without JSON round-tripping per SQL statement.
pub trait EngineHostCallbacks {
    /// Executes one SQL statement + bindings JSON request and returns JSON result bytes.
    fn sql_exec(&self, request_json: &[u8]) -> Vec<u8>;

    /// Executes one synchronous blob operation JSON request and returns JSON result bytes.
    fn blob_op(&self, request_json: &[u8]) -> Vec<u8>;

    /// Returns current UTC Unix epoch time in milliseconds.
    fn now_ms(&self) -> u64;

    /// Fills `dst` with cryptographically strong random bytes.
    ///
    /// # Errors
    /// Returns [`PortError::Crypto`] if the host CSPRNG fails.
    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError>;

    /// Executes a typed [`SqlQuery`]. Defaults to JSON-encoding through [`Self::sql_exec`].
    ///
    /// # Errors
    /// Returns [`PortError`] on serialization or SQLite execution failure.
    fn exec_sql_direct(&self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        let mut req = encode_sql_request(query)?;
        let mut resp = self.sql_exec(&req);
        req.zeroize();
        let decoded = decode_sql_response(&resp);
        resp.zeroize();
        decoded
    }

    /// Reads raw bytes for `storage_key`. Defaults to JSON-encoding through [`Self::blob_op`].
    ///
    /// # Errors
    /// Returns [`BlobError`] on serialization, base64, or I/O failure.
    fn read_blob_direct(&self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        let mut req = encode_blob_request("read", Some(storage_key), None)?;
        let mut resp = self.blob_op(&req);
        req.zeroize();
        let obj = decode_blob_response(&resp);
        resp.zeroize();
        let obj = obj?;
        match obj.get("data") {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(b64)) => decode_canonical_base64(b64)
                .map(Some)
                .ok_or_else(|| BlobError::Io("host blob data was not canonical base64".to_owned())),
            Some(_) => Err(BlobError::Io(
                "host blob read response 'data' must be null or base64 string".to_owned(),
            )),
        }
    }

    /// Writes raw `bytes` for `storage_key`. Defaults to JSON-encoding through [`Self::blob_op`].
    ///
    /// # Errors
    /// Returns [`BlobError`] on serialization or I/O failure.
    fn write_blob_direct(&self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        let mut req = encode_blob_request("write", Some(storage_key), Some(bytes))?;
        let mut resp = self.blob_op(&req);
        req.zeroize();
        let decoded = decode_blob_response(&resp);
        resp.zeroize();
        let _ = decoded?;
        Ok(())
    }

    /// Deletes `storage_key`. Defaults to JSON-encoding through [`Self::blob_op`].
    ///
    /// # Errors
    /// Returns [`BlobError`] on serialization or I/O failure.
    fn delete_blob_direct(&self, storage_key: &str) -> Result<(), BlobError> {
        let mut req = encode_blob_request("delete", Some(storage_key), None)?;
        let mut resp = self.blob_op(&req);
        req.zeroize();
        let decoded = decode_blob_response(&resp);
        resp.zeroize();
        let _ = decoded?;
        Ok(())
    }
}

/// [`StoragePort`] backed by synchronous [`EngineHostCallbacks::exec_sql_direct`].
#[derive(Debug)]
pub(crate) struct HostStoragePort<'a, H: EngineHostCallbacks> {
    host: &'a H,
}

impl<'a, H: EngineHostCallbacks> HostStoragePort<'a, H> {
    pub(crate) const fn new(host: &'a H) -> Self {
        Self { host }
    }
}

impl<H: EngineHostCallbacks> StoragePort for HostStoragePort<'_, H> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.host.exec_sql_direct(query)
    }
}

/// [`BlobStorePort`] backed by synchronous [`EngineHostCallbacks`] blob operations.
#[derive(Debug)]
pub(crate) struct HostBlobStore<'a, H: EngineHostCallbacks> {
    host: &'a H,
}

impl<'a, H: EngineHostCallbacks> HostBlobStore<'a, H> {
    pub(crate) const fn new(host: &'a H) -> Self {
        Self { host }
    }
}

impl<H: EngineHostCallbacks> BlobStorePort for HostBlobStore<'_, H> {
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        self.host.read_blob_direct(storage_key)
    }

    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.host.write_blob_direct(storage_key, bytes)
    }

    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
        self.host.delete_blob_direct(storage_key)
    }
}

/// Snapshot UTC [`ClockPort`] captured from [`EngineHostCallbacks::now_ms`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct FixedClock(pub(crate) u64);

impl ClockPort for FixedClock {
    fn now_ms(&self) -> u64 {
        self.0
    }
}

const MAX_RNG_TAPE_BYTES: usize = 1024 * 1024;

/// [`RngPort`] backed by [`EngineHostCallbacks::fill_random`], optionally
/// recording/replaying deterministic entropy through a [`Zeroizing`] tape so
/// step-driven workflows avoid duplicate `RngPort` monomorphizations.
pub(crate) struct HostRng<'a, H: EngineHostCallbacks> {
    host: &'a H,
    tape: Option<(&'a mut Zeroizing<Vec<u8>>, usize)>,
}

impl<H: EngineHostCallbacks> std::fmt::Debug for HostRng<'_, H> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostRng")
            .field("taped", &self.tape.is_some())
            .finish()
    }
}

impl<'a, H: EngineHostCallbacks> HostRng<'a, H> {
    pub(crate) const fn new(host: &'a H) -> Self {
        Self { host, tape: None }
    }

    /// Creates a deterministic replay-capable RNG over `tape`.
    ///
    /// # Cryptographic invariant
    /// Replayed entropy is safe only while every replayed step encrypts
    /// byte-identical plaintext (enforced by canonical request-digest
    /// verification in `StepHttpPort::Tape` and deterministic Loro commit
    /// timestamps); any divergence aborts the step before re-emitting requests.
    pub(crate) fn with_tape(host: &'a H, tape: &'a mut Zeroizing<Vec<u8>>) -> Self {
        Self {
            host,
            tape: Some((tape, 0)),
        }
    }
}

impl<H: EngineHostCallbacks> RngPort for HostRng<'_, H> {
    fn fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), PortError> {
        let Some((tape, cursor)) = self.tape.as_mut() else {
            return self.host.fill_random(dst);
        };
        let mut offset = 0_usize;
        if let Some(existing) = tape.get(*cursor..) {
            let avail = existing.len().min(dst.len());
            if let (Some(dst_head), Some(src_head)) = (dst.get_mut(..avail), existing.get(..avail))
            {
                dst_head.copy_from_slice(src_head);
                offset = avail;
                *cursor += avail;
            }
        }
        if offset < dst.len() {
            let need = dst.len() - offset;
            if tape.len().saturating_add(need) > MAX_RNG_TAPE_BYTES {
                return Err(PortError::Io(
                    "remote workflow RNG tape exceeded 1 MiB limit".to_owned(),
                ));
            }
            let mut fresh = Zeroizing::new(vec![0_u8; need]);
            self.host.fill_random(&mut fresh)?;
            tape.extend_from_slice(&fresh);
            if let Some(dst_tail) = dst.get_mut(offset..) {
                dst_tail.copy_from_slice(&fresh);
            }
            *cursor += need;
        }
        Ok(())
    }
}

/// Formats `ms` since Unix epoch into ISO-8601 `YYYY-MM-DDTHH:MM:SS.mmmZ`
/// using pure integer civil-from-days arithmetic (no external crate or `unsafe`).
#[inline(never)]
#[must_use]
pub(crate) fn format_epoch_ms_iso(ms: u64) -> String {
    let total_secs = ms / 1000;
    let millis = ms % 1000;
    let days = i64::try_from(total_secs / 86_400).unwrap_or(0);
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = u64::try_from(z - era * 146_097).unwrap_or(0);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = i64::try_from(yoe).unwrap_or(0) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}
