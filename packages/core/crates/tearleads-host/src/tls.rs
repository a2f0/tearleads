//! Shared `rustls` (`ring` + `WebPKI` root certificates) configuration used by
//! both [`crate::http_port::NativeHttpPort`] and
//! [`crate::ws_port::NativeWebSocketPort`].
//!
//! Using `rustls` with `ring` and `WebPKI` roots eliminates `native-tls` /
//! OpenSSL linking and `cmake`/`nasm` build prerequisites so `tearleads-host`
//! cross-compiles cleanly to macOS, Linux, Windows, iOS, and Android.

use std::sync::{Arc, OnceLock};

use rustls::crypto::CryptoProvider;
use rustls::{ClientConfig, RootCertStore};

use crate::error::HostError;

/// Returns the process-wide shared `ring` `CryptoProvider` and ensures it is
/// registered as the `rustls` default when none has been installed yet.
pub(crate) fn shared_rustls_crypto_provider() -> Arc<CryptoProvider> {
    static PROVIDER: OnceLock<Arc<CryptoProvider>> = OnceLock::new();
    Arc::clone(PROVIDER.get_or_init(|| {
        // `rustls` 0.23.49 deprecated `ring` in favor of `aws-lc-rs` for TLS PQ
        // key exchange, but `aws-lc-sys` requires `cmake`/`nasm` across desktop
        // and mobile cross-compiles. Tearleads already applies FIPS 203/204
        // post-quantum E2EE at the application layer, so `ring` keeps mobile
        // and Windows builds self-contained.
        #[allow(deprecated)]
        let raw = rustls::crypto::ring::default_provider();
        let _ = CryptoProvider::install_default(raw.clone());
        Arc::new(raw)
    }))
}

/// Builds (and caches) a `rustls::ClientConfig` backed by `ring` and the
/// bundled Mozilla `WebPKI` root certificates.
pub(crate) fn shared_rustls_client_config() -> Result<Arc<ClientConfig>, HostError> {
    static CONFIG: OnceLock<Result<Arc<ClientConfig>, String>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let provider = shared_rustls_crypto_provider();
            let roots = RootCertStore {
                roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
            };
            ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .map(|builder| {
                    Arc::new(builder.with_root_certificates(roots).with_no_client_auth())
                })
                .map_err(|err| format!("failed to initialize rustls client config: {err}"))
        })
        .clone()
        .map_err(HostError::InvalidInput)
}
