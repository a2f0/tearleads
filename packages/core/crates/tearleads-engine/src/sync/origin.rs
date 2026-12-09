//! Canonical `scheme://host[:port]` origin parsing and validation based on
//! `canonicalAuthOrigin` in `packages/crypto/src/identity/challenge.ts`.

use super::SyncError;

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
            return Err(SyncError::Protocol(
                "Authentication origin must use http or https".to_owned(),
            ));
        }
    } else {
        return Err(SyncError::Protocol(
            "Authentication origin must be an absolute URL".to_owned(),
        ));
    };

    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.chars().any(char::is_whitespace)
    {
        return Err(SyncError::Protocol(
            "Authentication origin has an invalid authority".to_owned(),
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
            return Err(SyncError::Protocol(
                "Authentication origin IPv6 host is unclosed".to_owned(),
            ));
        };
        if ipv6.is_empty() {
            return Err(SyncError::Protocol(
                "Authentication origin host is empty".to_owned(),
            ));
        }
        let host = authority.get(..=ipv6.len() + 1).ok_or_else(|| {
            SyncError::Protocol("Authentication origin host slice error".to_owned())
        })?;
        if tail.is_empty() {
            return Ok((host, None));
        }
        let Some(port_str) = tail.strip_prefix(':') else {
            return Err(SyncError::Protocol(
                "Authentication origin authority has unexpected suffix".to_owned(),
            ));
        };
        let port = parse_port(port_str)?;
        return Ok((host, Some(port)));
    }
    if let Some((host, port_str)) = authority.rsplit_once(':') {
        if host.is_empty() || host.contains(':') {
            return Err(SyncError::Protocol(
                "Authentication origin host is invalid".to_owned(),
            ));
        }
        let port = parse_port(port_str)?;
        Ok((host, Some(port)))
    } else {
        if authority.is_empty() {
            return Err(SyncError::Protocol(
                "Authentication origin host is empty".to_owned(),
            ));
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
            return Err(SyncError::Protocol(
                "Authentication origin IPv6 host contains invalid characters".to_owned(),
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
        return Err(SyncError::Protocol(
            "Authentication origin host contains invalid characters".to_owned(),
        ));
    }
    Ok(())
}

fn parse_port(port_str: &str) -> Result<u16, SyncError> {
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SyncError::Protocol(
            "Authentication origin port must be numeric".to_owned(),
        ));
    }
    let port: u16 = port_str
        .parse()
        .map_err(|_| SyncError::Protocol("Authentication origin port out of range".to_owned()))?;
    if port == 0 {
        return Err(SyncError::Protocol(
            "Authentication origin port must be >= 1".to_owned(),
        ));
    }
    Ok(port)
}
