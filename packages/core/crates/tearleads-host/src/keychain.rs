//! Safe pure-Rust OS credential storage (`KeychainBackend`) supporting macOS
//! `Security.framework`, Linux D-Bus Secret Service, and an in-memory backend
//! for deterministic tests.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use zeroize::Zeroizing;

use crate::error::HostError;

/// Abstract OS credential backend (`OsKeychain` in production, `MemoryKeychain` in tests).
pub trait KeychainBackend: Send + Sync {
    /// Human-readable backend label (e.g., `"the Keychain"` or `"the keyring"`).
    fn label(&self) -> &'static str;

    /// Reads the secret stored under `(service, account)`, or `Ok(None)` if absent.
    ///
    /// # Errors
    /// Returns [`HostError::Keychain`] on invalid input, locked store, or OS failure.
    fn get(&self, service: &str, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, HostError>;

    /// Stores or replaces `secret` under `(service, account)`.
    ///
    /// # Errors
    /// Returns [`HostError::Keychain`] on invalid input, locked store, or OS failure.
    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), HostError>;

    /// Deletes `(service, account)` if present, returning `true` if an item was removed.
    ///
    /// # Errors
    /// Returns [`HostError::Keychain`] on invalid input, locked store, or OS failure.
    fn delete(&self, service: &str, account: &str) -> Result<bool, HostError>;
}

/// Checks the service or the account of a credential.
///
/// # Errors
/// Returns [`HostError::Keychain`] if `value` is empty or has a NUL byte.
pub fn validate_label(value: &str, field: &str) -> Result<(), HostError> {
    if value.is_empty() {
        return Err(HostError::Keychain {
            kind: "invalid",
            message: format!("Keychain {field} must be non-empty."),
        });
    }
    if value.as_bytes().contains(&0) {
        return Err(HostError::Keychain {
            kind: "invalid",
            message: format!("Keychain {field} must not contain NUL bytes."),
        });
    }
    Ok(())
}

/// Production OS credential store backed by macOS `Security.framework` or Linux
/// D-Bus Secret Service.
#[derive(Debug, Default, Clone, Copy)]
pub struct OsKeychain;

impl KeychainBackend for OsKeychain {
    fn label(&self) -> &'static str {
        platform::LABEL
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, HostError> {
        validate_label(service, "service")?;
        validate_label(account, "account")?;
        platform::get(service, account)
    }

    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), HostError> {
        validate_label(service, "service")?;
        validate_label(account, "account")?;
        platform::set(service, account, secret)
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, HostError> {
        validate_label(service, "service")?;
        validate_label(account, "account")?;
        platform::delete(service, account)
    }
}

type MemoryKeychainMap = BTreeMap<(String, String), Zeroizing<Vec<u8>>>;

/// In-memory [`KeychainBackend`] for deterministic unit and integration tests
/// (secrets wiped on drop via [`Zeroizing`]).
#[derive(Clone, Default)]
pub struct MemoryKeychain {
    entries: Arc<Mutex<MemoryKeychainMap>>,
}

impl std::fmt::Debug for MemoryKeychain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self.entries.lock().map_or(0, |m| m.len());
        f.debug_struct("MemoryKeychain")
            .field("entry_count", &count)
            .finish()
    }
}

impl MemoryKeychain {
    /// Creates an empty in-memory credential store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

impl KeychainBackend for MemoryKeychain {
    fn label(&self) -> &'static str {
        "the in-memory credential store"
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, HostError> {
        validate_label(service, "service")?;
        validate_label(account, "account")?;
        let map = self.entries.lock().map_err(|_| HostError::Keychain {
            kind: "unavailable",
            message: "memory keychain lock poisoned".to_owned(),
        })?;
        Ok(map
            .get(&(service.to_owned(), account.to_owned()))
            .map(|v| Zeroizing::new(v.to_vec())))
    }

    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), HostError> {
        validate_label(service, "service")?;
        validate_label(account, "account")?;
        let mut map = self.entries.lock().map_err(|_| HostError::Keychain {
            kind: "unavailable",
            message: "memory keychain lock poisoned".to_owned(),
        })?;
        map.insert(
            (service.to_owned(), account.to_owned()),
            Zeroizing::new(secret.to_vec()),
        );
        Ok(())
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, HostError> {
        validate_label(service, "service")?;
        validate_label(account, "account")?;
        let mut map = self.entries.lock().map_err(|_| HostError::Keychain {
            kind: "unavailable",
            message: "memory keychain lock poisoned".to_owned(),
        })?;
        Ok(map
            .remove(&(service.to_owned(), account.to_owned()))
            .is_some())
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use security_framework::base::Error as SecurityError;
    use security_framework::passwords::{
        PasswordOptions, delete_generic_password, generic_password, set_generic_password,
    };
    use zeroize::Zeroizing;

    use crate::error::HostError;

    pub(super) const LABEL: &str = "the Keychain";

    const ERR_SEC_USER_CANCELED: i32 = -128;
    const ERR_SEC_INVALID_OWNER_EDIT: i32 = -25244;
    const ERR_SEC_AUTH_FAILED: i32 = -25293;
    const ERR_SEC_NO_SUCH_KEYCHAIN: i32 = -25294;
    const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
    const ERR_SEC_INTERACTION_NOT_ALLOWED: i32 = -25308;

    pub(super) fn map_error(err: SecurityError) -> HostError {
        let code = err.code();
        let detail = format!("Keychain OSStatus {code}: {err}");
        let (kind, message) = match code {
            ERR_SEC_INTERACTION_NOT_ALLOWED => (
                "locked",
                format!(
                    "{detail} (Keychain is locked, or this item is owned by another executable)"
                ),
            ),
            ERR_SEC_AUTH_FAILED | ERR_SEC_USER_CANCELED => ("locked", detail),
            ERR_SEC_NO_SUCH_KEYCHAIN => ("unavailable", detail),
            ERR_SEC_INVALID_OWNER_EDIT => (
                "keychain",
                format!(
                    "{detail} (existing item is owned by another application; delete it in Keychain Access or with `security delete-generic-password` and retry)"
                ),
            ),
            _ => ("keychain", detail),
        };
        HostError::Keychain { kind, message }
    }

    pub(super) fn get(
        service: &str,
        account: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, HostError> {
        let options = PasswordOptions::new_generic_password(service, account);
        match generic_password(options) {
            Ok(secret) => Ok(Some(Zeroizing::new(secret))),
            Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
            Err(err) => Err(map_error(err)),
        }
    }

    pub(super) fn set(service: &str, account: &str, secret: &[u8]) -> Result<(), HostError> {
        set_generic_password(service, account, secret).map_err(map_error)
    }

    pub(super) fn delete(service: &str, account: &str) -> Result<bool, HostError> {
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

    use crate::error::HostError;

    pub(super) const LABEL: &str = "the keyring";

    pub(super) fn map_error(err: &Error) -> HostError {
        let kind = match err {
            Error::Locked | Error::Prompt => "locked",
            Error::Unavailable | Error::NoResult | Error::PromptDisconnected => "unavailable",
            _ => "keychain",
        };
        HostError::Keychain {
            kind,
            message: err.to_string(),
        }
    }

    // The schema that `Bun.secrets` uses (`service` and `account` attributes), so items
    // written before the native migration read back and replace cleanly.
    pub(super) fn attrs<'a>(service: &'a str, account: &'a str) -> HashMap<&'a str, &'a str> {
        HashMap::from([("service", service), ("account", account)])
    }

    pub(super) fn get(
        service: &str,
        account: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, HostError> {
        let ss = SecretService::connect(EncryptionType::Dh).map_err(|e| map_error(&e))?;
        let coll = ss.get_default_collection().map_err(|e| map_error(&e))?;
        // This only reads whether the keyring is locked. It fails at once instead of blocking the
        // calling thread on a dialog that asks the user to unlock it.
        coll.ensure_unlocked().map_err(|e| map_error(&e))?;
        let items = coll
            .search_items(attrs(service, account))
            .map_err(|e| map_error(&e))?;
        let Some(item) = items.first() else {
            return Ok(None);
        };
        item.ensure_unlocked().map_err(|e| map_error(&e))?;
        let secret = item.get_secret().map_err(|e| map_error(&e))?;
        Ok(Some(Zeroizing::new(secret)))
    }

    pub(super) fn set(service: &str, account: &str, secret: &[u8]) -> Result<(), HostError> {
        let ss = SecretService::connect(EncryptionType::Dh).map_err(|e| map_error(&e))?;
        let coll = ss.get_default_collection().map_err(|e| map_error(&e))?;
        coll.ensure_unlocked().map_err(|e| map_error(&e))?;
        let label = format!("{service}:{account}");
        let created = coll
            .create_item(&label, attrs(service, account), secret, true, "text/plain")
            .map_err(|e| map_error(&e))?;
        // Removes duplicates of the item. The save is complete, so an error here does not fail it.
        if let Ok(matching) = coll.search_items(attrs(service, account)) {
            for item in &matching {
                if item.item_path != created.item_path {
                    let _ = item.delete();
                }
            }
        }
        Ok(())
    }

    pub(super) fn delete(service: &str, account: &str) -> Result<bool, HostError> {
        let ss = SecretService::connect(EncryptionType::Dh).map_err(|e| map_error(&e))?;
        let coll = ss.get_default_collection().map_err(|e| map_error(&e))?;
        coll.ensure_unlocked().map_err(|e| map_error(&e))?;
        let items = coll
            .search_items(attrs(service, account))
            .map_err(|e| map_error(&e))?;
        if items.is_empty() {
            return Ok(false);
        }
        for item in &items {
            item.delete().map_err(|e| map_error(&e))?;
        }
        Ok(true)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod platform {
    use zeroize::Zeroizing;

    use crate::error::HostError;

    pub(super) const LABEL: &str = "the credential store";

    fn unsupported() -> HostError {
        HostError::Keychain {
            kind: "unavailable",
            message: "OS credential storage is only supported on macOS and Linux.".to_owned(),
        }
    }

    pub(super) fn get(_s: &str, _a: &str) -> Result<Option<Zeroizing<Vec<u8>>>, HostError> {
        Err(unsupported())
    }

    pub(super) fn set(_s: &str, _a: &str, _v: &[u8]) -> Result<(), HostError> {
        Err(unsupported())
    }

    pub(super) fn delete(_s: &str, _a: &str) -> Result<bool, HostError> {
        Err(unsupported())
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
#[path = "keychain_tests.rs"]
mod tests;
