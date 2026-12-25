//! Production native [`HttpPort`] over `ureq` with `rustls` (`ring` + WebPKI
//! roots), HTTPS-only non-loopback enforcement, redirect blocking, response
//! size caps, and defense-in-depth cross-origin `Authorization` header refusal.

use std::fmt;
use std::io::Read;
use std::time::Duration;

use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
};

use crate::error::HostError;
use crate::targets::{extract_url_origin, is_loopback_host, validate_api_origin};

/// Default request timeout for native HTTP requests (`30s`).
pub const DEFAULT_HTTP_TIMEOUT_SECS: u64 = 30;
/// Default response body cap (`64 MiB`) protecting native hosts against OOM.
pub const DEFAULT_MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;

/// Configuration for [`NativeHttpPort`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeHttpConfig {
    /// Canonical Tearleads API origin (`https://api.tearleads.com`, etc.).
    pub api_origin: String,
    /// Per-request global timeout.
    pub timeout: Duration,
    /// Maximum allowed response body length in bytes.
    pub max_response_bytes: usize,
    /// User-Agent header value sent on API requests.
    pub user_agent: String,
}

impl NativeHttpConfig {
    /// Creates a validated default config for `api_origin`.
    ///
    /// # Errors
    /// Returns [`HostError::InvalidInput`] if `api_origin` fails origin validation.
    pub fn new(api_origin: &str) -> Result<Self, HostError> {
        let normalized = validate_api_origin(api_origin)?;
        Ok(Self {
            api_origin: normalized,
            timeout: Duration::from_secs(DEFAULT_HTTP_TIMEOUT_SECS),
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
            user_agent: format!("tearleads-host/{}", env!("CARGO_PKG_VERSION")),
        })
    }
}

/// Native synchronous [`HttpPort`] backed by `ureq` + `rustls`.
pub struct NativeHttpPort {
    api_origin: String,
    api_origin_lower: String,
    max_response_bytes: usize,
    agent: ureq::Agent,
}

impl fmt::Debug for NativeHttpPort {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NativeHttpPort")
            .field("api_origin", &self.api_origin)
            .field("max_response_bytes", &self.max_response_bytes)
            .finish_non_exhaustive()
    }
}

impl NativeHttpPort {
    /// Builds a [`NativeHttpPort`] with `rustls` (`ring` + `WebPKI` roots), zero
    /// automatic redirects (preventing cross-origin Bearer leaks or HTTPS
    /// downgrades via `3xx`), and `http_status_as_error(false)`.
    ///
    /// # Errors
    /// Returns [`HostError::InvalidInput`] if `config.api_origin` is invalid or
    /// `config.max_response_bytes == 0`.
    pub fn new(config: NativeHttpConfig) -> Result<Self, HostError> {
        let normalized = validate_api_origin(&config.api_origin)?;
        if config.max_response_bytes == 0 {
            return Err(HostError::InvalidInput(
                "max_response_bytes must be >= 1".to_owned(),
            ));
        }
        let tls_cfg = ureq::tls::TlsConfig::builder()
            .provider(ureq::tls::TlsProvider::Rustls)
            .unversioned_rustls_crypto_provider(crate::tls::shared_rustls_crypto_provider())
            .root_certs(ureq::tls::RootCerts::WebPki)
            .build();
        let ureq_cfg = ureq::Agent::config_builder()
            .tls_config(tls_cfg)
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_global(Some(config.timeout))
            .user_agent(config.user_agent)
            .build();
        let agent = ureq::Agent::new_with_config(ureq_cfg);
        Ok(Self {
            api_origin_lower: normalized.to_ascii_lowercase(),
            api_origin: normalized,
            max_response_bytes: config.max_response_bytes,
            agent,
        })
    }

    /// Configured API origin.
    #[must_use]
    pub fn api_origin(&self) -> &str {
        &self.api_origin
    }

    /// Resolves and validates `request.url`, enforcing HTTPS for non-loopback
    /// hosts and refusing cross-origin `Authorization` headers.
    fn resolve_and_validate_url(&self, request: &HttpRequest) -> Result<String, PortError> {
        let resolved = if request.url.starts_with('/') {
            format!("{}{}", self.api_origin, request.url)
        } else {
            request.url.clone()
        };
        let (origin, host) =
            extract_url_origin(&resolved).map_err(|e| PortError::InvalidInput(e.to_string()))?;
        let is_https = origin.starts_with("https://");
        let is_http = origin.starts_with("http://");
        if !is_https && !is_http {
            return Err(PortError::InvalidInput(
                "HTTP transport only allows https:// or loopback http:// URLs".to_owned(),
            ));
        }
        if is_http && !is_loopback_host(&host) {
            return Err(PortError::InvalidInput(format!(
                "refusing plaintext http:// request to non-loopback host '{host}'"
            )));
        }
        let has_auth = request
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("authorization"));
        if has_auth && origin.to_ascii_lowercase() != self.api_origin_lower {
            return Err(PortError::InvalidInput(
                "refusing to send Authorization header to cross-origin URL".to_owned(),
            ));
        }
        Ok(resolved)
    }
}

impl HttpPort for NativeHttpPort {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let url = self.resolve_and_validate_url(request)?;
        let response = match request.method {
            HttpMethod::Get => {
                let mut builder = self.agent.get(&url);
                for header in &request.headers {
                    builder = builder.header(header.name.as_str(), header.value.as_str());
                }
                builder.call()
            }
            HttpMethod::Delete => {
                let mut builder = self.agent.delete(&url);
                for header in &request.headers {
                    builder = builder.header(header.name.as_str(), header.value.as_str());
                }
                builder.call()
            }
            HttpMethod::Post => {
                let mut builder = self.agent.post(&url);
                for header in &request.headers {
                    builder = builder.header(header.name.as_str(), header.value.as_str());
                }
                builder.send(request.body.as_slice())
            }
            HttpMethod::Put => {
                let mut builder = self.agent.put(&url);
                for header in &request.headers {
                    builder = builder.header(header.name.as_str(), header.value.as_str());
                }
                builder.send(request.body.as_slice())
            }
            HttpMethod::Patch => {
                let mut builder = self.agent.patch(&url);
                for header in &request.headers {
                    builder = builder.header(header.name.as_str(), header.value.as_str());
                }
                builder.send(request.body.as_slice())
            }
        }
        .map_err(|err| PortError::Network(format!("HTTP transport failed: {err}")))?;

        let status = response.status().as_u16();
        let headers: Vec<HttpHeader> = response
            .headers()
            .iter()
            .filter_map(|(name, value)| {
                value.to_str().ok().map(|v| HttpHeader {
                    name: name.as_str().to_owned(),
                    value: v.to_owned(),
                })
            })
            .collect();

        let cap = u64::try_from(self.max_response_bytes).unwrap_or(u64::MAX);
        let mut reader = response
            .into_body()
            .into_reader()
            .take(cap.saturating_add(1));
        let mut body = Vec::new();
        reader
            .read_to_end(&mut body)
            .map_err(|err| PortError::Network(format!("HTTP body read failed: {err}")))?;
        if body.len() > self.max_response_bytes {
            return Err(PortError::Io(format!(
                "HTTP response body exceeded max size of {} bytes",
                self.max_response_bytes
            )));
        }

        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }
}
