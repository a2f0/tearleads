//! Canonical `scheme://host[:port]` origin parsing and validation based on
//! `canonicalAuthOrigin` in `packages/crypto/src/identity/challenge.ts`.

use crate::sync::SyncError;

/// Extracts and normalizes `raw` into canonical `scheme://host[:port]`.
///
/// Like TypeScript's `new URL(input).origin`, any path, query string, or
/// fragment suffix after the authority is stripped, scheme and ASCII host are
/// lowercased, and default ports (`:80` for `http`, `:443` for `https`) are
/// elided.
///
/// Deliberate stricter differences from WHATWG `new URL().origin`:
/// - Embedded userinfo (`user:pass@host`) is rejected rather than silently stripped.
/// - Port `0` is rejected.
/// - Hostnames are expected in already-normalized ASCII / bracketed-IPv6 form
///   (no IDNA punycode conversion or IPv6 canonical zero-compression).
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `raw` is not a valid HTTP(S) URL with a
/// clean authority.
pub fn canonical_auth_origin(raw: &str) -> Result<String, SyncError> {
    let trimmed = raw.trim();
    let (scheme, rest) = if let Some(after) = trimmed.strip_prefix("https://") {
        ("https", after)
    } else if let Some(after) = trimmed.strip_prefix("http://") {
        ("http", after)
    } else if let Some((prefix, _)) = trimmed.split_once("://") {
        if prefix.eq_ignore_ascii_case("https") || prefix.eq_ignore_ascii_case("http") {
            let lower_scheme = prefix.to_ascii_lowercase();
            let after = trimmed.get(prefix.len() + 3..).unwrap_or("");
            (
                if lower_scheme == "https" {
                    "https"
                } else {
                    "http"
                },
                after,
            )
        } else {
            return Err(SyncError::protocol(
                "Authentication origin must use http or https",
            ));
        }
    } else {
        return Err(SyncError::protocol(
            "Authentication origin must be an absolute URL",
        ));
    };

    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.chars().any(char::is_whitespace)
    {
        return Err(SyncError::protocol(
            "Authentication origin has an invalid authority",
        ));
    }

    let (host, port) = split_host_port(authority)?;
    validate_host(host)?;
    let lower_host = host.to_ascii_lowercase();
    let default_port = if scheme == "https" {
        Some(443)
    } else {
        Some(80)
    };
    if let Some(port_num) = port
        && Some(port_num) != default_port
    {
        Ok(format!("{scheme}://{lower_host}:{port_num}"))
    } else {
        Ok(format!("{scheme}://{lower_host}"))
    }
}

fn split_host_port(authority: &str) -> Result<(&str, Option<u16>), SyncError> {
    if let Some(after_open) = authority.strip_prefix('[') {
        let Some((ipv6, tail)) = after_open.split_once(']') else {
            return Err(SyncError::protocol(
                "Authentication origin IPv6 host is unclosed",
            ));
        };
        if ipv6.is_empty() {
            return Err(SyncError::protocol("Authentication origin host is empty"));
        }
        let host = authority
            .get(..=ipv6.len() + 1)
            .ok_or_else(|| SyncError::protocol("Authentication origin host slice error"))?;
        if tail.is_empty() {
            return Ok((host, None));
        }
        let Some(port_str) = tail.strip_prefix(':') else {
            return Err(SyncError::protocol(
                "Authentication origin authority has unexpected suffix",
            ));
        };
        let port = parse_port(port_str)?;
        return Ok((host, Some(port)));
    }
    if let Some((host, port_str)) = authority.rsplit_once(':') {
        if host.is_empty() || host.contains(':') {
            return Err(SyncError::protocol("Authentication origin host is invalid"));
        }
        let port = parse_port(port_str)?;
        Ok((host, Some(port)))
    } else {
        if authority.is_empty() {
            return Err(SyncError::protocol("Authentication origin host is empty"));
        }
        Ok((authority, None))
    }
}

fn validate_host(host: &str) -> Result<(), SyncError> {
    if let Some(ipv6) = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        if ipv6.is_empty()
            || !ipv6.contains(':')
            || !ipv6.bytes().all(|b| b.is_ascii_hexdigit() || b == b':')
        {
            return Err(SyncError::protocol(
                "Authentication origin IPv6 host contains invalid characters",
            ));
        }
        return Ok(());
    }
    if host.is_empty()
        || host.starts_with('.')
        || host.ends_with('.')
        || host.starts_with('-')
        || host.ends_with('-')
        || host.contains("..")
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
    {
        return Err(SyncError::protocol(
            "Authentication origin host contains invalid characters",
        ));
    }
    Ok(())
}

fn parse_port(port_str: &str) -> Result<u16, SyncError> {
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SyncError::protocol(
            "Authentication origin port must be numeric",
        ));
    }
    let port: u16 = port_str
        .parse()
        .map_err(|_| SyncError::protocol("Authentication origin port out of range"))?;
    if port == 0 {
        return Err(SyncError::protocol(
            "Authentication origin port must be >= 1",
        ));
    }
    Ok(port)
}
