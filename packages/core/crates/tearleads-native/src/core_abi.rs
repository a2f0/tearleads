//! C ABI entry points for native Rust Protobuf RPC dispatch (`tearleads-ffi`)
//! and hardware-accelerated bulk AES-256-GCM cryptography (`NativeBulkCrypto`).

use tearleads_client::ports::BulkCryptoPort;
use tearleads_ffi::native_crypto::NativeBulkCrypto;

use crate::buffer::{answer, read_input_slice};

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
    unsafe { answer(out_ptr, out_len, || Ok(tearleads_core::CORE_VERSION.into())) }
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
        answer(out_ptr, out_len, || {
            let request = read_input_slice(req_ptr, req_len)?;
            Ok(tearleads_ffi::dispatch_owned_bytes(request.to_vec()))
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
        answer(out_ptr, out_len, || {
            let key = read_input_slice(key_ptr, key_len)?;
            let iv = read_input_slice(iv_ptr, iv_len)?;
            let aad = read_input_slice(aad_ptr, aad_len)?;
            let plaintext = read_input_slice(plaintext_ptr, plaintext_len)?;
            Ok(NativeBulkCrypto::new().aes_256_gcm_seal(key, iv, aad, plaintext)?)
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
        answer(out_ptr, out_len, || {
            let key = read_input_slice(key_ptr, key_len)?;
            let iv = read_input_slice(iv_ptr, iv_len)?;
            let aad = read_input_slice(aad_ptr, aad_len)?;
            let ciphertext = read_input_slice(ciphertext_ptr, ciphertext_len)?;
            Ok(NativeBulkCrypto::new().aes_256_gcm_open(key, iv, aad, ciphertext)?)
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
        answer(out_ptr, out_len, || {
            let key = read_input_slice(key_ptr, key_len)?;
            let base_iv = read_input_slice(base_iv_ptr, base_iv_len)?;
            let file_header = read_input_slice(file_header_ptr, file_header_len)?;
            let chunk_header = read_input_slice(chunk_header_ptr, chunk_header_len)?;
            let plaintext = read_input_slice(plaintext_ptr, plaintext_len)?;
            Ok(NativeBulkCrypto::new().seal_backup_chunk(
                key,
                base_iv,
                chunk_index,
                file_header,
                chunk_header,
                plaintext,
            )?)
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
        answer(out_ptr, out_len, || {
            let key = read_input_slice(key_ptr, key_len)?;
            let base_iv = read_input_slice(base_iv_ptr, base_iv_len)?;
            let file_header = read_input_slice(file_header_ptr, file_header_len)?;
            let chunk_header = read_input_slice(chunk_header_ptr, chunk_header_len)?;
            let ciphertext = read_input_slice(ciphertext_ptr, ciphertext_len)?;
            let mut plaintext = NativeBulkCrypto::new().open_backup_chunk(
                key,
                base_iv,
                chunk_index,
                file_header,
                chunk_header,
                ciphertext,
            )?;
            Ok(core::mem::take(&mut *plaintext))
        })
    }
}
