//! Host side of the binary frame codec, for Rust test hosts standing in for
//! the Dedicated Worker JS glue: the exact inverse of `sql_codec.rs`, held to
//! the same golden vectors as `packages/core/src/engineWasmCodec.ts`.

use tearleads_client::ports::{PortError, SqlQuery, SqlValue};

use crate::host_frame::{
    BLOB_OP_DELETE, BLOB_OP_READ, BLOB_OP_WRITE, BLOB_STATUS_DATA, BLOB_STATUS_ERROR,
    BLOB_STATUS_NOT_FOUND, BLOB_STATUS_OK, FrameError, FrameReader, HOST_FRAME_VERSION,
    SQL_STATUS_BUSY, SQL_STATUS_CRYPTO_FAILED, SQL_STATUS_INVALID_INPUT, SQL_STATUS_IO,
    SQL_STATUS_OK, SQL_STATUS_UNAVAILABLE, put_bytes, put_count, put_sql_value,
};

/// One decoded `host_blob_op` request.
#[derive(Debug, PartialEq, Eq)]
pub enum HostBlobRequest {
    /// Read blob bytes for the given key.
    Read(String),
    /// Write blob bytes for the given key.
    Write(String, Vec<u8>),
    /// Delete the blob stored under the given key.
    Delete(String),
}

/// What a host answers a `host_blob_op` request with.
#[derive(Debug, PartialEq, Eq)]
pub enum HostBlobReply {
    /// Write or delete completed cleanly.
    Done,
    /// Read returned the stored bytes.
    Data(Vec<u8>),
    /// Read found no stored blob for the key.
    NotFound,
    /// Operation failed with a host error message.
    Failed(String),
}

/// Decodes one `host_sql_exec` request frame produced by [`crate::sql_codec::encode_sql_request`].
///
/// # Errors
/// Returns a static reason if the frame version, lengths, tags, UTF-8, or trailing bytes are invalid.
pub fn decode_sql_request(bytes: &[u8]) -> Result<SqlQuery, FrameError> {
    let mut reader = FrameReader::open(bytes)?;
    let sql = reader.text()?.to_owned();
    let binding_count = reader.count()?;
    if binding_count > reader.remaining() {
        return Err("frame binding count exceeds frame size");
    }
    let mut bindings = Vec::with_capacity(binding_count);
    for _ in 0..binding_count {
        bindings.push(reader.sql_value()?);
    }
    reader.finish()?;
    Ok(SqlQuery { sql, bindings })
}

/// Encodes one successful `host_sql_exec` response frame.
///
/// # Errors
/// Returns a static reason if row widths disagree with columns or a value is non-finite.
pub fn encode_sql_ok_response(
    columns: &[String],
    rows: &[Vec<SqlValue>],
    rows_affected: u64,
) -> Result<Vec<u8>, FrameError> {
    let mut out = vec![HOST_FRAME_VERSION, SQL_STATUS_OK];
    out.extend_from_slice(&rows_affected.to_le_bytes());
    put_count(&mut out, columns.len())?;
    for column in columns {
        put_bytes(&mut out, column.as_bytes())?;
    }
    if columns.is_empty() && !rows.is_empty() {
        return Err("rows have no columns");
    }
    put_count(&mut out, rows.len())?;
    for row in rows {
        if row.len() != columns.len() {
            return Err("row width disagrees with columns");
        }
        for cell in row {
            put_sql_value(&mut out, cell)?;
        }
    }
    Ok(out)
}

/// Encodes one error `host_sql_exec` response frame from a [`PortError`].
#[must_use]
pub fn encode_sql_error_response(error: &PortError) -> Vec<u8> {
    let (status, message) = match error {
        PortError::Busy(message) => (SQL_STATUS_BUSY, message),
        PortError::Unavailable(message) => (SQL_STATUS_UNAVAILABLE, message),
        PortError::InvalidInput(message) => (SQL_STATUS_INVALID_INPUT, message),
        PortError::CryptoFailed(message) => (SQL_STATUS_CRYPTO_FAILED, message),
        PortError::Io(message) | PortError::Network(message) => (SQL_STATUS_IO, message),
    };
    let mut out = vec![HOST_FRAME_VERSION, status];
    let _ = put_bytes(&mut out, message.as_bytes());
    out
}

/// Decodes one `host_blob_op` request frame produced by [`crate::sql_codec::encode_blob_request`].
///
/// # Errors
/// Returns a static reason if the version, op byte, lengths, UTF-8, or trailing bytes are invalid.
pub fn decode_blob_request(bytes: &[u8]) -> Result<HostBlobRequest, FrameError> {
    let mut reader = FrameReader::open(bytes)?;
    let op = reader.u8()?;
    let key = reader.text()?.to_owned();
    let request = match op {
        BLOB_OP_READ => HostBlobRequest::Read(key),
        BLOB_OP_WRITE => HostBlobRequest::Write(key, reader.bytes()?.to_vec()),
        BLOB_OP_DELETE => HostBlobRequest::Delete(key),
        _ => return Err("unknown blob op"),
    };
    reader.finish()?;
    Ok(request)
}

/// Encodes one `host_blob_op` response frame from a [`HostBlobReply`].
#[must_use]
pub fn encode_blob_response(reply: &HostBlobReply) -> Vec<u8> {
    let mut out = vec![HOST_FRAME_VERSION];
    match reply {
        HostBlobReply::Done => out.push(BLOB_STATUS_OK),
        HostBlobReply::NotFound => out.push(BLOB_STATUS_NOT_FOUND),
        HostBlobReply::Data(data) => {
            out.push(BLOB_STATUS_DATA);
            let _ = put_bytes(&mut out, data);
        }
        HostBlobReply::Failed(message) => {
            out.push(BLOB_STATUS_ERROR);
            let _ = put_bytes(&mut out, message.as_bytes());
        }
    }
    out
}
