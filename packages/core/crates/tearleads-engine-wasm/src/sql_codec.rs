//! Engine side of the binary frame codec between Rust
//! `StoragePort`/`BlobStorePort` and the synchronous browser Dedicated Worker
//! JS host (`sqlite3.wasm` + blobs). The host side is
//! `packages/core/src/engineWasmCodec.ts`; the layout is specified in
//! `docs/developer/core-host-runtime-contract.md`.
//!
//! Request encoders size the frame first and allocate it once, so a request
//! carrying bindings or blob plaintext is never left behind in a reallocated
//! buffer; callers zeroize the request and response they hold.

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlRowLayout};
use tearleads_engine::blobs::BlobError;
use zeroize::Zeroize as _;

use crate::host_frame::{
    BLOB_OP_DELETE, BLOB_OP_READ, BLOB_OP_WRITE, BLOB_STATUS_DATA, BLOB_STATUS_ERROR,
    BLOB_STATUS_NOT_FOUND, BLOB_STATUS_OK, FrameError, FrameReader, HOST_FRAME_VERSION,
    SQL_STATUS_BUSY, SQL_STATUS_CRYPTO_FAILED, SQL_STATUS_INVALID_INPUT, SQL_STATUS_IO,
    SQL_STATUS_OK, SQL_STATUS_UNAVAILABLE, grow, prefixed_len, put_bytes, put_count, put_sql_value,
    sql_value_len,
};

/// One synchronous blob host operation.
#[derive(Debug, Clone, Copy)]
pub enum BlobRequest<'a> {
    /// Reads the bytes stored under the key.
    Read,
    /// Stores these bytes under the key.
    Write(&'a [u8]),
    /// Removes the key.
    Delete,
}

/// Appends a frame body to `out` with `fill`, wiping what was written if it
/// fails so a rejected request never leaves bindings or plaintext behind.
///
/// # Errors
/// Returns the static frame reason reported by `fill` after zeroizing `out`.
pub fn fill_frame(
    out: &mut Vec<u8>,
    fill: impl FnOnce(&mut Vec<u8>) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    out.push(HOST_FRAME_VERSION);
    let filled = fill(out);
    if filled.is_err() {
        out.as_mut_slice().zeroize();
    }
    filled
}

/// Builds a frame in one allocation of exactly `size` bytes, so no partial
/// copy of it is left behind by a growing buffer.
fn build_frame(
    size: usize,
    fill: impl FnOnce(&mut Vec<u8>) -> Result<(), FrameError>,
) -> Result<Vec<u8>, FrameError> {
    let mut out = Vec::with_capacity(size);
    fill_frame(&mut out, fill)?;
    Ok(out)
}

fn sql_request_frame(query: &SqlQuery) -> Result<Vec<u8>, FrameError> {
    let mut size = grow(prefixed_len(query.sql.len())?, 5)?;
    for binding in &query.bindings {
        size = grow(size, sql_value_len(binding)?)?;
    }
    build_frame(size, |out| {
        put_bytes(out, query.sql.as_bytes())?;
        put_count(out, query.bindings.len())?;
        query
            .bindings
            .iter()
            .try_for_each(|binding| put_sql_value(out, binding))
    })
}

/// Encodes a [`SqlQuery`] as one `host_sql_exec` request frame.
///
/// # Errors
/// Returns [`PortError::InvalidInput`] if any binding is non-finite or exceeds frame limits.
pub fn encode_sql_request(query: &SqlQuery) -> Result<Vec<u8>, PortError> {
    sql_request_frame(query).map_err(|reason| PortError::InvalidInput(reason.to_owned()))
}

fn sql_response_rows(reader: &mut FrameReader<'_>) -> Result<SqlQueryResult, FrameError> {
    let rows_affected = reader.u64()?;
    let column_count = reader.count()?;
    // Every column name carries a 4-byte length and every cell a 1-byte tag,
    // so counts larger than the bytes left cannot be honest.
    if column_count > reader.remaining() / 4 {
        return Err("frame column count exceeds frame size");
    }
    let mut columns = Vec::with_capacity(column_count);
    for _ in 0..column_count {
        columns.push(reader.text()?.to_owned());
    }
    let row_count = reader.count()?;
    if column_count == 0 && row_count != 0 {
        return Err("frame has rows without columns");
    }
    let cell_count = row_count
        .checked_mul(column_count)
        .ok_or("frame cell count overflows")?;
    if cell_count > reader.remaining() {
        return Err("frame cell count exceeds frame size");
    }
    let mut rows = Vec::with_capacity(row_count);
    if row_count > 0 {
        // One layout for the response: its rows share the column names.
        let layout = SqlRowLayout::new(columns);
        let mut cells = Vec::with_capacity(column_count);
        for _ in 0..row_count {
            cells.clear();
            for _ in 0..column_count {
                cells.push(reader.sql_value()?);
            }
            rows.push(layout.row_from_cells(&mut cells));
        }
    }

    reader.finish()?;
    Ok(SqlQueryResult {
        rows,
        rows_affected,
    })
}

fn sql_response_frame(bytes: &[u8]) -> Result<Result<SqlQueryResult, PortError>, FrameError> {
    let mut reader = FrameReader::open(bytes)?;
    let status = reader.u8()?;
    if status == SQL_STATUS_OK {
        return sql_response_rows(&mut reader).map(Ok);
    }
    let kind: fn(String) -> PortError = match status {
        SQL_STATUS_BUSY => PortError::Busy,
        SQL_STATUS_IO => PortError::Io,
        SQL_STATUS_UNAVAILABLE => PortError::Unavailable,
        SQL_STATUS_INVALID_INPUT => PortError::InvalidInput,
        SQL_STATUS_CRYPTO_FAILED => PortError::CryptoFailed,
        _ => return Err("unknown SQL response status"),
    };
    let message = reader.text()?;
    reader.finish()?;
    Ok(Err(kind(message.to_owned())))
}

/// Decodes one `host_sql_exec` response frame into [`SqlQueryResult`] or the
/// [`PortError`] the host reported.
///
/// # Errors
/// Returns [`PortError::Io`] on malformed frames or the host-reported [`PortError`].
pub fn decode_sql_response(bytes: &[u8]) -> Result<SqlQueryResult, PortError> {
    sql_response_frame(bytes)
        .map_err(|reason| PortError::Io(format!("malformed host SQL response frame: {reason}")))?
}

fn blob_request_frame(request: BlobRequest<'_>, key: &str) -> Result<Vec<u8>, FrameError> {
    let mut size = grow(prefixed_len(key.len())?, 2)?;
    if let BlobRequest::Write(data) = request {
        size = grow(size, prefixed_len(data.len())?)?;
    }
    build_frame(size, |out| {
        out.push(match request {
            BlobRequest::Read => BLOB_OP_READ,
            BlobRequest::Write(_) => BLOB_OP_WRITE,
            BlobRequest::Delete => BLOB_OP_DELETE,
        });
        put_bytes(out, key.as_bytes())?;
        match request {
            BlobRequest::Write(data) => put_bytes(out, data),
            BlobRequest::Read | BlobRequest::Delete => Ok(()),
        }
    })
}

/// Encodes one `host_blob_op` request frame for `key`.
///
/// # Errors
/// Returns [`BlobError::Io`] if key or payload lengths exceed `u32` framing limits.
pub fn encode_blob_request(request: BlobRequest<'_>, key: &str) -> Result<Vec<u8>, BlobError> {
    blob_request_frame(request, key)
        .map_err(|reason| BlobError::Io(format!("failed to encode blob request: {reason}")))
}

/// What a well-formed `host_blob_op` response frame carries.
enum BlobReply<'a> {
    Done,
    Data(&'a [u8]),
    NotFound,
    Failed(&'a str),
}

fn blob_response_frame(bytes: &[u8]) -> Result<BlobReply<'_>, FrameError> {
    let mut reader = FrameReader::open(bytes)?;
    let reply = match reader.u8()? {
        BLOB_STATUS_OK => BlobReply::Done,
        BLOB_STATUS_DATA => BlobReply::Data(reader.bytes()?),
        BLOB_STATUS_NOT_FOUND => BlobReply::NotFound,
        BLOB_STATUS_ERROR => BlobReply::Failed(reader.text()?),
        _ => return Err("unknown blob response status"),
    };
    reader.finish()?;
    Ok(reply)
}

fn malformed_blob_response(reason: FrameError) -> BlobError {
    BlobError::Io(format!("malformed host blob response frame: {reason}"))
}

/// Decodes the response to a [`BlobRequest::Read`]: the stored bytes, or
/// `None` when the key is absent.
///
/// # Errors
/// Returns [`BlobError::Io`] on malformed frames or host-reported blob errors.
pub fn decode_blob_read_response(bytes: &[u8]) -> Result<Option<Vec<u8>>, BlobError> {
    match blob_response_frame(bytes).map_err(malformed_blob_response)? {
        BlobReply::Data(data) => Ok(Some(data.to_vec())),
        BlobReply::NotFound => Ok(None),
        BlobReply::Failed(message) => Err(BlobError::Io(message.to_owned())),
        BlobReply::Done => Err(malformed_blob_response("read response carries no data")),
    }
}

/// Decodes the response to a [`BlobRequest::Write`] or [`BlobRequest::Delete`].
///
/// # Errors
/// Returns [`BlobError::Io`] on malformed frames or host-reported blob errors.
pub fn decode_blob_ack_response(bytes: &[u8]) -> Result<(), BlobError> {
    match blob_response_frame(bytes).map_err(malformed_blob_response)? {
        BlobReply::Done => Ok(()),
        BlobReply::Failed(message) => Err(BlobError::Io(message.to_owned())),
        BlobReply::Data(_) => Err(malformed_blob_response("unexpected data in response")),
        BlobReply::NotFound => Err(malformed_blob_response("unexpected not-found response")),
    }
}
