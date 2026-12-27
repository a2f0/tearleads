//! Deployment environment targets, API origin validation, and signing
//! fingerprint validation.

use std::fmt;
use std::net::IpAddr;

use crate::error::HostError;

/// Canonical deployment target names shared by CLI, desktop, and mount hosts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum TargetName {
    /// Production Tearleads API (`https://api.tearleads.com`).
    Production,
    /// Staging Tearleads API (`https://api-staging.tearleads.com`).
    Staging,
    /// Local development API (`http://localhost:3001`).
    Development,
}

impl TargetName {
    /// All supported target names in canonical order.
    pub const ALL: [Self; 3] = [Self::Production, Self::Staging, Self::Development];

    /// Canonical lowercase target slug (`production`, `staging`, `development`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Production => "production",
            Self::Staging => "staging",
            Self::Development => "development",
        }
    }

    /// Canonical API origin URL for this target.
    #[must_use]
    pub const fn api_origin(self) -> &'static str {
        match self {
            Self::Production => "https://api.tearleads.com",
            Self::Staging => "https://api-staging.tearleads.com",
            Self::Development => "http://localhost:3001",
        }
    }

    /// Parses a target slug (`production`, `staging`, or `development`).
    ///
    /// # Errors
    /// Returns [`HostError::InvalidInput`] for unknown target names.
    pub fn parse(raw: &str) -> Result<Self, HostError> {
        match raw {
            "production" => Ok(Self::Production),
            "staging" => Ok(Self::Staging),
            "development" => Ok(Self::Development),
            _ => Err(HostError::InvalidInput(format!(
                "unknown target '{raw}' (expected production, staging, or development)"
            ))),
        }
    }
}

impl fmt::Display for TargetName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Returns `true` iff `value` is a 64-character lowercase hexadecimal SHA-256
/// signing key fingerprint.
#[must_use]
pub fn is_signing_fingerprint(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates and normalizes an API origin URL (`scheme://host[:port]`).
///
/// Enforces `https://` for every non-loopback host; `http://` is permitted ONLY
/// for explicit loopback hosts (`localhost`, `127.0.0.1`, `[::1]`).
///
/// # Errors
/// Returns [`HostError::InvalidInput`] for malformed origins, non-loopback
/// plaintext HTTP, embedded credentials, paths, queries, or fragments.
pub fn validate_api_origin(raw: &str) -> Result<String, HostError> {
    let trimmed = raw.trim().trim_end_matches('/');
    let (scheme, rest) = trimmed.split_once("://").ok_or_else(|| {
        HostError::InvalidInput("API origin must start with https:// or http://".to_owned())
    })?;
    let scheme_lower = scheme.to_ascii_lowercase();
    if scheme_lower != "https" && scheme_lower != "http" {
        return Err(HostError::InvalidInput(format!(
            "unsupported API origin scheme '{scheme}'"
        )));
    }
    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
    {
        return Err(HostError::InvalidInput(
            "API origin must contain only scheme, host, and optional port".to_owned(),
        ));
    }
    let host = extract_host_from_authority(rest)?;
    if scheme_lower == "http" && !is_loopback_host(&host) {
        return Err(HostError::InvalidInput(format!(
            "plain http:// is only allowed for loopback hosts, not '{host}'"
        )));
    }
    Ok(format!("{scheme_lower}://{rest}"))
}

/// Extracts the normalized lowercase host from a `host[:port]` authority string.
///
/// # Errors
/// Returns [`HostError::InvalidInput`] if the authority or port is malformed.
pub fn extract_host_from_authority(authority: &str) -> Result<String, HostError> {
    if let Some(bracketed) = authority.strip_prefix('[') {
        let (ipv6, after) = bracketed
            .split_once(']')
            .ok_or_else(|| HostError::InvalidInput("unclosed IPv6 host literal".to_owned()))?;
        if let Some(port) = after.strip_prefix(':') {
            validate_port(port)?;
        } else if !after.is_empty() {
            return Err(HostError::InvalidInput(
                "unexpected characters after IPv6 literal".to_owned(),
            ));
        }
        return Ok(format!("[{}]", ipv6.to_ascii_lowercase()));
    }
    let (host, port_opt) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if host.is_empty() || host.contains(':') {
        return Err(HostError::InvalidInput("invalid origin host".to_owned()));
    }
    if let Some(port) = port_opt {
        validate_port(port)?;
    }
    Ok(host.to_ascii_lowercase())
}

fn validate_port(port: &str) -> Result<(), HostError> {
    let parsed: u16 = port
        .parse()
        .map_err(|_| HostError::InvalidInput(format!("invalid port '{port}'")))?;
    if parsed == 0 {
        return Err(HostError::InvalidInput("port must be >= 1".to_owned()));
    }
    Ok(())
}

/// Returns `true` iff `host` is a loopback address (`localhost`, `*.localhost`,
/// `127.0.0.0/8`, `[::1]`, or IPv4-mapped loopback `[::ffff:127.0.0.0/8]`).
#[must_use]
pub fn is_loopback_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    let trimmed = lower
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&lower)
        .trim_end_matches('.');
    if trimmed == "localhost" || trimmed.ends_with(".localhost") {
        return true;
    }
    match trimmed.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => v4.is_loopback(),
        Ok(IpAddr::V6(v6)) => {
            v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
        Err(_) => false,
    }
}

/// Extracts `scheme://host[:port]` from an arbitrary `http(s)` or `ws(s)` URL.
///
/// # Errors
/// Returns [`HostError::InvalidInput`] if the URL lacks a valid scheme or authority.
pub fn extract_url_origin(url: &str) -> Result<(String, String), HostError> {
    let (scheme, rest) = url
        .split_once("://")
        .ok_or_else(|| HostError::InvalidInput("URL missing scheme://".to_owned()))?;
    let scheme_lower = scheme.to_ascii_lowercase();
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .filter(|a| !a.is_empty())
        .ok_or_else(|| HostError::InvalidInput("URL missing authority".to_owned()))?;
    if authority.contains('@') {
        return Err(HostError::InvalidInput(
            "URL must not contain embedded userinfo credentials".to_owned(),
        ));
    }
    let host = extract_host_from_authority(authority)?;
    Ok((format!("{scheme_lower}://{authority}"), host))
}
