//! C ABI entry points for native Rust Protobuf RPC dispatch (`tearleads-ffi`)
//! and hardware-accelerated bulk AES-256-GCM cryptography (`NativeBulkCrypto`).

use tearleads_client::ports::{BulkCryptoPort, PortError};
use tearleads_ffi::native_crypto::NativeBulkCrypto;

use crate::buffer::{
    STATUS_ERROR, STATUS_OK, ffi_guard, read_input_slice, write_error_json, write_output_buffer,
};

#[allow(unsafe_code)]
unsafe fn write_port_error(err: &PortError, out_ptr: *mut u64, out_len: *mut u64) -> i32 {
    let kind = match err {
        PortError::InvalidInput(_) => "invalid",
        PortError::CryptoFailed(_) => "crypto",
        PortError::Busy(_) => "busy",
        PortError::StorageFull(_) => "storage_full",
        PortError::Unavailable(_) => "unavailable",
        PortError::Io(_) | PortError::Network(_) => "io",
    };
    // SAFETY: Caller supplies valid output pointers (or null).
    unsafe {
        write_error_json(kind, &err.to_string(), None, out_ptr, out_len);
    }
    STATUS_ERROR
}

/// Writes the semantic version of `tearleads-core` as UTF-8 bytes into
/// `(out_ptr, out_len)`.
///
/// # Safety
/// `out_ptr` and `out_len` must be valid writable pointers.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_core_version(
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point writing caller output pointers.
    unsafe {
        ffi_guard(out_ptr, out_len, || {
            write_output_buffer(
                tearleads_core::CORE_VERSION.as_bytes().to_vec(),
                out_ptr,
                out_len,
            );
            STATUS_OK
        })
    }
}

/// Dispatches an encoded `tearleads.core.v1.RpcRequest` across `tearleads-core`,
/// `tearleads-client`, and `tearleads-viewmodels` via
/// [`tearleads_ffi::dispatch_owned_bytes`], wiping its owned copy of the
/// request buffer before returning the encoded `RpcResponse`.
///
/// # Safety
/// `req_ptr`/`req_len` must reference valid readable memory for the duration of
/// the call; `out_ptr` and `out_len` must be valid writable pointers.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_dispatch_rpc(
    req_ptr: *const u8,
    req_len: u64,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading validated input and writing caller outputs.
    unsafe {
        ffi_guard(out_ptr, out_len, || {
            let req_slice = match read_input_slice(req_ptr, req_len) {
                Ok(slice) => slice,
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_ptr, out_len);
                    return STATUS_ERROR;
                }
            };
            let response_bytes = tearleads_ffi::dispatch_owned_bytes(req_slice.to_vec());
            write_output_buffer(response_bytes, out_ptr, out_len);
            STATUS_OK
        })
    }
}

/// Seals `plaintext` using native hardware-accelerated AES-256-GCM (`NativeBulkCrypto`).
///
/// # Safety
/// All `(ptr, len)` input pairs must reference valid readable memory (or `(null, 0)`
/// when empty); `out_ptr` and `out_len` must be valid writable pointers.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_aead_seal(
    key_ptr: *const u8,
    key_len: u64,
    iv_ptr: *const u8,
    iv_len: u64,
    aad_ptr: *const u8,
    aad_len: u64,
    plaintext_ptr: *const u8,
    plaintext_len: u64,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading validated slices and writing caller outputs.
    unsafe {
        ffi_guard(out_ptr, out_len, || {
            let (key, iv, aad, plaintext) = match (
                read_input_slice(key_ptr, key_len),
                read_input_slice(iv_ptr, iv_len),
                read_input_slice(aad_ptr, aad_len),
                read_input_slice(plaintext_ptr, plaintext_len),
            ) {
                (Ok(k), Ok(i), Ok(a), Ok(p)) => (k, i, a, p),
                (Err(msg), _, _, _)
                | (_, Err(msg), _, _)
                | (_, _, Err(msg), _)
                | (_, _, _, Err(msg)) => {
                    write_error_json("invalid", &msg, None, out_ptr, out_len);
                    return STATUS_ERROR;
                }
            };
            match NativeBulkCrypto::new().aes_256_gcm_seal(key, iv, aad, plaintext) {
                Ok(ciphertext) => {
                    write_output_buffer(ciphertext, out_ptr, out_len);
                    STATUS_OK
                }
                Err(err) => write_port_error(&err, out_ptr, out_len),
            }
        })
    }
}

/// Opens and authenticates `ciphertext` using native AES-256-GCM (`NativeBulkCrypto`).
///
/// The returned output buffer is zeroized when the caller invokes `tearleads_native_free`.
///
/// # Safety
/// All `(ptr, len)` input pairs must reference valid readable memory (or `(null, 0)`
/// when empty); `out_ptr` and `out_len` must be valid writable pointers.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_aead_open(
    key_ptr: *const u8,
    key_len: u64,
    iv_ptr: *const u8,
    iv_len: u64,
    aad_ptr: *const u8,
    aad_len: u64,
    ciphertext_ptr: *const u8,
    ciphertext_len: u64,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading validated slices and writing caller outputs.
    unsafe {
        ffi_guard(out_ptr, out_len, || {
            let (key, iv, aad, ciphertext) = match (
                read_input_slice(key_ptr, key_len),
                read_input_slice(iv_ptr, iv_len),
                read_input_slice(aad_ptr, aad_len),
                read_input_slice(ciphertext_ptr, ciphertext_len),
            ) {
                (Ok(k), Ok(i), Ok(a), Ok(c)) => (k, i, a, c),
                (Err(msg), _, _, _)
                | (_, Err(msg), _, _)
                | (_, _, Err(msg), _)
                | (_, _, _, Err(msg)) => {
                    write_error_json("invalid", &msg, None, out_ptr, out_len);
                    return STATUS_ERROR;
                }
            };
            match NativeBulkCrypto::new().aes_256_gcm_open(key, iv, aad, ciphertext) {
                Ok(plaintext) => {
                    write_output_buffer(plaintext, out_ptr, out_len);
                    STATUS_OK
                }
                Err(err) => write_port_error(&err, out_ptr, out_len),
            }
        })
    }
}

/// Seals one `.tbu` v19 backup chunk directly in native Rust via
/// [`NativeBulkCrypto::seal_backup_chunk`].
///
/// # Safety
/// All `(ptr, len)` input pairs must reference valid readable memory (or `(null, 0)`
/// when empty); `out_ptr` and `out_len` must be valid writable pointers.
#[allow(unsafe_code, clippy::too_many_arguments)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_backup_chunk_seal(
    key_ptr: *const u8,
    key_len: u64,
    base_iv_ptr: *const u8,
    base_iv_len: u64,
    chunk_index: u32,
    file_header_ptr: *const u8,
    file_header_len: u64,
    chunk_header_ptr: *const u8,
    chunk_header_len: u64,
    plaintext_ptr: *const u8,
    plaintext_len: u64,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading validated slices and writing caller outputs.
    unsafe {
        ffi_guard(out_ptr, out_len, || {
            let (key, base_iv, file_header, chunk_header, plaintext) = match (
                read_input_slice(key_ptr, key_len),
                read_input_slice(base_iv_ptr, base_iv_len),
                read_input_slice(file_header_ptr, file_header_len),
                read_input_slice(chunk_header_ptr, chunk_header_len),
                read_input_slice(plaintext_ptr, plaintext_len),
            ) {
                (Ok(k), Ok(iv), Ok(fh), Ok(ch), Ok(pt)) => (k, iv, fh, ch, pt),
                (Err(msg), _, _, _, _)
                | (_, Err(msg), _, _, _)
                | (_, _, Err(msg), _, _)
                | (_, _, _, Err(msg), _)
                | (_, _, _, _, Err(msg)) => {
                    write_error_json("invalid", &msg, None, out_ptr, out_len);
                    return STATUS_ERROR;
                }
            };
            match NativeBulkCrypto::new().seal_backup_chunk(
                key,
                base_iv,
                chunk_index,
                file_header,
                chunk_header,
                plaintext,
            ) {
                Ok(ciphertext) => {
                    write_output_buffer(ciphertext, out_ptr, out_len);
                    STATUS_OK
                }
                Err(err) => write_port_error(&err, out_ptr, out_len),
            }
        })
    }
}

/// Opens and authenticates one `.tbu` v19 backup chunk directly in native Rust
/// via [`NativeBulkCrypto::open_backup_chunk`].
///
/// # Safety
/// All `(ptr, len)` input pairs must reference valid readable memory (or `(null, 0)`
/// when empty); `out_ptr` and `out_len` must be valid writable pointers.
#[allow(unsafe_code, clippy::too_many_arguments)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_backup_chunk_open(
    key_ptr: *const u8,
    key_len: u64,
    base_iv_ptr: *const u8,
    base_iv_len: u64,
    chunk_index: u32,
    file_header_ptr: *const u8,
    file_header_len: u64,
    chunk_header_ptr: *const u8,
    chunk_header_len: u64,
    ciphertext_ptr: *const u8,
    ciphertext_len: u64,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading validated slices and writing caller outputs.
    unsafe {
        ffi_guard(out_ptr, out_len, || {
            let (key, base_iv, file_header, chunk_header, ciphertext) = match (
                read_input_slice(key_ptr, key_len),
                read_input_slice(base_iv_ptr, base_iv_len),
                read_input_slice(file_header_ptr, file_header_len),
                read_input_slice(chunk_header_ptr, chunk_header_len),
                read_input_slice(ciphertext_ptr, ciphertext_len),
            ) {
                (Ok(k), Ok(iv), Ok(fh), Ok(ch), Ok(ct)) => (k, iv, fh, ch, ct),
                (Err(msg), _, _, _, _)
                | (_, Err(msg), _, _, _)
                | (_, _, Err(msg), _, _)
                | (_, _, _, Err(msg), _)
                | (_, _, _, _, Err(msg)) => {
                    write_error_json("invalid", &msg, None, out_ptr, out_len);
                    return STATUS_ERROR;
                }
            };
            match NativeBulkCrypto::new().open_backup_chunk(
                key,
                base_iv,
                chunk_index,
                file_header,
                chunk_header,
                ciphertext,
            ) {
                Ok(mut plaintext) => {
                    let owned = core::mem::take(&mut *plaintext);
                    write_output_buffer(owned, out_ptr, out_len);
                    STATUS_OK
                }
                Err(err) => write_port_error(&err, out_ptr, out_len),
            }
        })
    }
}
