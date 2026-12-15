//! Host capability matrix validation and target-profile resolution.
//!
//! Mirrors the capability contracts in `packages/app/src/host/AppHostConfig.ts`
//! so target selection (WebCrypto vs native Rust bulk AEAD, OPFS SQLite worker
//! vs native SQLite3MultipleCiphers, WebView raw-bytes wrapping key storage)
//! lives in one pure Rust policy module.

use crate::ports::BulkCryptoBackend;

/// Deployment target hosting the client engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetPlatform {
    /// Browser SPA (Cloudflare Workers / web).
    Web,
    /// iOS / Android Capacitor shell.
    Capacitor,
    /// macOS / Linux / Windows Electrobun desktop shell.
    Electrobun,
    /// Node / Bun CLI host.
    Cli,
    /// Direct native Rust host (`UniFFI` mobile or native desktop).
    Native,
}

/// Local database backend configured by the host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageBackend {
    /// OPFS-SAHPool SQLite WASM Web Worker.
    OpfsWorker,
    /// Directly linked native `SQLite3MultipleCiphers`.
    NativeSqlite,
    /// Ephemeral in-memory SQLite (tests or demo mode).
    InMemory,
}

/// Local keyring wrapping-key persistence strategy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyMaterialStorage {
    /// Browser `IndexedDB` non-extractable `CryptoKey`.
    NonExtractableCryptoKey,
    /// Raw key bytes (required for `WKWebView` shells lacking `CryptoKey` clone).
    RawBytes,
    /// Native OS Keychain / Credential Manager.
    NativeKeychain,
}

/// Static capability declaration supplied by a host runtime at startup.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(
    clippy::struct_excessive_bools,
    reason = "mirrors the explicit boolean host capability flags in AppHostConfig.ts"
)]
pub struct HostCapabilities {
    /// Hosting platform.
    pub target_platform: TargetPlatform,
    /// Requested storage backend (`None` selects platform default).
    pub storage_backend: Option<StorageBackend>,
    /// Requested bulk crypto backend (`None` selects platform default).
    pub bulk_crypto_backend: Option<BulkCryptoBackend>,
    /// Wrapping-key storage mode (`None` selects platform default).
    pub key_material_storage: Option<KeyMaterialStorage>,
    /// Whether the host reuses a single dedicated SQLite worker across switches.
    pub reuse_database_worker: bool,
    /// Whether persistent storage policy is enforced.
    pub persistent_storage: bool,
    /// Host supports saving files.
    pub file_saver: bool,
    /// Host supports viewing native files.
    pub file_viewer: bool,
    /// Host exposes a password keychain integration.
    pub password_keychain: bool,
    /// Host exposes a camera/document scanner.
    pub scanner: bool,
    /// Host supports store-hosted purchases.
    #[cfg(feature = "billing")]
    pub purchases: bool,
    /// Host supports direct in-app checkout.
    #[cfg(feature = "billing")]
    pub direct_checkout: bool,
    /// Host permits printing workflows.
    pub printing_enabled: bool,
    /// Host can clear staged native caches on device reset.
    pub native_cache_clear: bool,
}

/// Resolved execution profile derived from [`HostCapabilities`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapabilityEvaluation {
    /// Whether the declared capability combination is valid.
    pub valid: bool,
    /// Resolved storage backend.
    pub resolved_storage_backend: StorageBackend,
    /// Resolved bulk crypto backend.
    pub resolved_bulk_crypto_backend: BulkCryptoBackend,
    /// True when the engine must delegate bulk AES-256-GCM to `WebCrypto` to avoid
    /// the measured 55x-115x WASM software AES slowdown.
    pub requires_web_crypto_bulk_aead: bool,
    /// True when the host can link native SQLite / native Loro / native AES.
    pub supports_native_direct_io: bool,
    /// Diagnostic warnings for misconfigured or suboptimal combinations.
    pub warnings: Vec<String>,
}

/// Evaluates a host capability declaration into a deterministic execution profile.
#[must_use]
pub fn evaluate_capabilities(capabilities: &HostCapabilities) -> CapabilityEvaluation {
    let default_storage = match capabilities.target_platform {
        TargetPlatform::Web | TargetPlatform::Capacitor | TargetPlatform::Electrobun => {
            StorageBackend::OpfsWorker
        }
        TargetPlatform::Cli | TargetPlatform::Native => StorageBackend::NativeSqlite,
    };
    let resolved_storage_backend = capabilities.storage_backend.unwrap_or(default_storage);

    let default_crypto = match capabilities.target_platform {
        TargetPlatform::Web | TargetPlatform::Capacitor | TargetPlatform::Electrobun => {
            BulkCryptoBackend::WebCrypto
        }
        TargetPlatform::Cli | TargetPlatform::Native => BulkCryptoBackend::NativeRust,
    };
    let requested_crypto = capabilities.bulk_crypto_backend.unwrap_or(default_crypto);

    let default_key_material = match capabilities.target_platform {
        TargetPlatform::Web => KeyMaterialStorage::NonExtractableCryptoKey,
        TargetPlatform::Capacitor | TargetPlatform::Electrobun => KeyMaterialStorage::RawBytes,
        TargetPlatform::Cli | TargetPlatform::Native => KeyMaterialStorage::NativeKeychain,
    };
    let resolved_key_material = capabilities
        .key_material_storage
        .unwrap_or(default_key_material);

    let mut warnings = Vec::new();
    let mut valid = true;

    let is_webview_or_browser = matches!(
        capabilities.target_platform,
        TargetPlatform::Web | TargetPlatform::Capacitor | TargetPlatform::Electrobun
    );

    let resolved_bulk_crypto_backend = if is_webview_or_browser
        && requested_crypto == BulkCryptoBackend::NativeRust
    {
        warnings.push(
                "browser/webview target requested native Rust bulk crypto; overridden to WebCrypto to avoid WASM AES-GCM slowdown".to_owned(),
            );
        BulkCryptoBackend::WebCrypto
    } else {
        requested_crypto
    };

    if capabilities.target_platform == TargetPlatform::Web
        && resolved_storage_backend == StorageBackend::NativeSqlite
    {
        valid = false;
        warnings.push("web target cannot use native SQLite storage backend".to_owned());
    }

    if capabilities.target_platform == TargetPlatform::Web
        && resolved_key_material == KeyMaterialStorage::NativeKeychain
    {
        valid = false;
        warnings.push("web target cannot use native keychain wrapping storage".to_owned());
    }

    if matches!(
        capabilities.target_platform,
        TargetPlatform::Capacitor | TargetPlatform::Electrobun
    ) && resolved_key_material == KeyMaterialStorage::NonExtractableCryptoKey
    {
        warnings.push(
            "webview target requested non-extractable CryptoKey wrapping storage; raw-bytes is required for WKWebView structured-clone compatibility".to_owned(),
        );
    }

    if matches!(
        capabilities.target_platform,
        TargetPlatform::Capacitor | TargetPlatform::Electrobun
    ) && !capabilities.reuse_database_worker
        && resolved_storage_backend == StorageBackend::OpfsWorker
    {
        warnings.push(
            "webview OPFS worker target should set reuse_database_worker=true to avoid worker eviction on identity switches".to_owned(),
        );
    }

    let supports_native_direct_io = matches!(
        capabilities.target_platform,
        TargetPlatform::Cli | TargetPlatform::Native
    ) && resolved_storage_backend == StorageBackend::NativeSqlite;

    let requires_web_crypto_bulk_aead =
        resolved_bulk_crypto_backend == BulkCryptoBackend::WebCrypto;

    CapabilityEvaluation {
        valid,
        resolved_storage_backend,
        resolved_bulk_crypto_backend,
        requires_web_crypto_bulk_aead,
        supports_native_direct_io,
        warnings,
    }
}
