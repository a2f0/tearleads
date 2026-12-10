//! [`LocalKeyring`], [`LocalKeyringSession`], and deterministic in-memory
//! implementations of [`WrappingKeyPort`] and [`KeyringManifestStorePort`].

use std::collections::BTreeMap;

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, CreateManifestResult, KeyringManifestStorePort,
    LocalKeyringManifest, LocalKeyringScope, LocalSecretContext, PortError, RngPort,
    WrappedLocalSecretEnvelope, WrappingKeyHandle, WrappingKeyPort,
};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use super::{
    AES_GCM_IV_BYTES, AES_GCM_WRAPPING_ALGORITHM, KeyringError, LOCAL_KEYRING_MANIFEST_FORMAT,
    LOCAL_KEYRING_WIRE_VERSION, LOCAL_ROOT_KEY_BYTES, PURPOSE_ACCOUNT_ROOT, PURPOSE_BLOB_STORE,
    PURPOSE_IDENTITY_PERSISTENCE, PURPOSE_SQLITE, WRAPPED_LOCAL_SECRET_FORMAT,
    assert_local_keyring_manifest, assert_unwrappable_aes_gcm_envelope, derive_local_secret_key,
    encode_sqlite_key, format_unix_ms_iso8601, local_secret_context, normalize_scope, scope_key,
    secret_additional_data, wrapping_key_scope_hash,
};

/// Active local keyring session holding derived purpose keys in zeroized memory.
#[derive(Clone)]
pub struct LocalKeyringSession {
    manifest: LocalKeyringManifest,
    root_key: Zeroizing<[u8; LOCAL_ROOT_KEY_BYTES]>,
    blob_store_key: Zeroizing<[u8; 32]>,
    identity_persistence_key: Zeroizing<[u8; 32]>,
    sqlite_key: Zeroizing<String>,
}

impl std::fmt::Debug for LocalKeyringSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalKeyringSession")
            .field("scope", &self.manifest.scope)
            .field("provider", &self.manifest.root_key_envelope.provider)
            .finish_non_exhaustive()
    }
}

impl LocalKeyringSession {
    /// Derives all standard purpose keys from `root_key` and builds a session.
    ///
    /// # Errors
    /// Returns [`KeyringError`] if `manifest` or `root_key` is invalid.
    pub fn from_root_key(
        manifest: LocalKeyringManifest,
        root_key: Zeroizing<[u8; LOCAL_ROOT_KEY_BYTES]>,
    ) -> Result<Self, KeyringError> {
        assert_local_keyring_manifest(&manifest)?;
        let sqlite_raw =
            derive_local_secret_key(root_key.as_slice(), &manifest.scope, PURPOSE_SQLITE)?;
        let blob_store_key =
            derive_local_secret_key(root_key.as_slice(), &manifest.scope, PURPOSE_BLOB_STORE)?;
        let identity_persistence_key = derive_local_secret_key(
            root_key.as_slice(),
            &manifest.scope,
            PURPOSE_IDENTITY_PERSISTENCE,
        )?;
        let sqlite_key = encode_sqlite_key(&sqlite_raw);
        Ok(Self {
            manifest,
            root_key,
            blob_store_key,
            identity_persistence_key,
            sqlite_key,
        })
    }

    /// Persisted v1 manifest backing this session.
    #[must_use]
    pub const fn manifest(&self) -> &LocalKeyringManifest {
        &self.manifest
    }

    /// Normalized scope of this session.
    #[must_use]
    pub const fn scope(&self) -> &LocalKeyringScope {
        &self.manifest.scope
    }

    /// Canonical 32-byte base64 SQLite encryption key (`purpose = "sqlite"`).
    #[must_use]
    pub fn sqlite_key(&self) -> &str {
        self.sqlite_key.as_str()
    }

    /// 32-byte AES-256-GCM key for local encrypted blob storage (`purpose = "blob-store"`).
    #[must_use]
    pub fn blob_store_key(&self) -> &[u8; 32] {
        &self.blob_store_key
    }

    /// 32-byte key for local identity persistence (`purpose = "identity-persistence"`).
    #[must_use]
    pub fn identity_persistence_key(&self) -> &[u8; 32] {
        &self.identity_persistence_key
    }

    /// Derives an additional 32-byte HKDF key for an arbitrary `purpose`.
    ///
    /// # Errors
    /// Returns [`KeyringError`] if `purpose` is empty or HKDF fails.
    pub fn derive_key(&self, purpose: &str) -> Result<Zeroizing<[u8; 32]>, KeyringError> {
        derive_local_secret_key(self.root_key.as_slice(), &self.manifest.scope, purpose)
    }
}

/// Target-neutral local keyring service composed over host [`WrappingKeyPort`],
/// [`KeyringManifestStorePort`], [`RngPort`], and [`ClockPort`].
#[derive(Debug)]
pub struct LocalKeyring<K, M, R, C> {
    keystore: K,
    manifest_store: M,
    rng: R,
    clock: C,
}

impl<K, M, R, C> LocalKeyring<K, M, R, C>
where
    K: WrappingKeyPort,
    M: KeyringManifestStorePort,
    R: RngPort,
    C: ClockPort,
{
    /// Creates a new [`LocalKeyring`] over the supplied host ports.
    #[must_use]
    pub const fn new(keystore: K, manifest_store: M, rng: R, clock: C) -> Self {
        Self {
            keystore,
            manifest_store,
            rng,
            clock,
        }
    }

    /// Returns a shared reference to the underlying keystore port.
    #[must_use]
    pub const fn keystore(&self) -> &K {
        &self.keystore
    }

    /// Returns a mutable reference to the underlying keystore port.
    pub const fn keystore_mut(&mut self) -> &mut K {
        &mut self.keystore
    }

    /// Returns a shared reference to the underlying manifest store port.
    #[must_use]
    pub const fn manifest_store(&self) -> &M {
        &self.manifest_store
    }

    /// Returns a mutable reference to the underlying manifest store port.
    pub const fn manifest_store_mut(&mut self) -> &mut M {
        &mut self.manifest_store
    }

    /// Loads an existing session for `scope`, returning `Ok(None)` when absent.
    ///
    /// # Errors
    /// Returns [`KeyringError`] on invalid scope, corrupt manifest, or unwrap failure.
    pub fn load_session(
        &mut self,
        scope: &LocalKeyringScope,
    ) -> Result<Option<LocalKeyringSession>, KeyringError> {
        let normalized = normalize_scope(scope)?;
        let Some(manifest) = self.manifest_store.load_manifest(&normalized)? else {
            return Ok(None);
        };
        self.open_session(manifest).map(Some)
    }

    /// Loads an existing session for `scope`, or creates a fresh 32-byte root key
    /// wrapped by the host keystore and persisted via `create_manifest_if_absent`.
    ///
    /// # Errors
    /// Returns [`KeyringError`] on invalid scope, RNG/keystore/store failure, or
    /// unwrap failure.
    pub fn get_or_create_session(
        &mut self,
        scope: &LocalKeyringScope,
    ) -> Result<LocalKeyringSession, KeyringError> {
        let normalized = normalize_scope(scope)?;
        if let Some(session) = self.load_session(&normalized)? {
            return Ok(session);
        }

        let mut root_key = Zeroizing::new([0_u8; LOCAL_ROOT_KEY_BYTES]);
        self.rng.fill_bytes(root_key.as_mut_slice())?;
        let handle = self.keystore.get_or_create_wrapping_key(&normalized)?;
        let context = local_secret_context(&normalized, PURPOSE_ACCOUNT_ROOT)?;
        let root_key_envelope =
            self.keystore
                .wrap_secret(&handle, &context, root_key.as_slice())?;
        let now = format_unix_ms_iso8601(self.clock.now_ms());
        let manifest = LocalKeyringManifest {
            format: LOCAL_KEYRING_MANIFEST_FORMAT.to_owned(),
            version: LOCAL_KEYRING_WIRE_VERSION,
            scope: normalized,
            root_key_envelope,
            created_at: now.clone(),
            updated_at: now,
        };
        let CreateManifestResult {
            created,
            manifest: stored_manifest,
        } = self.manifest_store.create_manifest_if_absent(&manifest)?;
        if !created {
            drop(root_key);
            return self.open_session(stored_manifest);
        }
        LocalKeyringSession::from_root_key(stored_manifest, root_key)
    }

    /// Deletes both the manifest and wrapping key for `scope`.
    ///
    /// # Errors
    /// Returns [`KeyringError`] on invalid scope or port deletion failure.
    pub fn delete_session(&mut self, scope: &LocalKeyringScope) -> Result<(), KeyringError> {
        let normalized = normalize_scope(scope)?;
        self.manifest_store.delete_manifest(&normalized)?;
        self.keystore.delete_wrapping_key(&normalized)?;
        Ok(())
    }

    /// Rewraps an existing manifest for `scope` from this keyring's keystore onto
    /// `target_keystore` (used to enable, rotate, or clear PIN locking).
    ///
    /// Returns `Ok(true)` if a manifest existed and was rewrapped, `Ok(false)` if absent.
    ///
    /// # Errors
    /// Returns [`KeyringError`] on unwrap, wrap, or persistence failure.
    pub fn rewrap_manifest<TargetK: WrappingKeyPort>(
        &mut self,
        scope: &LocalKeyringScope,
        target_keystore: &mut TargetK,
    ) -> Result<bool, KeyringError> {
        let normalized = normalize_scope(scope)?;
        let Some(manifest) = self.manifest_store.load_manifest(&normalized)? else {
            return Ok(false);
        };
        assert_local_keyring_manifest(&manifest)?;
        let context = local_secret_context(&manifest.scope, PURPOSE_ACCOUNT_ROOT)?;
        let root_bytes = self
            .keystore
            .unwrap_secret(&context, &manifest.root_key_envelope)?;
        let target_handle = target_keystore.get_or_create_wrapping_key(&manifest.scope)?;
        let new_envelope =
            target_keystore.wrap_secret(&target_handle, &context, root_bytes.as_slice())?;
        let updated = LocalKeyringManifest {
            root_key_envelope: new_envelope,
            updated_at: format_unix_ms_iso8601(self.clock.now_ms()),
            ..manifest
        };
        self.manifest_store.save_manifest(&updated)?;
        Ok(true)
    }

    fn open_session(
        &mut self,
        manifest: LocalKeyringManifest,
    ) -> Result<LocalKeyringSession, KeyringError> {
        assert_local_keyring_manifest(&manifest)?;
        let context = local_secret_context(&manifest.scope, PURPOSE_ACCOUNT_ROOT)?;
        let unwrapped = self
            .keystore
            .unwrap_secret(&context, &manifest.root_key_envelope)?;
        let root_arr: [u8; LOCAL_ROOT_KEY_BYTES] =
            unwrapped.as_slice().try_into().map_err(|_| {
                KeyringError::InvalidFormat(
                    "Unwrapped local keyring root key must be 32 bytes.".to_owned(),
                )
            })?;
        LocalKeyringSession::from_root_key(manifest, Zeroizing::new(root_arr))
    }
}

/// Process-local in-memory [`KeyringManifestStorePort`] for deterministic tests.
#[derive(Debug, Default, Clone)]
pub struct MemoryKeyringManifestStore {
    manifests_by_scope_key: BTreeMap<String, LocalKeyringManifest>,
}

impl MemoryKeyringManifestStore {
    /// Creates an empty in-memory manifest store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

impl KeyringManifestStorePort for MemoryKeyringManifestStore {
    fn load_manifest(
        &self,
        scope: &LocalKeyringScope,
    ) -> Result<Option<LocalKeyringManifest>, PortError> {
        let key = scope_key(scope).map_err(|err| PortError::InvalidInput(err.to_string()))?;
        Ok(self.manifests_by_scope_key.get(&key).cloned())
    }

    fn save_manifest(&mut self, manifest: &LocalKeyringManifest) -> Result<(), PortError> {
        assert_local_keyring_manifest(manifest)
            .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        let key =
            scope_key(&manifest.scope).map_err(|err| PortError::InvalidInput(err.to_string()))?;
        self.manifests_by_scope_key.insert(key, manifest.clone());
        Ok(())
    }

    fn delete_manifest(&mut self, scope: &LocalKeyringScope) -> Result<(), PortError> {
        let key = scope_key(scope).map_err(|err| PortError::InvalidInput(err.to_string()))?;
        self.manifests_by_scope_key.remove(&key);
        Ok(())
    }
}

/// Process-local in-memory AES-256-GCM [`WrappingKeyPort`] matching TS
/// `createMemoryWrappingKeyKeystore` (`provider = "memory"`, `keyId = "memory:<hash>"`).
pub struct MemoryWrappingKeyPort<B, R, C> {
    provider: String,
    keys_by_id: BTreeMap<String, Zeroizing<[u8; 32]>>,
    bulk_crypto: B,
    rng: R,
    clock: C,
}

impl<B, R, C> std::fmt::Debug for MemoryWrappingKeyPort<B, R, C> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MemoryWrappingKeyPort")
            .field("provider", &self.provider)
            .field("key_count", &self.keys_by_id.len())
            .finish_non_exhaustive()
    }
}

impl<B, R, C> MemoryWrappingKeyPort<B, R, C> {
    /// Creates an in-memory wrapping keystore with the default `"memory"` provider.
    #[must_use]
    pub fn new(bulk_crypto: B, rng: R, clock: C) -> Self {
        Self::with_provider("memory", bulk_crypto, rng, clock)
    }

    /// Creates an in-memory wrapping keystore with a custom provider label.
    #[must_use]
    pub fn with_provider(provider: impl Into<String>, bulk_crypto: B, rng: R, clock: C) -> Self {
        Self {
            provider: provider.into(),
            keys_by_id: BTreeMap::new(),
            bulk_crypto,
            rng,
            clock,
        }
    }

    /// Inserts an explicit 32-byte key for `key_id` (used for cross-format KAT vectors).
    pub fn insert_key(&mut self, key_id: impl Into<String>, key: [u8; 32]) {
        self.keys_by_id.insert(key_id.into(), Zeroizing::new(key));
    }

    fn key_id_for_scope(&self, scope: &LocalKeyringScope) -> Result<String, PortError> {
        let hash = wrapping_key_scope_hash(scope)
            .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        Ok(format!("{}:{hash}", self.provider))
    }
}

impl<B, R, C> WrappingKeyPort for MemoryWrappingKeyPort<B, R, C>
where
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
        if !self.keys_by_id.contains_key(&key_id) {
            let mut key = Zeroizing::new([0_u8; 32]);
            self.rng.fill_bytes(key.as_mut_slice())?;
            self.keys_by_id.insert(key_id.clone(), key);
        }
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
        let Some(key) = self.keys_by_id.get(&handle.key_id) else {
            return Err(PortError::Unavailable(
                "Wrapping key is unavailable.".to_owned(),
            ));
        };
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
            wrapped_at: format_unix_ms_iso8601(self.clock.now_ms()),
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
        let Some(key) = self.keys_by_id.get(&envelope.key_id) else {
            return Err(PortError::Unavailable(
                "Wrapping key is unavailable.".to_owned(),
            ));
        };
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
        self.keys_by_id.remove(&key_id);
        Ok(())
    }
}
