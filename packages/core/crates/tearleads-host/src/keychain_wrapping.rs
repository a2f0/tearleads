//! OS Keychain [`WrappingKeyPort`] adapter backed by [`KeychainBackend`].
//!
//! Keeps raw wrapping-key bytes inside the native OS credential store and
//! executes AES-256-GCM sealing/unsealing inside Rust (`BulkCryptoPort`).

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, LocalKeyringScope, LocalSecretContext, PortError, RngPort,
    WrappedLocalSecretEnvelope, WrappingKeyHandle, WrappingKeyPort,
};
use tearleads_core::dates::format_epoch_ms_iso;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::keyring::{
    AES_GCM_IV_BYTES, AES_GCM_WRAPPING_ALGORITHM, LOCAL_KEYRING_WIRE_VERSION,
    WRAPPED_LOCAL_SECRET_FORMAT, assert_unwrappable_aes_gcm_envelope, normalize_scope,
    secret_additional_data, wrapping_key_scope_hash,
};
use zeroize::Zeroizing;

use crate::error::HostError;
use crate::keychain::KeychainBackend;

/// Default provider label for headless/CLI Rust callers of
/// [`KeychainWrappingKeyPort::new`]. Desktop and mobile shells pass their own
/// platform label as the `provider` argument to `KeychainWrappingKeyPort::new`
/// (`electrobun-os-keychain`, `ios-keychain`, or `android-keystore`) when
/// targeting manifests created by those shells.
pub const NATIVE_KEYCHAIN_PROVIDER: &str = "native-os-keychain";

/// [`WrappingKeyPort`] storing 32-byte AES-256-GCM wrapping keys in a
/// [`KeychainBackend`] (macOS Keychain, Linux Secret Service, or `MemoryKeychain`).
pub struct KeychainWrappingKeyPort<K, B, R, C> {
    backend: K,
    bulk_crypto: B,
    rng: R,
    clock: C,
    service: String,
    provider: String,
}

impl<K, B, R, C> std::fmt::Debug for KeychainWrappingKeyPort<K, B, R, C>
where
    K: KeychainBackend,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeychainWrappingKeyPort")
            .field("backend", &self.backend.label())
            .field("service", &self.service)
            .field("provider", &self.provider)
            .finish_non_exhaustive()
    }
}

impl<K, B, R, C> KeychainWrappingKeyPort<K, B, R, C> {
    /// Creates a new OS keychain wrapping port scoped to `service`.
    ///
    /// # Errors
    /// Returns [`HostError::InvalidInput`] if `service` or `provider` is empty.
    pub fn new(
        backend: K,
        bulk_crypto: B,
        rng: R,
        clock: C,
        service: impl Into<String>,
        provider: impl Into<String>,
    ) -> Result<Self, HostError> {
        let service = service.into();
        let provider = provider.into();
        if service.trim().is_empty() {
            return Err(HostError::InvalidInput(
                "Keychain wrapping service must be non-empty.".to_owned(),
            ));
        }
        if provider.trim().is_empty() {
            return Err(HostError::InvalidInput(
                "Keychain wrapping provider must be non-empty.".to_owned(),
            ));
        }
        Ok(Self {
            backend,
            bulk_crypto,
            rng,
            clock,
            service,
            provider,
        })
    }

    fn key_id_for_scope(&self, scope: &LocalKeyringScope) -> Result<String, PortError> {
        let hash = wrapping_key_scope_hash(scope)
            .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        Ok(format!("{}:v1:{hash}", self.provider))
    }

    fn validate_key_id(&self, key_id: &str) -> Result<(), PortError> {
        let prefix = format!("{}:v1:", self.provider);
        let Some(hash) = key_id.strip_prefix(&prefix) else {
            return Err(PortError::InvalidInput(
                "Wrapping key id prefix does not match provider.".to_owned(),
            ));
        };
        if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(PortError::InvalidInput(
                "Wrapping key id must contain a 64-character lowercase hex scope hash.".to_owned(),
            ));
        }
        Ok(())
    }

    fn map_host_err(err: HostError) -> PortError {
        match err {
            HostError::Keychain {
                kind: "unavailable" | "locked",
                message,
            } => PortError::Unavailable(message),
            HostError::Keychain {
                kind: "invalid",
                message,
            }
            | HostError::InvalidInput(message) => PortError::InvalidInput(message),
            other => PortError::Io(other.to_string()),
        }
    }

    fn decode_stored_key(secret: &[u8]) -> Result<Zeroizing<[u8; 32]>, PortError> {
        let text = std::str::from_utf8(secret).map_err(|_| {
            PortError::Io("Stored keychain wrapping key is not valid UTF-8.".to_owned())
        })?;
        let decoded = Zeroizing::new(decode_canonical_base64(text).ok_or_else(|| {
            PortError::Io("Stored keychain wrapping key is not valid base64.".to_owned())
        })?);
        let key: [u8; 32] = decoded.as_slice().try_into().map_err(|_| {
            PortError::Io("Stored keychain wrapping key must be 32 bytes.".to_owned())
        })?;
        Ok(Zeroizing::new(key))
    }
}

impl<K, B, R, C> WrappingKeyPort for KeychainWrappingKeyPort<K, B, R, C>
where
    K: KeychainBackend,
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
        let key_id = self.key_id_for_scope(scope)?;
        if let Some(existing) = self
            .backend
            .get(&self.service, &key_id)
            .map_err(Self::map_host_err)?
        {
            let _ = Self::decode_stored_key(existing.as_slice())?;
            return Ok(WrappingKeyHandle {
                key_id,
                provider: self.provider.clone(),
            });
        }
        let mut raw_key = Zeroizing::new([0_u8; 32]);
        self.rng.fill_bytes(raw_key.as_mut_slice())?;
        let encoded = Zeroizing::new(encode_canonical_base64(raw_key.as_slice()));
        self.backend
            .set(&self.service, &key_id, encoded.as_bytes())
            .map_err(Self::map_host_err)?;
        Ok(WrappingKeyHandle {
            key_id,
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
        self.validate_key_id(&handle.key_id)?;
        let stored = self
            .backend
            .get(&self.service, &handle.key_id)
            .map_err(Self::map_host_err)?
            .ok_or_else(|| PortError::Unavailable("Wrapping key is unavailable.".to_owned()))?;
        let key = Self::decode_stored_key(stored.as_slice())?;
        let aad = secret_additional_data(context)
            .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        let mut iv = [0_u8; AES_GCM_IV_BYTES];
        self.rng.fill_bytes(&mut iv)?;
        let ciphertext = self
            .bulk_crypto
            .aes_256_gcm_seal(key.as_slice(), &iv, &aad, plaintext)?;
        Ok(WrappedLocalSecretEnvelope {
            format: WRAPPED_LOCAL_SECRET_FORMAT.to_owned(),
            version: LOCAL_KEYRING_WIRE_VERSION,
            provider: self.provider.clone(),
            key_id: handle.key_id.clone(),
            algorithm: AES_GCM_WRAPPING_ALGORITHM.to_owned(),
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
            AES_GCM_WRAPPING_ALGORITHM,
        )
        .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        self.validate_key_id(&envelope.key_id)?;
        let stored = self
            .backend
            .get(&self.service, &envelope.key_id)
            .map_err(Self::map_host_err)?
            .ok_or_else(|| PortError::Unavailable("Wrapping key is unavailable.".to_owned()))?;
        let key = Self::decode_stored_key(stored.as_slice())?;
        let iv = decode_canonical_base64(iv_b64).ok_or_else(|| {
            PortError::InvalidInput("Wrapped local secret IV must be base64.".to_owned())
        })?;
        let ciphertext = decode_canonical_base64(&envelope.ciphertext).ok_or_else(|| {
            PortError::InvalidInput("Wrapped local secret ciphertext must be base64.".to_owned())
        })?;
        let aad = secret_additional_data(context)
            .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        let plaintext =
            self.bulk_crypto
                .aes_256_gcm_open(key.as_slice(), &iv, &aad, &ciphertext)?;
        Ok(Zeroizing::new(plaintext))
    }

    fn delete_wrapping_key(&mut self, scope: &LocalKeyringScope) -> Result<(), PortError> {
        let key_id = self.key_id_for_scope(scope)?;
        let _ = self
            .backend
            .delete(&self.service, &key_id)
            .map_err(Self::map_host_err)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use tearleads_engine::blobs::PureRustBulkCrypto;
    use tearleads_engine::keyring::{
        LocalKeyring, MemoryKeyringManifestStore, PIN_CODE_PROVIDER, PinCodeWrappingKeyPort,
    };

    use super::*;
    use crate::clock_rng::{NativeClock, NativeRng};
    use crate::keychain::MemoryKeychain;

    #[test]
    fn keychain_wrapping_port_composes_with_local_keyring_and_pin_locking() {
        let backend = MemoryKeychain::new();
        let port = KeychainWrappingKeyPort::new(
            backend.clone(),
            PureRustBulkCrypto,
            NativeRng,
            NativeClock,
            "com.tearleads.test.local-keyring",
            NATIVE_KEYCHAIN_PROVIDER,
        )
        .unwrap();
        let mut keyring = LocalKeyring::new(
            port,
            MemoryKeyringManifestStore::new(),
            NativeRng,
            NativeClock,
        );
        let scope = LocalKeyringScope {
            namespace: "tearleads.blob-store".to_owned(),
            account_id: None,
            signing_fingerprint: None,
        };
        let session = keyring.get_or_create_session(&scope).unwrap();
        assert_eq!(
            session.manifest().root_key_envelope.provider,
            NATIVE_KEYCHAIN_PROVIDER
        );

        let inner_for_pin = KeychainWrappingKeyPort::new(
            backend,
            PureRustBulkCrypto,
            NativeRng,
            NativeClock,
            "com.tearleads.test.local-keyring",
            NATIVE_KEYCHAIN_PROVIDER,
        )
        .unwrap();
        let mut pin_port = PinCodeWrappingKeyPort::with_options(
            inner_for_pin,
            PureRustBulkCrypto,
            NativeRng,
            NativeClock,
            "824913",
            1000,
            PIN_CODE_PROVIDER,
        )
        .unwrap();
        assert!(keyring.rewrap_manifest(&scope, &mut pin_port).unwrap());

        let store = keyring.manifest_store().clone();
        let mut pin_keyring = LocalKeyring::new(pin_port, store, NativeRng, NativeClock);
        let reopened = pin_keyring.load_session(&scope).unwrap().unwrap();
        assert_eq!(reopened.sqlite_key(), session.sqlite_key());
        assert_eq!(reopened.blob_store_key(), session.blob_store_key());
    }
}
