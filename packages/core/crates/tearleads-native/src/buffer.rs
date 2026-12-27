//! FFI buffer allocation, zeroizing deallocation, input validation, and panic boundary helpers.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::ptr;

use serde_json::{Map, Value};
use zeroize::Zeroize;

/// Status code returned when an FFI call succeeds.
pub(crate) const STATUS_OK: i32 = 0;
/// Status code returned when an FFI call fails with a structured error payload.
pub(crate) const STATUS_ERROR: i32 = 1;
/// Status code returned when a Rust panic is caught at the FFI boundary.
pub(crate) const STATUS_PANIC: i32 = 2;

/// Writes `bytes` into an owned heap buffer returned via `(out_ptr, out_len)`.
///
/// The caller must release non-empty allocations with [`free_output_buffer`].
#[allow(unsafe_code)]
pub(crate) unsafe fn write_output_buffer(mut bytes: Vec<u8>, out_ptr: *mut u64, out_len: *mut u64) {
    if out_ptr.is_null() || out_len.is_null() {
        bytes.zeroize();
        return;
    }
    if bytes.is_empty() {
        bytes.zeroize();
        // SAFETY: Caller passed valid non-null writable pointers.
        unsafe {
            *out_ptr = 0;
            *out_len = 0;
        }
        return;
    }
    let boxed: Box<[u8]> = if bytes.capacity() == bytes.len() {
        bytes.into_boxed_slice()
    } else {
        // Copy into an exact-size allocation first, then zeroize the oversized
        // `Vec` before dropping it so plaintext/key bytes never linger in freed
        // allocator memory when `into_boxed_slice()` would shrink-reallocate.
        let exact = Box::<[u8]>::from(bytes.as_slice());
        bytes.zeroize();
        exact
    };
    let len = boxed.len();
    let raw = Box::into_raw(boxed).cast::<u8>();
    let addr = raw.expose_provenance();
    // SAFETY: Caller passed valid non-null writable pointers.
    unsafe {
        *out_ptr = u64::try_from(addr).unwrap_or(0);
        *out_len = u64::try_from(len).unwrap_or(0);
    }
}

/// Zeroizes and frees a buffer previously returned by [`write_output_buffer`].
#[allow(unsafe_code)]
pub(crate) unsafe fn free_output_buffer(ptr_addr: u64, len: u64) {
    if ptr_addr == 0 || len == 0 {
        return;
    }
    let Ok(addr) = usize::try_from(ptr_addr) else {
        return;
    };
    let Ok(byte_len) = usize::try_from(len) else {
        return;
    };
    let raw_ptr = ptr::with_exposed_provenance_mut::<u8>(addr);
    let slice_ptr = ptr::slice_from_raw_parts_mut(raw_ptr, byte_len);
    // SAFETY: `(ptr_addr, len)` originated from `write_output_buffer` via `Box::into_raw`.
    let mut boxed = unsafe { Box::from_raw(slice_ptr) };
    boxed.zeroize();
}

/// Reads an immutable byte slice passed across the C ABI.
#[allow(unsafe_code)]
pub(crate) unsafe fn read_input_slice<'a>(ptr_in: *const u8, len: u64) -> Result<&'a [u8], String> {
    let byte_len = usize::try_from(len).map_err(|_| "Input buffer length overflow.".to_owned())?;
    if byte_len == 0 {
        return Ok(&[]);
    }
    if ptr_in.is_null() {
        return Err("Null input pointer with non-zero length.".to_owned());
    }
    // SAFETY: Caller guarantees `ptr_in` is valid for `byte_len` readable bytes during the call.
    Ok(unsafe { std::slice::from_raw_parts(ptr_in, byte_len) })
}

/// Encodes a structured JSON error payload into `(out_ptr, out_len)`.
#[allow(unsafe_code)]
pub(crate) unsafe fn write_error_json(
    kind: &str,
    message: &str,
    sqlite_message: Option<&str>,
    out_ptr: *mut u64,
    out_len: *mut u64,
) {
    let mut obj = Map::new();
    obj.insert("kind".to_owned(), Value::String(kind.to_owned()));
    obj.insert("message".to_owned(), Value::String(message.to_owned()));
    if let Some(sqlite_msg) = sqlite_message {
        obj.insert(
            "sqliteMessage".to_owned(),
            Value::String(sqlite_msg.to_owned()),
        );
    }
    let bytes = serde_json::to_vec(&Value::Object(obj)).unwrap_or_default();
    // SAFETY: Forwards caller output pointers to `write_output_buffer`.
    unsafe {
        write_output_buffer(bytes, out_ptr, out_len);
    }
}

/// Runs `work` inside a `catch_unwind` boundary so Rust panics never unwind across C FFI.
#[allow(unsafe_code)]
pub(crate) unsafe fn ffi_guard<F>(out_err_ptr: *mut u64, out_err_len: *mut u64, work: F) -> i32
where
    F: FnOnce() -> i32,
{
    if let Ok(status) = catch_unwind(AssertUnwindSafe(work)) {
        status
    } else {
        // SAFETY: Forwards caller output pointers to `write_error_json`.
        unsafe {
            write_error_json(
                "panic",
                "Internal panic inside tearleads-native.",
                None,
                out_err_ptr,
                out_err_len,
            );
        }
        STATUS_PANIC
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic,
    unsafe_code
)]
mod tests {
    use super::*;
    use crate::engine_tests::take_bytes;

    #[test]
    fn write_and_free_output_buffer_handles_exact_oversized_empty_and_null_outs() {
        // Exact-capacity Vec round-trip.
        let mut out_ptr = 0_u64;
        let mut out_len = 0_u64;
        let exact = vec![0xAA_u8, 0xBB, 0xCC, 0xDD];
        assert_eq!(exact.capacity(), exact.len());
        unsafe { write_output_buffer(exact, &raw mut out_ptr, &raw mut out_len) };
        assert_ne!(out_ptr, 0);
        assert_eq!(out_len, 4);
        assert_eq!(take_bytes(out_ptr, out_len), vec![0xAA, 0xBB, 0xCC, 0xDD]);

        // Over-capacity Vec triggers shrink-copy + zeroization of original backing store.
        let mut oversized = Vec::with_capacity(64);
        oversized.extend_from_slice(b"secret-key-material");
        assert!(oversized.capacity() > oversized.len());
        out_ptr = 0;
        out_len = 0;
        unsafe { write_output_buffer(oversized, &raw mut out_ptr, &raw mut out_len) };
        assert_ne!(out_ptr, 0);
        assert_eq!(out_len, 19);
        assert_eq!(take_bytes(out_ptr, out_len), b"secret-key-material");

        // Empty Vec zeroes caller outputs without allocating.
        out_ptr = 123;
        out_len = 456;
        unsafe { write_output_buffer(Vec::new(), &raw mut out_ptr, &raw mut out_len) };
        assert_eq!(out_ptr, 0);
        assert_eq!(out_len, 0);

        // Null output pointers zeroize and drop without dereferencing.
        unsafe { write_output_buffer(vec![1, 2, 3], ptr::null_mut(), &raw mut out_len) };
        unsafe { write_output_buffer(vec![1, 2, 3], &raw mut out_ptr, ptr::null_mut()) };
        unsafe { write_output_buffer(vec![1, 2, 3], ptr::null_mut(), ptr::null_mut()) };

        // Freeing zero address or zero length is a safe no-op.
        unsafe { free_output_buffer(0, 0) };
        unsafe { free_output_buffer(0, 16) };
        unsafe { free_output_buffer(0x1000, 0) };
    }

    #[test]
    fn read_input_slice_validates_null_empty_and_valid_ranges() {
        let empty = unsafe { read_input_slice(ptr::null(), 0) }.unwrap();
        assert_eq!(empty, b"");

        let data = [10_u8, 20, 30, 40];
        let empty_non_null = unsafe { read_input_slice(data.as_ptr(), 0) }.unwrap();
        assert_eq!(empty_non_null, b"");

        let slice = unsafe { read_input_slice(data.as_ptr(), 4) }.unwrap();
        assert_eq!(slice, &data);

        let err = unsafe { read_input_slice(ptr::null(), 1) }.unwrap_err();
        assert!(err.contains("Null input pointer"));
    }

    #[test]
    fn write_error_json_and_ffi_guard_handle_ok_error_and_panic() {
        let mut out_ptr = 0_u64;
        let mut out_len = 0_u64;
        unsafe {
            write_error_json(
                "sqlite",
                "constraint failed",
                Some("UNIQUE constraint"),
                &raw mut out_ptr,
                &raw mut out_len,
            );
        }
        let parsed: Value = serde_json::from_slice(&take_bytes(out_ptr, out_len)).unwrap();
        assert_eq!(parsed["kind"], "sqlite");
        assert_eq!(parsed["message"], "constraint failed");
        assert_eq!(parsed["sqliteMessage"], "UNIQUE constraint");

        let ok_rc = unsafe { ffi_guard(&raw mut out_ptr, &raw mut out_len, || STATUS_OK) };
        assert_eq!(ok_rc, STATUS_OK);

        out_ptr = 0;
        out_len = 0;
        let panic_rc = unsafe {
            ffi_guard(&raw mut out_ptr, &raw mut out_len, || -> i32 {
                panic!("simulated ffi panic")
            })
        };
        assert_eq!(panic_rc, STATUS_PANIC);
        let panic_json: Value = serde_json::from_slice(&take_bytes(out_ptr, out_len)).unwrap();
        assert_eq!(panic_json["kind"], "panic");

        // Panic with null output pointers must still unwind safely without UB.
        let null_panic_rc = unsafe {
            ffi_guard(ptr::null_mut(), ptr::null_mut(), || -> i32 {
                panic!("simulated ffi panic with null outputs")
            })
        };
        assert_eq!(null_panic_rc, STATUS_PANIC);
    }
}
