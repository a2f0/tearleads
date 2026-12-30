//! Target-neutral local keyring persistence, HKDF purpose key derivation,
//! manifest/envelope v1 codecs, and PIN-code double-wrapping.
//!
//! Wire-compatible with `packages/client-sdk/src/client/localKeyring/` on both
//! native hosts and `wasm32-unknown-unknown`.

/// Manifest v1 and wrapped-local-secret v1 validation and JSON codecs.
pub mod codec;
/// PBKDF2-SHA256 + AES-256-GCM PIN-code double-wrapping [`tearleads_client::ports::WrappingKeyPort`].
pub mod pin_code;
/// [`LocalKeyring`], [`LocalKeyringSession`], and in-memory test ports.
pub mod service;

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use tearleads_client::ports::{LocalKeyringScope, LocalSecretContext, PortError};
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::hkdf_sha256;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use thiserror::Error;
use zeroize::Zeroizing;

pub use self::codec::{
    assert_envelope_context_matches, assert_local_keyring_manifest,
    assert_unwrappable_aes_gcm_envelope, assert_wrapped_local_secret_envelope, parse_envelope,
    parse_manifest, serialize_envelope, serialize_manifest,
};
pub use self::pin_code::{
    DEFAULT_PIN_CODE_KDF_ITERATIONS, MAX_PIN_CODE_KDF_ITERATIONS, PIN_CODE_PROVIDER,
    PIN_CODE_WRAPPING_ALGORITHM, PIN_CODE_WRAPPING_KEY_FORMAT, PinCodeWrappingKeyPort,
    is_pin_code_wrapped_envelope,
};
pub use self::service::{
    LocalKeyring, LocalKeyringSession, MemoryKeyringManifestStore, MemoryWrappingKeyPort,
};

/// Wire format identifier for local keyring manifests (`v1`).
pub const LOCAL_KEYRING_MANIFEST_FORMAT: &str = "tearleads.local-keyring.manifest";
/// Wire format identifier for wrapped local secret envelopes (`v1`).
pub const WRAPPED_LOCAL_SECRET_FORMAT: &str = "tearleads.wrapped-local-secret";
/// Wire version number for manifests and wrapped envelopes.
pub const LOCAL_KEYRING_WIRE_VERSION: u32 = 1;
/// Length in bytes of an unwrapped local account-root key (`32`).
pub const LOCAL_ROOT_KEY_BYTES: usize = 32;
/// AES-256-GCM initialization vector length in bytes (`12`).
pub const AES_GCM_IV_BYTES: usize = 12;
/// Standard AES-256-GCM wrapping algorithm label.
pub const AES_GCM_WRAPPING_ALGORITHM: &str = "aes-256-gcm";
/// Key purpose for the wrapped account-root secret inside a manifest.
pub const PURPOSE_ACCOUNT_ROOT: &str = "account-root";
/// HKDF purpose for the SQLite encryption key.
pub const PURPOSE_SQLITE: &str = "sqlite";
/// HKDF purpose for the local encrypted blob store key.
pub const PURPOSE_BLOB_STORE: &str = "blob-store";
/// HKDF purpose for persisted local identity-key encryption.
pub const PURPOSE_IDENTITY_PERSISTENCE: &str = "identity-persistence";

/// Structured errors returned by local keyring operations.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum KeyringError {
    /// Caller supplied malformed scope, purpose, PIN, or key material.
    #[error("invalid keyring input: {0}")]
    InvalidInput(String),
    /// Manifest or wrapped envelope violated the v1 wire contract.
    #[error("invalid keyring wire format: {0}")]
    InvalidFormat(String),
    /// Cryptographic derivation, sealing, or unwrapping failed.
    #[error("keyring crypto failed: {0}")]
    Crypto(String),
    /// Underlying host port returned an error.
    #[error("keyring port error: {0}")]
    Port(#[from] PortError),
}

pub(crate) fn assert_non_empty_str(value: &str, label: &str) -> Result<(), KeyringError> {
    if value.trim().is_empty() {
        return Err(KeyringError::InvalidInput(format!(
            "{label} must be a non-empty string."
        )));
    }
    Ok(())
}

/// Validates and normalizes a [`LocalKeyringScope`], matching `normalizeLocalKeyringScope`.
///
/// # Errors
/// Returns [`KeyringError::InvalidInput`] if `namespace` is blank or any present
/// optional field is blank.
pub fn normalize_scope(scope: &LocalKeyringScope) -> Result<LocalKeyringScope, KeyringError> {
    assert_non_empty_str(&scope.namespace, "Local keyring namespace")?;
    if let Some(account_id) = &scope.account_id {
        assert_non_empty_str(account_id, "Local keyring account id")?;
    }
    if let Some(fingerprint) = &scope.signing_fingerprint {
        assert_non_empty_str(fingerprint, "Local keyring signing fingerprint")?;
    }
    Ok(LocalKeyringScope {
        namespace: scope.namespace.clone(),
        account_id: scope.account_id.clone(),
        signing_fingerprint: scope.signing_fingerprint.clone(),
    })
}

/// Computes the canonical JSON tuple key for `scope`, matching `localKeyringScopeKey`.
///
/// # Errors
/// Returns [`KeyringError::InvalidInput`] if `scope` is invalid.
pub fn scope_key(scope: &LocalKeyringScope) -> Result<String, KeyringError> {
    let normalized = normalize_scope(scope)?;
    let arr = Value::Array(vec![
        Value::String(normalized.namespace),
        normalized.account_id.map_or(Value::Null, Value::String),
        normalized
            .signing_fingerprint
            .map_or(Value::Null, Value::String),
    ]);
    serde_json::to_string(&arr)
        .map_err(|err| KeyringError::InvalidFormat(format!("failed to encode scope key: {err}")))
}

/// Builds a validated [`LocalSecretContext`], matching `localSecretContext`.
///
/// # Errors
/// Returns [`KeyringError::InvalidInput`] if `scope` or `purpose` is invalid.
pub fn local_secret_context(
    scope: &LocalKeyringScope,
    purpose: &str,
) -> Result<LocalSecretContext, KeyringError> {
    let normalized = normalize_scope(scope)?;
    assert_non_empty_str(purpose, "Local key purpose")?;
    Ok(LocalSecretContext {
        purpose: purpose.to_owned(),
        scope: normalized,
    })
}

pub(crate) fn scope_json_value(scope: &LocalKeyringScope) -> Value {
    let mut map = Map::new();
    map.insert(
        "accountId".to_owned(),
        scope.account_id.clone().map_or(Value::Null, Value::String),
    );
    map.insert(
        "namespace".to_owned(),
        Value::String(scope.namespace.clone()),
    );
    map.insert(
        "signingFingerprint".to_owned(),
        scope
            .signing_fingerprint
            .clone()
            .map_or(Value::Null, Value::String),
    );
    Value::Object(map)
}

pub(crate) fn context_json_value(context: &LocalSecretContext) -> Result<Value, KeyringError> {
    let normalized = normalize_scope(&context.scope)?;
    assert_non_empty_str(&context.purpose, "Local key purpose")?;
    let mut map = Map::new();
    map.insert("purpose".to_owned(), Value::String(context.purpose.clone()));
    map.insert("scope".to_owned(), scope_json_value(&normalized));
    Ok(Value::Object(map))
}

/// Serializes `context` to canonical JSON (`canonicalLocalSecretContext`).
///
/// # Errors
/// Returns [`KeyringError::InvalidInput`] if `context` is invalid.
pub fn canonical_secret_context(context: &LocalSecretContext) -> Result<String, KeyringError> {
    let value = context_json_value(context)?;
    serde_json::to_string(&value)
        .map_err(|err| KeyringError::InvalidFormat(format!("failed to encode context: {err}")))
}

/// Returns the UTF-8 AAD / HKDF info bytes for `context` (`localSecretAdditionalData`).
///
/// # Errors
/// Returns [`KeyringError::InvalidInput`] if `context` is invalid.
pub fn secret_additional_data(context: &LocalSecretContext) -> Result<Vec<u8>, KeyringError> {
    Ok(canonical_secret_context(context)?.into_bytes())
}

/// Computes the HKDF salt for `scope`, matching `localKeyringSalt`.
///
/// # Errors
/// Returns [`KeyringError::InvalidInput`] if `scope` is invalid.
pub fn keyring_salt(scope: &LocalKeyringScope) -> Result<Vec<u8>, KeyringError> {
    Ok(format!("tearleads.local-keyring.v1.{}", scope_key(scope)?).into_bytes())
}

/// Computes the 64-character lowercase SHA-256 hex scope hash used for wrapping-key IDs,
/// matching `localWrappingKeyScopeHash`.
///
/// # Errors
/// Returns [`KeyringError::InvalidInput`] if `scope` is invalid.
pub fn wrapping_key_scope_hash(scope: &LocalKeyringScope) -> Result<String, KeyringError> {
    let material = format!("tearleads.local-wrapping-key.v1.{}", scope_key(scope)?);
    let digest = Sha256::digest(material.as_bytes());
    Ok(encode_lower_hex(&digest))
}

/// Derives a 32-byte purpose-scoped key via HKDF-SHA-256 from `root_key`,
/// byte-identical to `deriveLocalSecretKey` in `@tearleads/client-sdk`.
///
/// # Errors
/// Returns [`KeyringError::InvalidInput`] if `root_key.len() != 32` or `scope`/`purpose`
/// are invalid, or [`KeyringError::Crypto`] if HKDF fails.
pub fn derive_local_secret_key(
    root_key: &[u8],
    scope: &LocalKeyringScope,
    purpose: &str,
) -> Result<Zeroizing<[u8; 32]>, KeyringError> {
    if root_key.len() != LOCAL_ROOT_KEY_BYTES {
        return Err(KeyringError::InvalidInput(
            "Local keyring root key must be 32 bytes.".to_owned(),
        ));
    }
    let context = local_secret_context(scope, purpose)?;
    let salt = keyring_salt(&context.scope)?;
    let info = secret_additional_data(&context)?;
    let derived = hkdf_sha256(root_key, &salt, &info, 32)
        .map_err(|err| KeyringError::Crypto(err.to_string()))?;
    let bytes: [u8; 32] = derived
        .as_slice()
        .try_into()
        .map_err(|_| KeyringError::Crypto("HKDF output length mismatch.".to_owned()))?;
    Ok(Zeroizing::new(bytes))
}

/// Encodes a 32-byte derived SQLite key into canonical base64 (`encodeLocalKeyringSqliteKey`).
#[must_use]
pub fn encode_sqlite_key(sqlite_key: &[u8; 32]) -> Zeroizing<String> {
    Zeroizing::new(encode_canonical_base64(sqlite_key))
}

/// Decodes a canonical base64 SQLite key into 32 raw bytes (`decodeLocalKeyringSqliteKey`).
///
/// # Errors
/// Returns [`KeyringError::InvalidFormat`] if `encoded` is not valid base64 of 32 bytes.
pub fn decode_sqlite_key(encoded: &str) -> Result<Zeroizing<[u8; 32]>, KeyringError> {
    let raw = Zeroizing::new(decode_canonical_base64(encoded).ok_or_else(|| {
        KeyringError::InvalidFormat("Local keyring SQLite key must be valid base64.".to_owned())
    })?);
    let bytes: [u8; 32] = raw.as_slice().try_into().map_err(|_| {
        KeyringError::InvalidFormat("Local keyring SQLite key must decode to 32 bytes.".to_owned())
    })?;
    Ok(Zeroizing::new(bytes))
}

/// Formats a Unix epoch millisecond timestamp as ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SS.sssZ`),
/// matching `Date.prototype.toISOString()`.
#[must_use]
pub fn format_unix_ms_iso8601(ms: u64) -> String {
    let total_secs = ms / 1000;
    let millis = ms % 1000;
    let days = total_secs / 86_400;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    let z = days.saturating_add(719_468);
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

#[cfg(test)]
mod keyring_tests;
