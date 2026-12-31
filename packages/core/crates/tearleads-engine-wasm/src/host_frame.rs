//! Versioned little-endian binary frame primitives for the `host_sql_exec`
//! and `host_blob_op` imports, mirrored byte for byte by
//! `packages/core/src/engine-wasm/engineWasmFrame.ts`.
//!
//! Every frame starts with [`HOST_FRAME_VERSION`]. Lengths and counts are
//! `u32`, integers `i64`, reals IEEE-754 `f64`, all little-endian. Decoders
//! bounds-check every read, reject unknown versions, tags, and statuses, and
//! require a frame to be consumed exactly (no trailing bytes).

use tearleads_client::ports::SqlValue;

/// Wire version shared by all four host frames.
pub(crate) const HOST_FRAME_VERSION: u8 = 2;

pub(crate) const TAG_NULL: u8 = 0;
pub(crate) const TAG_INTEGER: u8 = 1;
pub(crate) const TAG_REAL: u8 = 2;
pub(crate) const TAG_TEXT: u8 = 3;
pub(crate) const TAG_BLOB: u8 = 4;

pub(crate) const SQL_STATUS_OK: u8 = 0;
pub(crate) const SQL_STATUS_BUSY: u8 = 1;
pub(crate) const SQL_STATUS_IO: u8 = 2;
pub(crate) const SQL_STATUS_UNAVAILABLE: u8 = 3;
pub(crate) const SQL_STATUS_INVALID_INPUT: u8 = 4;
pub(crate) const SQL_STATUS_CRYPTO_FAILED: u8 = 5;
pub(crate) const SQL_STATUS_STORAGE_FULL: u8 = 6;

pub(crate) const BLOB_OP_READ: u8 = 0;
pub(crate) const BLOB_OP_WRITE: u8 = 1;
pub(crate) const BLOB_OP_DELETE: u8 = 2;

pub(crate) const BLOB_STATUS_OK: u8 = 0;
pub(crate) const BLOB_STATUS_DATA: u8 = 1;
pub(crate) const BLOB_STATUS_NOT_FOUND: u8 = 2;
pub(crate) const BLOB_STATUS_ERROR: u8 = 3;
pub(crate) const BLOB_STATUS_STORAGE_FULL: u8 = 4;

/// Static reason a frame could not be encoded or decoded.
pub(crate) type FrameError = &'static str;

pub(crate) const NON_FINITE_REAL: FrameError = "SQL real binding must be finite";
const TRUNCATED: FrameError = "frame is truncated";
const FIELD_TOO_LONG: FrameError = "frame field exceeds u32 length";

/// Bounds-checked cursor over one received frame.
#[derive(Debug)]
pub(crate) struct FrameReader<'a> {
    bytes: &'a [u8],
}

impl<'a> FrameReader<'a> {
    /// Starts reading `bytes` after checking the leading version byte.
    pub(crate) fn open(bytes: &'a [u8]) -> Result<Self, FrameError> {
        let mut reader = Self { bytes };
        if reader.u8()? == HOST_FRAME_VERSION {
            Ok(reader)
        } else {
            Err("unsupported frame version")
        }
    }

    pub(crate) const fn remaining(&self) -> usize {
        self.bytes.len()
    }

    fn take(&mut self, len: usize) -> Result<&'a [u8], FrameError> {
        let (head, tail) = self.bytes.split_at_checked(len).ok_or(TRUNCATED)?;
        self.bytes = tail;
        Ok(head)
    }

    fn array<const N: usize>(&mut self) -> Result<[u8; N], FrameError> {
        <[u8; N]>::try_from(self.take(N)?).map_err(|_| TRUNCATED)
    }

    pub(crate) fn u8(&mut self) -> Result<u8, FrameError> {
        Ok(u8::from_le_bytes(self.array()?))
    }

    pub(crate) fn u32(&mut self) -> Result<u32, FrameError> {
        Ok(u32::from_le_bytes(self.array()?))
    }

    pub(crate) fn u64(&mut self) -> Result<u64, FrameError> {
        Ok(u64::from_le_bytes(self.array()?))
    }

    /// Reads a `u32` count, as a `usize`.
    pub(crate) fn count(&mut self) -> Result<usize, FrameError> {
        usize::try_from(self.u32()?).map_err(|_| FIELD_TOO_LONG)
    }

    /// Reads one `u32`-length-prefixed byte string.
    pub(crate) fn bytes(&mut self) -> Result<&'a [u8], FrameError> {
        let len = self.count()?;
        self.take(len)
    }

    /// Reads one `u32`-length-prefixed strict UTF-8 string.
    pub(crate) fn text(&mut self) -> Result<&'a str, FrameError> {
        core::str::from_utf8(self.bytes()?).map_err(|_| "frame text is not UTF-8")
    }

    /// Reads one tagged SQL value.
    pub(crate) fn sql_value(&mut self) -> Result<SqlValue, FrameError> {
        match self.u8()? {
            TAG_NULL => Ok(SqlValue::Null),
            TAG_INTEGER => Ok(SqlValue::Integer(i64::from_le_bytes(self.array()?))),
            TAG_REAL => {
                let real = f64::from_le_bytes(self.array()?);
                if real.is_finite() {
                    Ok(SqlValue::Real(real))
                } else {
                    Err("frame real is not finite")
                }
            }
            TAG_TEXT => Ok(SqlValue::Text(self.text()?.to_owned())),
            TAG_BLOB => Ok(SqlValue::Blob(self.bytes()?.to_vec())),
            _ => Err("unknown SQL value tag"),
        }
    }

    /// Requires the frame to have been consumed exactly.
    pub(crate) const fn finish(&self) -> Result<(), FrameError> {
        if self.bytes.is_empty() {
            Ok(())
        } else {
            Err("frame has trailing bytes")
        }
    }
}

/// Adds `extra` to a running frame size.
pub(crate) fn grow(size: usize, extra: usize) -> Result<usize, FrameError> {
    size.checked_add(extra).ok_or(FIELD_TOO_LONG)
}

/// Encoded size of one `u32`-length-prefixed byte string of `len` bytes.
pub(crate) fn prefixed_len(len: usize) -> Result<usize, FrameError> {
    let _ = u32::try_from(len).map_err(|_| FIELD_TOO_LONG)?;
    grow(len, 4)
}

/// Encoded size of one tagged SQL value; rejects non-finite reals so an
/// encoder sized by it never writes a partial frame.
pub(crate) fn sql_value_len(value: &SqlValue) -> Result<usize, FrameError> {
    match value {
        SqlValue::Null => Ok(1),
        SqlValue::Integer(_) => Ok(9),
        SqlValue::Real(real) if real.is_finite() => Ok(9),
        SqlValue::Real(_) => Err(NON_FINITE_REAL),
        SqlValue::Text(text) => grow(prefixed_len(text.len())?, 1),
        SqlValue::Blob(bytes) => grow(prefixed_len(bytes.len())?, 1),
    }
}

/// Appends a `u32` count.
pub(crate) fn put_count(out: &mut Vec<u8>, count: usize) -> Result<(), FrameError> {
    let count = u32::try_from(count).map_err(|_| FIELD_TOO_LONG)?;
    out.extend_from_slice(&count.to_le_bytes());
    Ok(())
}

/// Appends one `u32`-length-prefixed byte string.
pub(crate) fn put_bytes(out: &mut Vec<u8>, bytes: &[u8]) -> Result<(), FrameError> {
    put_count(out, bytes.len())?;
    out.extend_from_slice(bytes);
    Ok(())
}

/// Appends one tagged SQL value.
pub(crate) fn put_sql_value(out: &mut Vec<u8>, value: &SqlValue) -> Result<(), FrameError> {
    match value {
        SqlValue::Null => out.push(TAG_NULL),
        SqlValue::Integer(int) => {
            out.push(TAG_INTEGER);
            out.extend_from_slice(&int.to_le_bytes());
        }
        SqlValue::Real(real) => {
            if !real.is_finite() {
                return Err(NON_FINITE_REAL);
            }
            out.push(TAG_REAL);
            out.extend_from_slice(&real.to_le_bytes());
        }
        SqlValue::Text(text) => {
            out.push(TAG_TEXT);
            put_bytes(out, text.as_bytes())?;
        }
        SqlValue::Blob(bytes) => {
            out.push(TAG_BLOB);
            put_bytes(out, bytes)?;
        }
    }
    Ok(())
}
