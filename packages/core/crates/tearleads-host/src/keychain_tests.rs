use super::platform;
use crate::error::HostError;

/// The kind and the message of a keychain error; any other error fails the test.
fn parts(error: HostError) -> (&'static str, String) {
    match error {
        HostError::Keychain { kind, message } => (kind, message),
        other => ("not a keychain error", other.to_string()),
    }
}

#[cfg(target_os = "macos")]
#[test]
fn macos_error_mapping_classifies_locked_unavailable_and_owner_mismatch() {
    use security_framework::base::Error as SecurityError;

    let mapped = |code| parts(platform::map_error(SecurityError::from_code(code)));

    let (kind, message) = mapped(-25308);
    assert_eq!(kind, "locked");
    assert!(message.contains("owned by another executable"), "{message}");

    assert_eq!(mapped(-25293).0, "locked");
    assert_eq!(mapped(-25294).0, "unavailable");

    let (kind, message) = mapped(-25244);
    assert_eq!(kind, "keychain");
    assert!(
        message.contains("security delete-generic-password"),
        "{message}"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn linux_attributes_match_bun_schema_and_errors_classify_locked_and_unavailable() {
    use secret_service::Error;

    let attrs = platform::attrs("com.tearleads.cli.recovery-key", "prod:abc");
    assert_eq!(
        attrs.get("service"),
        Some(&"com.tearleads.cli.recovery-key")
    );
    assert_eq!(attrs.get("account"), Some(&"prod:abc"));
    assert!(!attrs.contains_key("name"));

    let kind = |error| parts(platform::map_error(&error)).0;
    assert_eq!(kind(Error::Locked), "locked");
    assert_eq!(kind(Error::Prompt), "locked");
    assert_eq!(kind(Error::Unavailable), "unavailable");
    assert_eq!(kind(Error::NoResult), "unavailable");
}
