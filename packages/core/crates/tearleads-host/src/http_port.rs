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
    api_is_loopback: bool,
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

fn apply_headers<B>(
    mut builder: ureq::RequestBuilder<B>,
    headers: &[HttpHeader],
) -> ureq::RequestBuilder<B> {
    for header in headers {
        builder = builder.header(header.name.as_str(), header.value.as_str());
    }
    builder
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
        let (_, api_host) = extract_url_origin(&normalized)?;
        let api_is_loopback = is_loopback_host(&api_host);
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
            api_is_loopback,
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
        let target_is_loopback = is_loopback_host(&host);
        if !self.api_is_loopback {
            if is_http {
                return Err(PortError::InvalidInput(format!(
                    "refusing plaintext http:// request to '{host}' when API origin is non-loopback"
                )));
            }
            if target_is_loopback {
                return Err(PortError::InvalidInput(format!(
                    "refusing loopback request to '{host}' when API origin is non-loopback"
                )));
            }
        } else if is_http && !target_is_loopback {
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

    /// Executes one HTTP request using an explicit per-request response body cap.
    ///
    /// Takes `&self` (sharing `ureq::Agent`'s internal connection pool safely
    /// across concurrent sync worker threads).
    ///
    /// # Errors
    /// Returns [`PortError::InvalidInput`] for forbidden schemes/origins,
    /// [`PortError::Network`] on transport failures, or [`PortError::Io`] when
    /// the response exceeds `max_response_bytes`.
    pub fn send_with_max_bytes(
        &self,
        request: &HttpRequest,
        max_response_bytes: usize,
    ) -> Result<HttpResponse, PortError> {
        if max_response_bytes == 0 {
            return Err(PortError::InvalidInput(
                "max_response_bytes must be >= 1".to_owned(),
            ));
        }
        let url = self.resolve_and_validate_url(request)?;
        let response =
            match request.method {
                HttpMethod::Get => apply_headers(self.agent.get(&url), &request.headers).call(),
                HttpMethod::Delete if request.body.is_empty() => {
                    apply_headers(self.agent.delete(&url), &request.headers).call()
                }
                HttpMethod::Delete => {
                    apply_headers(self.agent.delete(&url).force_send_body(), &request.headers)
                        .send(request.body.as_slice())
                }
                HttpMethod::Post => apply_headers(self.agent.post(&url), &request.headers)
                    .send(request.body.as_slice()),
                HttpMethod::Put => apply_headers(self.agent.put(&url), &request.headers)
                    .send(request.body.as_slice()),
                HttpMethod::Patch => apply_headers(self.agent.patch(&url), &request.headers)
                    .send(request.body.as_slice()),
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

        if let Some(declared) = headers
            .iter()
            .find(|h| h.name.eq_ignore_ascii_case("content-length"))
            .and_then(|h| h.value.trim().parse::<u64>().ok())
            && declared > u64::try_from(max_response_bytes).unwrap_or(u64::MAX)
        {
            return Err(PortError::Io(format!(
                "HTTP response content-length ({declared} bytes) exceeded max size of {max_response_bytes} bytes"
            )));
        }

        let cap = u64::try_from(max_response_bytes).unwrap_or(u64::MAX);
        let mut reader = response
            .into_body()
            .into_reader()
            .take(cap.saturating_add(1));
        let mut body = Vec::new();
        reader
            .read_to_end(&mut body)
            .map_err(|err| PortError::Network(format!("HTTP body read failed: {err}")))?;
        if body.len() > max_response_bytes {
            return Err(PortError::Io(format!(
                "HTTP response body exceeded max size of {max_response_bytes} bytes"
            )));
        }

        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }
}

impl HttpPort for NativeHttpPort {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.send_with_max_bytes(request, self.max_response_bytes)
    }
}
