//! PBKDF2-HMAC-SHA256 + AES-256-GCM PIN-code double-wrapping [`WrappingKeyPort`].
//!
//! Wire-compatible with `packages/client-sdk/src/client/localKeyring/localKeyringPinCode.ts`:
//! composes over any inner [`WrappingKeyPort`] (OS Keychain, Android Keystore,
//! browser `IndexedDB`, or memory) without exposing inner wrapping key material.

use serde_json::{Map, Value};
use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, LocalKeyringScope, LocalSecretContext, PortError, RngPort,
    WrappedLocalSecretEnvelope, WrappingKeyHandle, WrappingKeyPort,
};
use tearleads_core::dates::format_epoch_ms_iso;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use crate::blobs::derive_pbkdf2_sha256_key;

use super::{
    AES_GCM_IV_BYTES, KeyringError, LOCAL_KEYRING_WIRE_VERSION, WRAPPED_LOCAL_SECRET_FORMAT,
    assert_envelope_context_matches, assert_non_empty_str, assert_unwrappable_aes_gcm_envelope,
    codec::{parse_envelope, serialize_envelope},
    context_json_value, normalize_scope,
};

/// Provider label emitted by PIN-wrapped envelopes (`PIN_CODE_PROVIDER`).
pub const PIN_CODE_PROVIDER: &str = "pin-code";
/// Wrapping algorithm label emitted by PIN-wrapped envelopes (`PIN_CODE_WRAPPING_ALGORITHM`).
pub const PIN_CODE_WRAPPING_ALGORITHM: &str = "pin-code-pbkdf2-sha256-aes-256-gcm";
/// Metadata format string encoded inside PIN-code wrapping key IDs.
pub const PIN_CODE_WRAPPING_KEY_FORMAT: &str = "tearleads.local-keyring.pin-code-wrapping-key";
/// Default PBKDF2-HMAC-SHA256 iteration count (`310,000`).
pub const DEFAULT_PIN_CODE_KDF_ITERATIONS: u32 = 310_000;
/// Maximum PBKDF2 iteration count accepted when unwrapping untrusted envelopes.
pub const MAX_PIN_CODE_KDF_ITERATIONS: u32 = 10_000_000;

const PIN_CODE_WRAPPING_KEY_ID_PREFIX: &str = "pin-code:";
const PIN_CODE_SALT_BYTES: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
struct PinCodeWrappingKeyMetadata {
    inner_key_id: String,
    inner_provider: String,
    iterations: u32,
    salt: String,
}

/// Returns `true` when `envelope` was sealed by [`PinCodeWrappingKeyPort`].
#[must_use]
pub fn is_pin_code_wrapped_envelope(envelope: &WrappedLocalSecretEnvelope) -> bool {
    envelope.provider == PIN_CODE_PROVIDER && envelope.algorithm == PIN_CODE_WRAPPING_ALGORITHM
}

fn encode_metadata_key_id(metadata: &PinCodeWrappingKeyMetadata) -> Result<String, PortError> {
    let mut map = Map::new();
    map.insert(
        "format".to_owned(),
        Value::String(PIN_CODE_WRAPPING_KEY_FORMAT.to_owned()),
    );
    map.insert(
        "innerKeyId".to_owned(),
        Value::String(metadata.inner_key_id.clone()),
    );
    map.insert(
        "innerProvider".to_owned(),
        Value::String(metadata.inner_provider.clone()),
    );
    map.insert(
        "iterations".to_owned(),
        Value::Number(serde_json::Number::from(metadata.iterations)),
    );
    map.insert("kdf".to_owned(), Value::String("pbkdf2-sha256".to_owned()));
    map.insert("salt".to_owned(), Value::String(metadata.salt.clone()));
    map.insert(
        "version".to_owned(),
        Value::Number(serde_json::Number::from(LOCAL_KEYRING_WIRE_VERSION)),
    );
    let json = serde_json::to_string(&Value::Object(map)).map_err(|err| {
        PortError::InvalidInput(format!("failed to encode PIN key metadata: {err}"))
    })?;
    Ok(format!(
        "{PIN_CODE_WRAPPING_KEY_ID_PREFIX}{}",
        encode_canonical_base64(json.as_bytes())
    ))
}

fn parse_metadata_key_id(key_id: &str) -> Result<PinCodeWrappingKeyMetadata, PortError> {
    let Some(encoded) = key_id.strip_prefix(PIN_CODE_WRAPPING_KEY_ID_PREFIX) else {
        return Err(PortError::InvalidInput(
            "PIN code wrapping key id is unsupported.".to_owned(),
        ));
    };
    let raw = decode_canonical_base64(encoded).ok_or_else(|| {
        PortError::InvalidInput("PIN code wrapping key id is invalid.".to_owned())
    })?;
    let value: Value = crate::json_build::parse_json_slice(&raw)
        .map_err(|_| PortError::InvalidInput("PIN code wrapping key id is invalid.".to_owned()))?;
    let map = value.as_object().ok_or_else(|| {
        PortError::InvalidInput("PIN code wrapping key id is invalid.".to_owned())
    })?;
    let read_str = |k: &str| -> Result<String, PortError> {
        let s = map
            .get(k)
            .and_then(Value::as_str)
            .ok_or_else(|| PortError::InvalidInput(format!("PIN metadata {k} is invalid.")))?;
        assert_non_empty_str(s, k).map_err(|err| PortError::InvalidInput(err.to_string()))?;
        Ok(s.to_owned())
    };
    if read_str("format")? != PIN_CODE_WRAPPING_KEY_FORMAT {
        return Err(PortError::InvalidInput(
            "PIN code wrapping key format is unsupported.".to_owned(),
        ));
    }
    if read_str("kdf")? != "pbkdf2-sha256" {
        return Err(PortError::InvalidInput(
            "PIN code wrapping key derivation is unsupported.".to_owned(),
        ));
    }
    let version = map
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| PortError::InvalidInput("PIN metadata version is invalid.".to_owned()))?;
    if version != u64::from(LOCAL_KEYRING_WIRE_VERSION) {
        return Err(PortError::InvalidInput(
            "PIN code wrapping key version is unsupported.".to_owned(),
        ));
    }
    let iterations_u64 = map
        .get("iterations")
        .and_then(Value::as_u64)
        .ok_or_else(|| {
            PortError::InvalidInput("iterations must be a positive integer.".to_owned())
        })?;
    let iterations = u32::try_from(iterations_u64).map_err(|_| {
        PortError::InvalidInput("PIN code wrapping key iterations out of range.".to_owned())
    })?;
    if iterations == 0 || iterations > MAX_PIN_CODE_KDF_ITERATIONS {
        return Err(PortError::InvalidInput(format!(
            "PIN code wrapping key iterations must be in 1..={MAX_PIN_CODE_KDF_ITERATIONS}."
        )));
    }
    let salt = read_str("salt")?;
    let salt_bytes = decode_canonical_base64(&salt)
        .ok_or_else(|| PortError::InvalidInput("salt must be base64.".to_owned()))?;
    if salt_bytes.is_empty() {
        return Err(PortError::InvalidInput(
            "PIN code wrapping key salt must be non-empty.".to_owned(),
        ));
    }
    Ok(PinCodeWrappingKeyMetadata {
        inner_key_id: read_str("innerKeyId")?,
        inner_provider: read_str("innerProvider")?,
        iterations,
        salt,
    })
}

fn pin_code_additional_data(
    context: &LocalSecretContext,
    key_id: &str,
    provider: &str,
) -> Result<Vec<u8>, PortError> {
    let ctx_val =
        context_json_value(context).map_err(|err| PortError::InvalidInput(err.to_string()))?;
    let mut map = Map::new();
    map.insert(
        "algorithm".to_owned(),
        Value::String(PIN_CODE_WRAPPING_ALGORITHM.to_owned()),
    );
    map.insert("context".to_owned(), ctx_val);
    map.insert(
        "format".to_owned(),
        Value::String(WRAPPED_LOCAL_SECRET_FORMAT.to_owned()),
    );
    map.insert("keyId".to_owned(), Value::String(key_id.to_owned()));
    map.insert("provider".to_owned(), Value::String(provider.to_owned()));
    map.insert(
        "version".to_owned(),
        Value::Number(serde_json::Number::from(LOCAL_KEYRING_WIRE_VERSION)),
    );
    serde_json::to_vec(&Value::Object(map))
        .map_err(|err| PortError::InvalidInput(format!("failed to serialize PIN AAD: {err}")))
}

/// Composes PBKDF2-SHA256 + AES-256-GCM PIN double-wrapping over an inner [`WrappingKeyPort`].
pub struct PinCodeWrappingKeyPort<Inner, B, R, C> {
    inner: Inner,
    bulk_crypto: B,
    rng: R,
    clock: C,
    pin_code: Zeroizing<String>,
    kdf_iterations: u32,
    provider: String,
}

impl<Inner, B, R, C> std::fmt::Debug for PinCodeWrappingKeyPort<Inner, B, R, C> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PinCodeWrappingKeyPort")
            .field("provider", &self.provider)
            .field("kdf_iterations", &self.kdf_iterations)
            .finish_non_exhaustive()
    }
}

impl<Inner, B, R, C> PinCodeWrappingKeyPort<Inner, B, R, C> {
    /// Creates a new PIN-code wrapping port over `inner` with [`DEFAULT_PIN_CODE_KDF_ITERATIONS`].
    ///
    /// # Errors
    /// Returns [`KeyringError::InvalidInput`] if `pin_code` is empty.
    pub fn new(
        inner: Inner,
        bulk_crypto: B,
        rng: R,
        clock: C,
        pin_code: impl Into<String>,
    ) -> Result<Self, KeyringError> {
        Self::with_options(
            inner,
            bulk_crypto,
            rng,
            clock,
            pin_code,
            DEFAULT_PIN_CODE_KDF_ITERATIONS,
            PIN_CODE_PROVIDER,
        )
    }

    /// Creates a new PIN-code wrapping port with explicit KDF iteration count and provider label.
    ///
    /// # Errors
    /// Returns [`KeyringError::InvalidInput`] if `pin_code` is empty, `provider` is blank,
    /// or `kdf_iterations` is outside `1..=MAX_PIN_CODE_KDF_ITERATIONS`.
    pub fn with_options(
        inner: Inner,
        bulk_crypto: B,
        rng: R,
        clock: C,
        pin_code: impl Into<String>,
        kdf_iterations: u32,
        provider: impl Into<String>,
    ) -> Result<Self, KeyringError> {
        let pin = Zeroizing::new(pin_code.into());
        if pin.is_empty() {
            return Err(KeyringError::InvalidInput(
                "Local keyring PIN code must be non-empty.".to_owned(),
            ));
        }
        if kdf_iterations == 0 || kdf_iterations > MAX_PIN_CODE_KDF_ITERATIONS {
            return Err(KeyringError::InvalidInput(
                "PIN code wrapping key KDF iterations must be a positive integer.".to_owned(),
            ));
        }
        let provider = provider.into();
        assert_non_empty_str(&provider, "PIN code wrapping key provider")?;
        Ok(Self {
            inner,
            bulk_crypto,
            rng,
            clock,
            pin_code: pin,
            kdf_iterations,
            provider,
        })
    }

    /// Returns a shared reference to the inner wrapping keystore.
    #[must_use]
    pub const fn inner(&self) -> &Inner {
        &self.inner
    }

    /// Returns a mutable reference to the inner wrapping keystore.
    pub const fn inner_mut(&mut self) -> &mut Inner {
        &mut self.inner
    }

    /// Consumes the PIN wrapper and returns the inner wrapping keystore.
    #[must_use]
    pub fn into_inner(self) -> Inner {
        self.inner
    }

    fn derive_pin_key(
        &self,
        metadata: &PinCodeWrappingKeyMetadata,
    ) -> Result<Zeroizing<[u8; 32]>, PortError> {
        let salt = decode_canonical_base64(&metadata.salt)
            .ok_or_else(|| PortError::InvalidInput("salt must be base64.".to_owned()))?;
        derive_pbkdf2_sha256_key(self.pin_code.as_bytes(), &salt, metadata.iterations)
            .map_err(|err| PortError::CryptoFailed(err.to_string()))
    }
}

impl<Inner, B, R, C> WrappingKeyPort for PinCodeWrappingKeyPort<Inner, B, R, C>
where
    Inner: WrappingKeyPort,
    B: BulkCryptoPort,
    R: RngPort,
    C: ClockPort,
{
    fn provider(&self) -> &str {
        &self.provider
    }

    fn get_or_create_wrapping_key(
        &mut self,
        scope: &LocalKeyringScope,
    ) -> Result<WrappingKeyHandle, PortError> {
        let normalized =
            normalize_scope(scope).map_err(|err| PortError::InvalidInput(err.to_string()))?;
        let inner_handle = self.inner.get_or_create_wrapping_key(&normalized)?;
        let mut salt = [0_u8; PIN_CODE_SALT_BYTES];
        self.rng.fill_bytes(&mut salt)?;
        let metadata = PinCodeWrappingKeyMetadata {
            inner_key_id: inner_handle.key_id,
            inner_provider: inner_handle.provider,
            iterations: self.kdf_iterations,
            salt: encode_canonical_base64(&salt),
        };
        Ok(WrappingKeyHandle {
            key_id: encode_metadata_key_id(&metadata)?,
            provider: self.provider.clone(),
        })
    }

    fn wrap_secret(
        &mut self,
        handle: &WrappingKeyHandle,
        context: &LocalSecretContext,
        plaintext: &[u8],
    ) -> Result<WrappedLocalSecretEnvelope, PortError> {
        if handle.provider != self.provider {
            return Err(PortError::InvalidInput(
                "Wrapping key handle provider is unsupported.".to_owned(),
            ));
        }
        let metadata = parse_metadata_key_id(&handle.key_id)?;
        let inner_envelope = self.inner.wrap_secret(
            &WrappingKeyHandle {
                key_id: metadata.inner_key_id.clone(),
                provider: metadata.inner_provider.clone(),
            },
            context,
            plaintext,
        )?;
        let serialized_inner = serialize_envelope(&inner_envelope)
            .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        let pin_key = self.derive_pin_key(&metadata)?;
        let aad = pin_code_additional_data(context, &handle.key_id, &self.provider)?;
        let mut iv = [0_u8; AES_GCM_IV_BYTES];
        self.rng.fill_bytes(&mut iv)?;
        let ciphertext = self.bulk_crypto.aes_256_gcm_seal(
            pin_key.as_slice(),
            &iv,
            &aad,
            serialized_inner.as_bytes(),
        )?;
        Ok(WrappedLocalSecretEnvelope {
            format: WRAPPED_LOCAL_SECRET_FORMAT.to_owned(),
            version: LOCAL_KEYRING_WIRE_VERSION,
            provider: self.provider.clone(),
            key_id: handle.key_id.clone(),
            algorithm: PIN_CODE_WRAPPING_ALGORITHM.to_owned(),
            iv: Some(encode_canonical_base64(&iv)),
            ciphertext: encode_canonical_base64(&ciphertext),
            context: LocalSecretContext {
                purpose: context.purpose.clone(),
                scope: normalize_scope(&context.scope)
                    .map_err(|err| PortError::InvalidInput(err.to_string()))?,
            },
            wrapped_at: format_epoch_ms_iso(self.clock.now_ms()),
        })
    }

    fn unwrap_secret(
        &mut self,
        context: &LocalSecretContext,
        envelope: &WrappedLocalSecretEnvelope,
    ) -> Result<Zeroizing<Vec<u8>>, PortError> {
        let iv_b64 = assert_unwrappable_aes_gcm_envelope(
            envelope,
            context,
            &self.provider,
            PIN_CODE_WRAPPING_ALGORITHM,
        )
        .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        let metadata = parse_metadata_key_id(&envelope.key_id)?;
        let pin_key = self.derive_pin_key(&metadata)?;
        let iv = decode_canonical_base64(iv_b64).ok_or_else(|| {
            PortError::InvalidInput("Wrapped local secret IV must be base64.".to_owned())
        })?;
        let ciphertext = decode_canonical_base64(&envelope.ciphertext).ok_or_else(|| {
            PortError::InvalidInput("Wrapped local secret ciphertext must be base64.".to_owned())
        })?;
        let aad = pin_code_additional_data(context, &envelope.key_id, &self.provider)?;
        let inner_bytes = Zeroizing::new(
            self.bulk_crypto
                .aes_256_gcm_open(pin_key.as_slice(), &iv, &aad, &ciphertext)
                .map_err(|_| {
                    PortError::CryptoFailed(
                        "PIN code is incorrect or wrapped local secret could not be unwrapped."
                            .to_owned(),
                    )
                })?,
        );
        let inner_json = std::str::from_utf8(inner_bytes.as_slice()).map_err(|_| {
            PortError::CryptoFailed(
                "PIN code is incorrect or wrapped local secret could not be unwrapped.".to_owned(),
            )
        })?;
        let inner_envelope =
            parse_envelope(inner_json).map_err(|err| PortError::InvalidInput(err.to_string()))?;
        assert_envelope_context_matches(&inner_envelope.context, context)
            .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        if inner_envelope.provider != metadata.inner_provider
            || inner_envelope.key_id != metadata.inner_key_id
        {
            return Err(PortError::InvalidInput(
                "PIN code inner wrapping key does not match.".to_owned(),
            ));
        }
        self.inner.unwrap_secret(context, &inner_envelope)
    }

    fn delete_wrapping_key(&mut self, scope: &LocalKeyringScope) -> Result<(), PortError> {
        self.inner.delete_wrapping_key(scope)
    }
}
