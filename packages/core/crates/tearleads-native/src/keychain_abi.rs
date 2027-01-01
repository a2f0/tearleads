//! C ABI entry points for native OS credential storage (macOS Security.framework
//! Keychain, Linux pure-Rust D-Bus Secret Service, and Windows Credential Manager).

use tearleads_host::error::HostError;
use tearleads_host::keychain::validate_label;
use zeroize::Zeroizing;

use crate::buffer::{AbiError, answer, read_input_slice};

fn keychain_error(err: HostError) -> AbiError {
    match err {
        HostError::Keychain { kind, message } => AbiError::new(kind, message),
        other => AbiError::new("keychain", other.to_string()),
    }
}

#[allow(unsafe_code)]
unsafe fn read_keychain_label<'a>(
    ptr_in: *const u8,
    len: u64,
    field: &str,
) -> Result<&'a str, AbiError> {
    // SAFETY: Forwarded from C ABI entry point under caller pointer contract.
    let bytes = unsafe { read_input_slice(ptr_in, len)? };
    let text = std::str::from_utf8(bytes)
        .map_err(|_| AbiError::invalid(format!("Keychain {field} must be valid UTF-8.")))?;
    validate_label(text, field).map_err(keychain_error)?;
    Ok(text)
}

/// Clears the flag that an entry point sets once it knows its answer.
#[allow(unsafe_code)]
unsafe fn clear_flag<'a>(flag: *mut u8, name: &str) -> Result<&'a mut u8, AbiError> {
    if flag.is_null() {
        return Err(AbiError::invalid(format!("Null {name} pointer.")));
    }
    // SAFETY: The caller passes a writable pointer, which may be uninitialized: it is written
    // before there is a reference to it.
    unsafe {
        flag.write(0);
        Ok(&mut *flag)
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod platform {
    use tearleads_host::keychain::{KeychainBackend as _, OsKeychain};
    use zeroize::Zeroizing;

    use super::{AbiError, keychain_error};

    pub(super) fn get(
        service: &str,
        account: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, AbiError> {
        OsKeychain.get(service, account).map_err(keychain_error)
    }

    pub(super) fn set(service: &str, account: &str, secret: &[u8]) -> Result<(), AbiError> {
        OsKeychain
            .set(service, account, secret)
            .map_err(keychain_error)
    }

    pub(super) fn delete(service: &str, account: &str) -> Result<bool, AbiError> {
        OsKeychain.delete(service, account).map_err(keychain_error)
    }
}

#[cfg(target_os = "windows")]
use crate::keychain_windows::platform;

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
mod platform {
    use zeroize::Zeroizing;

    use super::AbiError;

    const UNSUPPORTED: &str = "Native OS keychain is supported on macOS, Linux, and Windows only.";

    pub(super) fn get(
        _service: &str,
        _account: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, AbiError> {
        Err(AbiError::new("unavailable", UNSUPPORTED))
    }

    pub(super) fn set(_service: &str, _account: &str, _secret: &[u8]) -> Result<(), AbiError> {
        Err(AbiError::new("unavailable", UNSUPPORTED))
    }

    pub(super) fn delete(_service: &str, _account: &str) -> Result<bool, AbiError> {
        Err(AbiError::new("unavailable", UNSUPPORTED))
    }
}

/// Reads a generic password secret from the native OS keychain.
///
/// On `STATUS_OK`, `*out_found` is set to `1` when found (with secret bytes
/// written to `(out_ptr, out_len)`, released via `tearleads_native_free`) or `0`
/// when absent.
///
/// # Safety
/// `service` and `account` slices must reference valid readable memory;
/// `out_found`, `out_ptr`, and `out_len` must be valid writable pointers.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_keychain_get(
    service_ptr: *const u8,
    service_len: u64,
    account_ptr: *const u8,
    account_len: u64,
    out_found: *mut u8,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading validated slices and writing caller outputs.
    unsafe {
        answer(out_ptr, out_len, || {
            let found = clear_flag(out_found, "out_found")?;
            let service = read_keychain_label(service_ptr, service_len, "service")?;
            let account = read_keychain_label(account_ptr, account_len, "account")?;
            let Some(mut secret) = platform::get(service, account)? else {
                return Ok(Vec::new());
            };
            *found = 1;
            Ok(core::mem::take(&mut *secret))
        })
    }
}

/// Creates or replaces a generic password secret in the native OS keychain.
///
/// # Safety
/// All input slices must reference valid readable memory (or `(null, 0)` for an
/// empty secret); `out_ptr` and `out_len` must be valid writable pointers.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_keychain_set(
    service_ptr: *const u8,
    service_len: u64,
    account_ptr: *const u8,
    account_len: u64,
    secret_ptr: *const u8,
    secret_len: u64,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading validated slices and writing caller outputs.
    unsafe {
        answer(out_ptr, out_len, || {
            let service = read_keychain_label(service_ptr, service_len, "service")?;
            let account = read_keychain_label(account_ptr, account_len, "account")?;
            let secret = Zeroizing::new(read_input_slice(secret_ptr, secret_len)?.to_vec());
            platform::set(service, account, &secret)?;
            Ok(Vec::new())
        })
    }
}

/// Deletes a generic password secret from the native OS keychain.
///
/// On `STATUS_OK`, `*out_deleted` is set to `1` when an item was removed or `0`
/// when no matching item existed.
///
/// # Safety
/// `service` and `account` slices must reference valid readable memory;
/// `out_deleted`, `out_ptr`, and `out_len` must be valid writable pointers.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_keychain_delete(
    service_ptr: *const u8,
    service_len: u64,
    account_ptr: *const u8,
    account_len: u64,
    out_deleted: *mut u8,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading validated slices and writing caller outputs.
    unsafe {
        answer(out_ptr, out_len, || {
            let deleted = clear_flag(out_deleted, "out_deleted")?;
            let service = read_keychain_label(service_ptr, service_len, "service")?;
            let account = read_keychain_label(account_ptr, account_len, "account")?;
            *deleted = u8::from(platform::delete(service, account)?);
            Ok(Vec::new())
        })
    }
}

#[cfg(test)]
#[path = "keychain_abi_tests.rs"]
mod tests;
