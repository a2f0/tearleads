#![allow(unsafe_code, clippy::unwrap_used)]

use std::ptr;

use serde_json::Value;

use super::{
    STATUS_ERROR, tearleads_native_keychain_delete, tearleads_native_keychain_get,
    tearleads_native_keychain_set,
};
use crate::tearleads_native_free;

fn read_and_free(ptr_addr: u64, len: u64) -> Vec<u8> {
    if ptr_addr == 0 || len == 0 {
        return Vec::new();
    }
    let byte_len = usize::try_from(len).unwrap();
    let raw_ptr = ptr::with_exposed_provenance::<u8>(usize::try_from(ptr_addr).unwrap());
    let bytes = unsafe { std::slice::from_raw_parts(raw_ptr, byte_len) }.to_vec();
    unsafe { tearleads_native_free(ptr_addr, len) };
    bytes
}

#[test]
fn keychain_c_abi_rejects_empty_nul_invalid_utf8_and_null_out_flags() {
    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;
    let mut out_flag = 9_u8;

    // Empty service rejected before touching OS keychain.
    let account = b"acct";
    let rc = unsafe {
        tearleads_native_keychain_get(
            ptr::null(),
            0,
            account.as_ptr(),
            u64::try_from(account.len()).unwrap(),
            &raw mut out_flag,
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, STATUS_ERROR);
    assert_eq!(out_flag, 0);
    let err: Value = serde_json::from_slice(&read_and_free(out_ptr, out_len)).unwrap();
    assert_eq!(err["kind"], "invalid");

    // NUL byte in account rejected.
    let service = b"com.tearleads.test";
    let bad_account = b"bad\0acct";
    let rc = unsafe {
        tearleads_native_keychain_set(
            service.as_ptr(),
            u64::try_from(service.len()).unwrap(),
            bad_account.as_ptr(),
            u64::try_from(bad_account.len()).unwrap(),
            b"secret".as_ptr(),
            6,
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, STATUS_ERROR);
    let err: Value = serde_json::from_slice(&read_and_free(out_ptr, out_len)).unwrap();
    assert_eq!(err["kind"], "invalid");

    // Invalid UTF-8 in service rejected.
    let bad_utf8 = [0xff_u8, 0xfe_u8];
    let rc = unsafe {
        tearleads_native_keychain_delete(
            bad_utf8.as_ptr(),
            2,
            account.as_ptr(),
            u64::try_from(account.len()).unwrap(),
            &raw mut out_flag,
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, STATUS_ERROR);
    assert_eq!(out_flag, 0);
    let err: Value = serde_json::from_slice(&read_and_free(out_ptr, out_len)).unwrap();
    assert_eq!(err["kind"], "invalid");

    // Null out_found / out_deleted pointers rejected cleanly.
    let rc = unsafe {
        tearleads_native_keychain_get(
            service.as_ptr(),
            u64::try_from(service.len()).unwrap(),
            account.as_ptr(),
            u64::try_from(account.len()).unwrap(),
            ptr::null_mut(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, STATUS_ERROR);
    let err: Value = serde_json::from_slice(&read_and_free(out_ptr, out_len)).unwrap();
    assert_eq!(err["kind"], "invalid");

    let rc = unsafe {
        tearleads_native_keychain_delete(
            service.as_ptr(),
            u64::try_from(service.len()).unwrap(),
            account.as_ptr(),
            u64::try_from(account.len()).unwrap(),
            ptr::null_mut(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, STATUS_ERROR);
    let err: Value = serde_json::from_slice(&read_and_free(out_ptr, out_len)).unwrap();
    assert_eq!(err["kind"], "invalid");
}

#[cfg(target_os = "macos")]
#[test]
fn macos_error_mapping_classifies_locked_unavailable_and_owner_mismatch() {
    use security_framework::base::Error as SecurityError;

    let locked = super::platform::map_error(SecurityError::from_code(-25308));
    assert_eq!(locked.kind(), "locked");
    assert!(locked.message().contains("owned by another executable"));

    let auth_failed = super::platform::map_error(SecurityError::from_code(-25293));
    assert_eq!(auth_failed.kind(), "locked");

    let no_keychain = super::platform::map_error(SecurityError::from_code(-25294));
    assert_eq!(no_keychain.kind(), "unavailable");

    let wrong_owner = super::platform::map_error(SecurityError::from_code(-25244));
    assert_eq!(wrong_owner.kind(), "keychain");
    assert!(
        wrong_owner
            .message()
            .contains("security delete-generic-password")
    );
}

#[cfg(target_os = "linux")]
#[test]
fn linux_attributes_match_bun_schema_and_errors_classify_locked_and_unavailable() {
    use secret_service::Error;

    let attrs = super::platform::item_attributes("com.tearleads.cli.recovery-key", "prod:abc");
    assert_eq!(
        attrs.get("service"),
        Some(&"com.tearleads.cli.recovery-key")
    );
    assert_eq!(attrs.get("account"), Some(&"prod:abc"));
    assert!(!attrs.contains_key("name"));

    assert_eq!(super::platform::map_error(&Error::Locked).kind(), "locked");
    assert_eq!(super::platform::map_error(&Error::Prompt).kind(), "locked");
    assert_eq!(
        super::platform::map_error(&Error::Unavailable).kind(),
        "unavailable"
    );
    assert_eq!(
        super::platform::map_error(&Error::NoResult).kind(),
        "unavailable"
    );
}

#[test]
fn windows_target_name_is_injective_and_error_mapping_classifies_win32_codes() {
    use crate::keychain_windows::{
        WIN32_ERROR_ACCESS_DENIED, WIN32_ERROR_INVALID_PARAMETER,
        WIN32_ERROR_NO_SUCH_LOGON_SESSION, WINDOWS_MAX_CREDENTIAL_BLOB_BYTES,
        encode_windows_target_name, map_win32_error,
    };

    assert_eq!(WINDOWS_MAX_CREDENTIAL_BLOB_BYTES, 2560);

    // Length-prefixed encoding prevents collisions when service or account contains ':'.
    let first = encode_windows_target_name("a:b", "c");
    let second = encode_windows_target_name("a", "b:c");
    assert_ne!(first, second);
    assert_eq!(first, "tearleads:v1:3:a:b:c");
    assert_eq!(second, "tearleads:v1:1:a:b:c");

    assert_eq!(
        map_win32_error(WIN32_ERROR_ACCESS_DENIED, "CredReadW").kind(),
        "locked"
    );
    assert_eq!(
        map_win32_error(WIN32_ERROR_NO_SUCH_LOGON_SESSION, "CredWriteW").kind(),
        "unavailable"
    );
    assert_eq!(
        map_win32_error(WIN32_ERROR_INVALID_PARAMETER, "CredWriteW").kind(),
        "invalid"
    );
    assert_eq!(map_win32_error(9999, "CredDeleteW").kind(), "keychain");
}
