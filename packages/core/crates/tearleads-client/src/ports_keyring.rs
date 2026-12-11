//! Target-neutral local keyring host key-storage and manifest persistence ports.
//!
//! Mirrors `WrappingKeyKeystore` and `LocalKeyringManifestStore` in
//! `packages/client-sdk/src/client/localKeyring/types.ts` with zero
//! `wasm_bindgen`, `web_sys`, or OS-specific dependencies.

use zeroize::Zeroizing;

use crate::ports::PortError;

/// Isolation scope identifying a local keyring manifest and wrapping key.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LocalKeyringScope {
    /// Required host namespace (e.g. `"tearleads.blob-store"`).
    pub namespace: String,
    /// Optional account identifier.
    pub account_id: Option<String>,
    /// Optional signing public-key fingerprint.
    pub signing_fingerprint: Option<String>,
}

/// Authenticated wrapping and HKDF derivation context bound to one secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSecretContext {
    /// Secret purpose label (e.g. `"account-root"`, `"sqlite"`, `"blob-store"`, `"identity-persistence"`).
    pub purpose: String,
    /// Normalized isolation scope.
    pub scope: LocalKeyringScope,
}

/// Opaque handle referencing a host-managed wrapping key without exposing raw key bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrappingKeyHandle {
    /// Provider-scoped identifier of the wrapping key.
    pub key_id: String,
    /// Provider label (e.g. `"electrobun-os-keychain"`, `"ios-keychain"`, `"android-keystore"`, `"pin-code"`).
    pub provider: String,
}

/// Wire v1 wrapped local secret envelope (`tearleads.wrapped-local-secret`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrappedLocalSecretEnvelope {
    /// Fixed format marker (`"tearleads.wrapped-local-secret"`).
    pub format: String,
    /// Fixed envelope version (`1`).
    pub version: u32,
    /// Wrapping provider label.
    pub provider: String,
    /// Provider-scoped wrapping key identifier.
    pub key_id: String,
    /// Wrapping algorithm identifier (e.g. `"aes-256-gcm"`, `"pin-code-pbkdf2-sha256-aes-256-gcm"`).
    pub algorithm: String,
    /// Optional base64 initialization vector (required for AES-256-GCM envelopes).
    pub iv: Option<String>,
    /// Base64 ciphertext payload (ciphertext || 16-byte GCM tag for AES-256-GCM).
    pub ciphertext: String,
    /// Authenticated secret context bound as AEAD associated data.
    pub context: LocalSecretContext,
    /// ISO-8601 UTC timestamp when the envelope was sealed.
    pub wrapped_at: String,
}

/// Wire v1 local keyring manifest (`tearleads.local-keyring.manifest`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalKeyringManifest {
    /// Fixed format marker (`"tearleads.local-keyring.manifest"`).
    pub format: String,
    /// Fixed manifest version (`1`).
    pub version: u32,
    /// Normalized isolation scope.
    pub scope: LocalKeyringScope,
    /// Wrapped 32-byte account-root secret envelope (`purpose = "account-root"`).
    pub root_key_envelope: WrappedLocalSecretEnvelope,
    /// ISO-8601 UTC creation timestamp.
    pub created_at: String,
    /// ISO-8601 UTC last-update timestamp.
    pub updated_at: String,
}

/// Outcome of an atomic compare-and-insert manifest creation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateManifestResult {
    /// `true` when the caller's manifest was inserted, `false` when an existing
    /// manifest won a concurrent creation race.
    pub created: bool,
    /// The persisted manifest now active for the scope.
    pub manifest: LocalKeyringManifest,
}

/// Host-managed wrapping-key storage port (OS Keychain, Android Keystore,
/// browser `IndexedDB` `CryptoKey`, or PIN-code double-wrapping).
pub trait WrappingKeyPort {
    /// Stable provider label emitted into wrapped envelopes.
    fn provider(&self) -> &str;

    /// Returns an existing wrapping-key handle for `scope`, creating a fresh
    /// wrapping key inside host-managed storage if absent.
    ///
    /// # Errors
    /// Returns [`PortError`] when the scope is invalid or the host keystore fails.
    fn get_or_create_wrapping_key(
        &mut self,
        scope: &LocalKeyringScope,
    ) -> Result<WrappingKeyHandle, PortError>;

    /// Wraps `plaintext` under `handle`, authenticating `context` as associated data.
    ///
    /// # Errors
    /// Returns [`PortError`] on provider mismatch, missing key, or crypto failure.
    fn wrap_secret(
        &mut self,
        handle: &WrappingKeyHandle,
        context: &LocalSecretContext,
        plaintext: &[u8],
    ) -> Result<WrappedLocalSecretEnvelope, PortError>;

    /// Unwraps `envelope` and verifies its authenticated `context`.
    ///
    /// # Errors
    /// Returns [`PortError`] on validation failure, missing key, or authentication failure.
    fn unwrap_secret(
        &mut self,
        context: &LocalSecretContext,
        envelope: &WrappedLocalSecretEnvelope,
    ) -> Result<Zeroizing<Vec<u8>>, PortError>;

    /// Deletes the wrapping key associated with `scope` if present.
    ///
    /// # Errors
    /// Returns [`PortError`] when the scope is invalid or the host keystore fails.
    fn delete_wrapping_key(&mut self, scope: &LocalKeyringScope) -> Result<(), PortError>;
}

/// Host persistence port for [`LocalKeyringManifest`] records.
pub trait KeyringManifestStorePort {
    /// Loads the persisted manifest for `scope`, or `Ok(None)` if absent.
    ///
    /// # Errors
    /// Returns [`PortError`] on invalid scope, corrupt manifest, or I/O failure.
    fn load_manifest(
        &self,
        scope: &LocalKeyringScope,
    ) -> Result<Option<LocalKeyringManifest>, PortError>;

    /// Saves or replaces `manifest` for `manifest.scope`.
    ///
    /// # Errors
    /// Returns [`PortError`] on invalid manifest or I/O failure.
    fn save_manifest(&mut self, manifest: &LocalKeyringManifest) -> Result<(), PortError>;

    /// Inserts `manifest` only if no manifest currently exists for `manifest.scope`.
    ///
    /// Implementations backed by transactional storage should override this with
    /// an atomic insert-if-absent operation; the default performs a single-thread
    /// load-then-save check.
    ///
    /// # Errors
    /// Returns [`PortError`] on validation or I/O failure.
    fn create_manifest_if_absent(
        &mut self,
        manifest: &LocalKeyringManifest,
    ) -> Result<CreateManifestResult, PortError> {
        if let Some(existing) = self.load_manifest(&manifest.scope)? {
            return Ok(CreateManifestResult {
                created: false,
                manifest: existing,
            });
        }
        self.save_manifest(manifest)?;
        Ok(CreateManifestResult {
            created: true,
            manifest: manifest.clone(),
        })
    }

    /// Deletes the persisted manifest for `scope` if present.
    ///
    /// # Errors
    /// Returns [`PortError`] on invalid scope or I/O failure.
    fn delete_manifest(&mut self, scope: &LocalKeyringScope) -> Result<(), PortError>;
}
