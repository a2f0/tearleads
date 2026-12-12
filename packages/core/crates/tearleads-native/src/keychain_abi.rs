//! C ABI entry points for native OS credential storage (macOS Security.framework
//! Keychain, Linux pure-Rust D-Bus Secret Service, and Windows Credential Manager).

use zeroize::Zeroizing;

use crate::buffer::{
    STATUS_ERROR, STATUS_OK, ffi_guard, read_input_slice, write_error_json, write_output_buffer,
};

// Only a desktop OS credential store reports `Locked` or `Keychain`; mobile
// builds (iOS, Android) answer every call with `Unavailable`.
#[derive(Debug)]
pub(crate) enum KeychainError {
    Invalid(String),
    #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
    Locked(String),
    Unavailable(String),
    #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
    Keychain(String),
}

impl KeychainError {
    const fn kind(&self) -> &'static str {
        match self {
            Self::Invalid(_) => "invalid",
            #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
            Self::Locked(_) => "locked",
            Self::Unavailable(_) => "unavailable",
            #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
            Self::Keychain(_) => "keychain",
        }
    }

    fn message(&self) -> &str {
        match self {
            Self::Invalid(msg) | Self::Unavailable(msg) => msg,
            #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
            Self::Locked(msg) | Self::Keychain(msg) => msg,
        }
    }
}

#[allow(unsafe_code)]
unsafe fn write_keychain_error(err: &KeychainError, out_ptr: *mut u64, out_len: *mut u64) -> i32 {
    // SAFETY: Caller supplies valid writable pointers (or null).
    unsafe {
        write_error_json(err.kind(), err.message(), None, out_ptr, out_len);
    }
    STATUS_ERROR
}

#[allow(unsafe_code)]
unsafe fn read_keychain_label<'a>(
    ptr_in: *const u8,
    len: u64,
    field: &str,
) -> Result<&'a str, KeychainError> {
    // SAFETY: Forwarded from C ABI entry point under caller pointer contract.
    let bytes = unsafe { read_input_slice(ptr_in, len) }.map_err(KeychainError::Invalid)?;
    let text = std::str::from_utf8(bytes)
        .map_err(|_| KeychainError::Invalid(format!("Keychain {field} must be valid UTF-8.")))?;
    if text.is_empty() {
        return Err(KeychainError::Invalid(format!(
            "Keychain {field} must be non-empty."
        )));
    }
    if text.as_bytes().contains(&0) {
        return Err(KeychainError::Invalid(format!(
            "Keychain {field} must not contain NUL bytes."
        )));
    }
    Ok(text)
}

#[cfg(target_os = "macos")]
mod platform {
    use security_framework::base::Error as SecurityError;
    use security_framework::passwords::{
        PasswordOptions, delete_generic_password, generic_password, set_generic_password,
    };
    use zeroize::Zeroizing;

    use super::KeychainError;

    // Security.framework OSStatus constants (from <Security/SecBase.h>).
    const ERR_SEC_USER_CANCELED: i32 = -128;
    const ERR_SEC_INVALID_OWNER_EDIT: i32 = -25244;
    const ERR_SEC_AUTH_FAILED: i32 = -25293;
    const ERR_SEC_NO_SUCH_KEYCHAIN: i32 = -25294;
    const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
    const ERR_SEC_INTERACTION_NOT_ALLOWED: i32 = -25308;

    pub(super) fn map_error(err: SecurityError) -> KeychainError {
        let code = err.code();
        let detail = format!("Keychain OSStatus {code}: {err}");
        match code {
            ERR_SEC_INTERACTION_NOT_ALLOWED => KeychainError::Locked(format!(
                "{detail} (Keychain is locked, or this item is owned by another executable)"
            )),
            ERR_SEC_AUTH_FAILED | ERR_SEC_USER_CANCELED => KeychainError::Locked(detail),
            ERR_SEC_NO_SUCH_KEYCHAIN => KeychainError::Unavailable(detail),
            ERR_SEC_INVALID_OWNER_EDIT => KeychainError::Keychain(format!(
                "{detail} (existing item is owned by another application; delete it in Keychain Access or with `security delete-generic-password` and retry)"
            )),
            _ => KeychainError::Keychain(detail),
        }
    }

    pub(super) fn get(
        service: &str,
        account: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, KeychainError> {
        let options = PasswordOptions::new_generic_password(service, account);
        match generic_password(options) {
            Ok(secret) => Ok(Some(Zeroizing::new(secret))),
            Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
            Err(err) => Err(map_error(err)),
        }
    }

    pub(super) fn set(service: &str, account: &str, secret: &[u8]) -> Result<(), KeychainError> {
        set_generic_password(service, account, secret).map_err(map_error)
    }

    pub(super) fn delete(service: &str, account: &str) -> Result<bool, KeychainError> {
        match delete_generic_password(service, account) {
            Ok(()) => Ok(true),
            Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(false),
            Err(err) => Err(map_error(err)),
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::collections::HashMap;

    use secret_service::blocking::SecretService;
    use secret_service::{EncryptionType, Error};
    use zeroize::Zeroizing;

    use super::KeychainError;

    pub(super) fn map_error(err: &Error) -> KeychainError {
        match err {
            Error::Locked | Error::Prompt => KeychainError::Locked(err.to_string()),
            Error::Unavailable | Error::NoResult | Error::PromptDisconnected => {
                KeychainError::Unavailable(err.to_string())
            }
            _ => KeychainError::Keychain(err.to_string()),
        }
    }

    // Matches `Bun.secrets`'s `com.oven-sh.bun.Secret` libsecret schema
    // (`service` + `account` string attributes) so existing Linux keyring items
    // written before the native migration read back and replace cleanly.
    pub(super) fn item_attributes<'a>(
        service: &'a str,
        account: &'a str,
    ) -> HashMap<&'a str, &'a str> {
        HashMap::from([("service", service), ("account", account)])
    }

    pub(super) fn get(
        service_name: &str,
        account: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, KeychainError> {
        let ss = SecretService::connect(EncryptionType::Dh).map_err(|err| map_error(&err))?;
        let collection = ss.get_default_collection().map_err(|err| map_error(&err))?;
        // Non-prompting D-Bus `Locked` property check so a locked keyring fails
        // immediately instead of blocking the calling thread on a GUI dialog.
        collection
            .ensure_unlocked()
            .map_err(|err| map_error(&err))?;
        let items = collection
            .search_items(item_attributes(service_name, account))
            .map_err(|err| map_error(&err))?;
        let Some(item) = items.first() else {
            return Ok(None);
        };
        item.ensure_unlocked().map_err(|err| map_error(&err))?;
        let secret = item.get_secret().map_err(|err| map_error(&err))?;
        Ok(Some(Zeroizing::new(secret)))
    }

    pub(super) fn set(
        service_name: &str,
        account: &str,
        secret: &[u8],
    ) -> Result<(), KeychainError> {
        let ss = SecretService::connect(EncryptionType::Dh).map_err(|err| map_error(&err))?;
        let collection = ss.get_default_collection().map_err(|err| map_error(&err))?;
        collection
            .ensure_unlocked()
            .map_err(|err| map_error(&err))?;
        let label = format!("{service_name}:{account}");
        let created = collection
            .create_item(
                &label,
                item_attributes(service_name, account),
                secret,
                true,
                "text/plain",
            )
            .map_err(|err| map_error(&err))?;
        // Best-effort cleanup of any older duplicate entry (for example a legacy
        // `Bun.secrets` libsecret item carrying `xdg:schema`) after the new item
        // is safely stored; never fail a completed save if cleanup errors.
        if let Ok(matching) = collection.search_items(item_attributes(service_name, account)) {
            for item in &matching {
                if item.item_path != created.item_path {
                    let _ = item.delete();
                }
            }
        }
        Ok(())
    }

    pub(super) fn delete(service_name: &str, account: &str) -> Result<bool, KeychainError> {
        let ss = SecretService::connect(EncryptionType::Dh).map_err(|err| map_error(&err))?;
        let collection = ss.get_default_collection().map_err(|err| map_error(&err))?;
        collection
            .ensure_unlocked()
            .map_err(|err| map_error(&err))?;
        let items = collection
            .search_items(item_attributes(service_name, account))
            .map_err(|err| map_error(&err))?;
        if items.is_empty() {
            return Ok(false);
        }
        for item in &items {
            item.delete().map_err(|err| map_error(&err))?;
        }
        Ok(true)
    }
}

#[cfg(target_os = "windows")]
use crate::keychain_windows::platform;

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
mod platform {
    use zeroize::Zeroizing;

    use super::KeychainError;

    const UNSUPPORTED: &str = "Native OS keychain is supported on macOS, Linux, and Windows only.";

    pub(super) fn get(
        _service: &str,
        _account: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, KeychainError> {
        Err(KeychainError::Unavailable(UNSUPPORTED.to_owned()))
    }

    pub(super) fn set(_service: &str, _account: &str, _secret: &[u8]) -> Result<(), KeychainError> {
        Err(KeychainError::Unavailable(UNSUPPORTED.to_owned()))
    }

    pub(super) fn delete(_service: &str, _account: &str) -> Result<bool, KeychainError> {
        Err(KeychainError::Unavailable(UNSUPPORTED.to_owned()))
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
        ffi_guard(out_ptr, out_len, || {
            if out_found.is_null() {
                return write_keychain_error(
                    &KeychainError::Invalid("Null out_found pointer.".to_owned()),
                    out_ptr,
                    out_len,
                );
            }
            *out_found = 0;
            let service = match read_keychain_label(service_ptr, service_len, "service") {
                Ok(value) => value,
                Err(err) => return write_keychain_error(&err, out_ptr, out_len),
            };
            let account = match read_keychain_label(account_ptr, account_len, "account") {
                Ok(value) => value,
                Err(err) => return write_keychain_error(&err, out_ptr, out_len),
            };
            match platform::get(service, account) {
                Ok(Some(mut secret)) => {
                    *out_found = 1;
                    let owned = core::mem::take(&mut *secret);
                    write_output_buffer(owned, out_ptr, out_len);
                    STATUS_OK
                }
                Ok(None) => {
                    write_output_buffer(Vec::new(), out_ptr, out_len);
                    STATUS_OK
                }
                Err(err) => write_keychain_error(&err, out_ptr, out_len),
            }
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
        ffi_guard(out_ptr, out_len, || {
            let service = match read_keychain_label(service_ptr, service_len, "service") {
                Ok(value) => value,
                Err(err) => return write_keychain_error(&err, out_ptr, out_len),
            };
            let account = match read_keychain_label(account_ptr, account_len, "account") {
                Ok(value) => value,
                Err(err) => return write_keychain_error(&err, out_ptr, out_len),
            };
            let secret = match read_input_slice(secret_ptr, secret_len) {
                Ok(value) => Zeroizing::new(value.to_vec()),
                Err(msg) => {
                    return write_keychain_error(&KeychainError::Invalid(msg), out_ptr, out_len);
                }
            };
            match platform::set(service, account, secret.as_slice()) {
                Ok(()) => {
                    write_output_buffer(Vec::new(), out_ptr, out_len);
                    STATUS_OK
                }
                Err(err) => write_keychain_error(&err, out_ptr, out_len),
            }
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
        ffi_guard(out_ptr, out_len, || {
            if out_deleted.is_null() {
                return write_keychain_error(
                    &KeychainError::Invalid("Null out_deleted pointer.".to_owned()),
                    out_ptr,
                    out_len,
                );
            }
            *out_deleted = 0;
            let service = match read_keychain_label(service_ptr, service_len, "service") {
                Ok(value) => value,
                Err(err) => return write_keychain_error(&err, out_ptr, out_len),
            };
            let account = match read_keychain_label(account_ptr, account_len, "account") {
                Ok(value) => value,
                Err(err) => return write_keychain_error(&err, out_ptr, out_len),
            };
            match platform::delete(service, account) {
                Ok(deleted) => {
                    *out_deleted = u8::from(deleted);
                    write_output_buffer(Vec::new(), out_ptr, out_len);
                    STATUS_OK
                }
                Err(err) => write_keychain_error(&err, out_ptr, out_len),
            }
        })
    }
}

#[cfg(test)]
#[path = "keychain_abi_tests.rs"]
mod tests;
