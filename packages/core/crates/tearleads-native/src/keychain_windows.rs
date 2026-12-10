//! Windows Credential Manager (`CredReadW`/`CredWriteW`/`CredDeleteW`)
//! helpers and FFI adapter for [`crate::keychain_abi`].

use crate::keychain_abi::KeychainError;

/// Maximum secret byte length permitted by Windows Credential Manager (`5 * 512`).
pub(crate) const WINDOWS_MAX_CREDENTIAL_BLOB_BYTES: usize = 2560;

/// Win32 `ERROR_ACCESS_DENIED`.
pub(crate) const WIN32_ERROR_ACCESS_DENIED: u32 = 5;
/// Win32 `ERROR_INVALID_PARAMETER`.
pub(crate) const WIN32_ERROR_INVALID_PARAMETER: u32 = 87;
/// Win32 `ERROR_NO_SUCH_LOGON_SESSION`.
pub(crate) const WIN32_ERROR_NO_SUCH_LOGON_SESSION: u32 = 1312;

/// Encodes `(service, account)` into a collision-free Windows Credential Manager
/// `TargetName` by length-prefixing `service`.
#[must_use]
pub(crate) fn encode_windows_target_name(service: &str, account: &str) -> String {
    format!("tearleads:v1:{}:{service}:{account}", service.len())
}

/// Maps a Win32 error code returned by `GetLastError()` to [`KeychainError`].
#[must_use]
pub(crate) fn map_win32_error(code: u32, operation: &str) -> KeychainError {
    let detail = format!("Windows Credential Manager {operation} failed (Win32 error {code}).");
    match code {
        WIN32_ERROR_ACCESS_DENIED => KeychainError::Locked(detail),
        WIN32_ERROR_NO_SUCH_LOGON_SESSION => KeychainError::Unavailable(detail),
        WIN32_ERROR_INVALID_PARAMETER => KeychainError::Invalid(detail),
        _ => KeychainError::Keychain(detail),
    }
}

#[cfg(target_os = "windows")]
pub(crate) mod platform {
    use std::ptr;

    use windows_sys::Win32::Foundation::{ERROR_NOT_FOUND, GetLastError};
    use windows_sys::Win32::Security::Credentials::{
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW, CredFree,
        CredReadW, CredWriteW,
    };
    use zeroize::Zeroizing;

    use super::{
        KeychainError, WINDOWS_MAX_CREDENTIAL_BLOB_BYTES, encode_windows_target_name,
        map_win32_error,
    };

    const MAX_USERNAME_UTF16_UNITS: usize = 256;

    struct CredPtrGuard(*mut CREDENTIALW);

    impl Drop for CredPtrGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was allocated by `CredReadW` and has not been freed.
                #[allow(unsafe_code)]
                unsafe {
                    CredFree(self.0.cast());
                }
            }
        }
    }

    fn encode_wide_nul(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(core::iter::once(0)).collect()
    }

    pub(crate) fn get(
        service: &str,
        account: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, KeychainError> {
        let target = encode_wide_nul(&encode_windows_target_name(service, account));
        let mut cred_ptr: *mut CREDENTIALW = ptr::null_mut();

        // SAFETY: `target` is NUL-terminated UTF-16 and `cred_ptr` is a valid out-pointer.
        #[allow(unsafe_code)]
        let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &raw mut cred_ptr) };
        if ok == 0 {
            // SAFETY: Immediately reads thread-local Win32 error after failing Win32 call.
            #[allow(unsafe_code)]
            let code = unsafe { GetLastError() };
            if code == ERROR_NOT_FOUND {
                return Ok(None);
            }
            return Err(map_win32_error(code, "CredReadW"));
        }

        let _guard = CredPtrGuard(cred_ptr);
        if cred_ptr.is_null() {
            return Ok(None);
        }

        // SAFETY: `CredReadW` returned TRUE and populated `cred_ptr` until `_guard` drops.
        #[allow(unsafe_code)]
        let cred = unsafe { &*cred_ptr };
        if cred.CredentialBlobSize == 0 || cred.CredentialBlob.is_null() {
            return Ok(Some(Zeroizing::new(Vec::new())));
        }
        let len = usize::try_from(cred.CredentialBlobSize).map_err(|_| {
            KeychainError::Keychain(
                "Windows credential blob size exceeds platform usize.".to_owned(),
            )
        })?;
        // SAFETY: `CredentialBlob` is valid for `CredentialBlobSize` bytes for the lifetime of `_guard`.
        #[allow(unsafe_code)]
        let bytes = unsafe { std::slice::from_raw_parts(cred.CredentialBlob, len) }.to_vec();
        Ok(Some(Zeroizing::new(bytes)))
    }

    pub(crate) fn set(service: &str, account: &str, secret: &[u8]) -> Result<(), KeychainError> {
        if secret.len() > WINDOWS_MAX_CREDENTIAL_BLOB_BYTES {
            return Err(KeychainError::Invalid(format!(
                "Windows Credential Manager secrets must be at most {WINDOWS_MAX_CREDENTIAL_BLOB_BYTES} bytes."
            )));
        }
        let blob_size = u32::try_from(secret.len())
            .map_err(|_| KeychainError::Invalid("Secret size exceeds u32.".to_owned()))?;
        let mut target = encode_wide_nul(&encode_windows_target_name(service, account));
        let mut user_wide = if account.encode_utf16().count() <= MAX_USERNAME_UTF16_UNITS {
            Some(encode_wide_nul(account))
        } else {
            None
        };
        let mut secret_buf = Zeroizing::new(secret.to_vec());
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_mut_ptr(),
            CredentialBlobSize: blob_size,
            CredentialBlob: if secret_buf.is_empty() {
                ptr::null_mut()
            } else {
                secret_buf.as_mut_ptr()
            },
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            UserName: user_wide.as_mut().map_or(ptr::null_mut(), Vec::as_mut_ptr),
            ..CREDENTIALW::default()
        };

        // SAFETY: All pointers inside `credential` point to live buffers for the duration of `CredWriteW`.
        #[allow(unsafe_code)]
        let ok = unsafe { CredWriteW(&raw const credential, 0) };
        if ok == 0 {
            // SAFETY: Immediately reads thread-local Win32 error after failing Win32 call.
            #[allow(unsafe_code)]
            let code = unsafe { GetLastError() };
            return Err(map_win32_error(code, "CredWriteW"));
        }
        Ok(())
    }

    pub(crate) fn delete(service: &str, account: &str) -> Result<bool, KeychainError> {
        let target = encode_wide_nul(&encode_windows_target_name(service, account));

        // SAFETY: `target` is a valid NUL-terminated UTF-16 string.
        #[allow(unsafe_code)]
        let ok = unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if ok == 0 {
            // SAFETY: Immediately reads thread-local Win32 error after failing Win32 call.
            #[allow(unsafe_code)]
            let code = unsafe { GetLastError() };
            if code == ERROR_NOT_FOUND {
                return Ok(false);
            }
            return Err(map_win32_error(code, "CredDeleteW"));
        }
        Ok(true)
    }
}
