//! Feature-gated (`test-support`, non-`wasm32`) facade over `sql_codec` and
//! `sql_codec_host` so `tearleads-fuzz` can test binary host framing without
//! widening the production public API of `tearleads-engine-wasm`.

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue};
use tearleads_engine::blobs::BlobError;

use crate::sql_codec::{self, BlobRequest};
use crate::sql_codec_host::{self, HostBlobReply, HostBlobRequest};

/// One synchronous blob host operation for fuzzing.
#[derive(Debug, Clone, Copy)]
pub enum FuzzBlobRequest<'a> {
    /// Read blob bytes.
    Read,
    /// Write blob bytes.
    Write(&'a [u8]),
    /// Delete blob bytes.
    Delete,
}

/// Decoded `host_blob_op` request returned by [`decode_blob_request`].
#[derive(Debug, PartialEq, Eq)]
pub enum FuzzHostBlobRequest {
    /// Read blob bytes for key.
    Read(String),
    /// Write blob bytes for key.
    Write(String, Vec<u8>),
    /// Delete blob bytes for key.
    Delete(String),
}

/// Host reply encoded by [`encode_blob_response`].
#[derive(Debug, PartialEq, Eq)]
pub enum FuzzHostBlobReply {
    /// Write or delete succeeded.
    Done,
    /// Read returned stored bytes.
    Data(Vec<u8>),
    /// Read found no stored entry.
    NotFound,
    /// Host reported an error.
    Failed(String),
    /// Host reported exhausted disk space or browser storage quota.
    StorageFull(String),
}

/// Encodes a [`SqlQuery`] as one `host_sql_exec` request frame.
///
/// # Errors
/// Returns [`PortError::InvalidInput`] on non-finite reals or length overflow.
pub fn encode_sql_request(query: &SqlQuery) -> Result<Vec<u8>, PortError> {
    sql_codec::encode_sql_request(query)
}

/// Decodes one `host_sql_exec` request frame.
///
/// # Errors
/// Returns a static framing error on malformed input.
pub fn decode_sql_request(bytes: &[u8]) -> Result<SqlQuery, &'static str> {
    sql_codec_host::decode_sql_request(bytes)
}

/// Encodes one successful `host_sql_exec` response frame.
///
/// # Errors
/// Returns a static framing error if row widths disagree or values are non-finite.
pub fn encode_sql_ok_response(
    columns: &[String],
    rows: &[Vec<SqlValue>],
    rows_affected: u64,
) -> Result<Vec<u8>, &'static str> {
    sql_codec_host::encode_sql_ok_response(columns, rows, rows_affected)
}

/// Encodes one error `host_sql_exec` response frame.
#[must_use]
pub fn encode_sql_error_response(error: &PortError) -> Vec<u8> {
    sql_codec_host::encode_sql_error_response(error)
}

/// Decodes one `host_sql_exec` response frame.
///
/// # Errors
/// Returns [`PortError`] on malformed frames or host-reported SQL errors.
pub fn decode_sql_response(bytes: &[u8]) -> Result<SqlQueryResult, PortError> {
    sql_codec::decode_sql_response(bytes)
}

/// Encodes one `host_blob_op` request frame.
///
/// # Errors
/// Returns [`BlobError::Io`] on framing overflow.
pub fn encode_blob_request(request: FuzzBlobRequest<'_>, key: &str) -> Result<Vec<u8>, BlobError> {
    let inner = match request {
        FuzzBlobRequest::Read => BlobRequest::Read,
        FuzzBlobRequest::Write(data) => BlobRequest::Write(data),
        FuzzBlobRequest::Delete => BlobRequest::Delete,
    };
    sql_codec::encode_blob_request(inner, key)
}

/// Decodes one `host_blob_op` request frame.
///
/// # Errors
/// Returns a static framing error on malformed input.
pub fn decode_blob_request(bytes: &[u8]) -> Result<FuzzHostBlobRequest, &'static str> {
    Ok(match sql_codec_host::decode_blob_request(bytes)? {
        HostBlobRequest::Read(k) => FuzzHostBlobRequest::Read(k),
        HostBlobRequest::Write(k, v) => FuzzHostBlobRequest::Write(k, v),
        HostBlobRequest::Delete(k) => FuzzHostBlobRequest::Delete(k),
    })
}

/// Encodes one `host_blob_op` response frame.
#[must_use]
pub fn encode_blob_response(reply: &FuzzHostBlobReply) -> Vec<u8> {
    let inner = match reply {
        FuzzHostBlobReply::Done => HostBlobReply::Done,
        FuzzHostBlobReply::Data(d) => HostBlobReply::Data(d.clone()),
        FuzzHostBlobReply::NotFound => HostBlobReply::NotFound,
        FuzzHostBlobReply::Failed(m) => HostBlobReply::Failed(m.clone()),
        FuzzHostBlobReply::StorageFull(m) => HostBlobReply::StorageFull(m.clone()),
    };
    sql_codec_host::encode_blob_response(&inner)
}

/// Decodes the response to a blob read operation.
///
/// # Errors
/// Returns [`BlobError::Io`] on malformed frames or host errors.
pub fn decode_blob_read_response(bytes: &[u8]) -> Result<Option<Vec<u8>>, BlobError> {
    sql_codec::decode_blob_read_response(bytes)
}

/// Decodes the response to a blob write or delete operation.
///
/// # Errors
/// Returns [`BlobError::Io`] on malformed frames or host errors.
pub fn decode_blob_ack_response(bytes: &[u8]) -> Result<(), BlobError> {
    sql_codec::decode_blob_ack_response(bytes)
}

/// Runs [`sql_codec::fill_frame`] so tests can verify error-path buffer zeroization.
///
/// # Errors
/// Propagates the error returned by `fill` after zeroizing `out`.
pub fn fill_frame(
    out: &mut Vec<u8>,
    fill: impl FnOnce(&mut Vec<u8>) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    sql_codec::fill_frame(out, fill)
}
