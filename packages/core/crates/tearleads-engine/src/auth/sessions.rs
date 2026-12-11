//! Active session listing (`GET /auth/sessions`) and revocation
//! (`DELETE /auth/sessions/{sessionId}`) matching
//! `packages/api/src/routes/auth/sessions.ts` and
//! `packages/client-sdk/src/client/session/sessionListing.ts`.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};

use super::{opt_str, req_str};
use crate::sync::http::SyncHttpClient;
use crate::sync::{SyncError, is_sha256_hex};

/// Active server session metadata returned by `GET /auth/sessions`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserSessionSummary {
    /// 64-character lowercase hex session identifier.
    pub id: String,
    /// ISO-8601 creation timestamp.
    pub created_at: String,
    /// ISO-8601 last-active timestamp.
    pub last_active_at: String,
    /// Device ID that authenticated this session, if bound to an enrolled device.
    pub device_id: Option<String>,
    /// Distinct client IP addresses observed for this session.
    pub ip_addresses: Vec<String>,
    /// Most recent observed client IP address, if recorded.
    pub last_active_ip: Option<String>,
    /// Whether this session matches the caller's current Bearer token.
    pub is_current: bool,
    /// 64-character lowercase hex SHA-256 fingerprint of the authenticating signing key.
    pub signing_key_fingerprint: String,
}

/// Lists all active sessions for the authenticated user via `GET /auth/sessions`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, missing session, or malformed response.
pub fn list_active_sessions<H, K>(
    client: &mut SyncHttpClient<'_, H, K>,
) -> Result<Vec<UserSessionSummary>, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let resp = client.get_json("/auth/sessions", true)?;
    let arr = resp
        .get("sessions")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol("GET /auth/sessions response missing sessions array".to_owned())
        })?;
    let mut sessions = Vec::with_capacity(arr.len());
    for entry in arr {
        let id = req_str(entry, "id", "auth session")?;
        if !is_sha256_hex(id) {
            return Err(SyncError::Protocol(
                "auth session id must be 64 lowercase hex characters".to_owned(),
            ));
        }
        let signing_key_fingerprint = req_str(entry, "signingKeyFingerprint", "auth session")?;
        if !is_sha256_hex(signing_key_fingerprint) {
            return Err(SyncError::Protocol(
                "auth session signingKeyFingerprint must be 64 lowercase hex characters".to_owned(),
            ));
        }
        let created_at = req_str(entry, "createdAt", "auth session")?.to_owned();
        let last_active_at = req_str(entry, "lastActiveAt", "auth session")?.to_owned();
        let is_current = entry
            .get("isCurrent")
            .and_then(Value::as_bool)
            .ok_or_else(|| SyncError::Protocol("auth session missing isCurrent bool".to_owned()))?;
        let ip_arr = entry
            .get("ipAddresses")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                SyncError::Protocol("auth session missing ipAddresses array".to_owned())
            })?;
        let mut ip_addresses = Vec::with_capacity(ip_arr.len());
        for ip in ip_arr {
            let text = ip.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
                SyncError::Protocol("auth session ipAddresses must contain strings".to_owned())
            })?;
            ip_addresses.push(text.to_owned());
        }
        sessions.push(UserSessionSummary {
            id: id.to_owned(),
            created_at,
            last_active_at,
            device_id: opt_str(entry, "deviceId"),
            ip_addresses,
            last_active_ip: opt_str(entry, "lastActiveIp"),
            is_current,
            signing_key_fingerprint: signing_key_fingerprint.to_owned(),
        });
    }
    Ok(sessions)
}

/// Revokes a single active session via `DELETE /auth/sessions/{sessionId}`.
///
/// Returns `Ok(true)` if the session was revoked, or `Ok(false)` if the server
/// returned `404` (already expired or revoked), matching `destroySession` in
/// `@tearleads/client-sdk`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `session_id` is not 64 lowercase hex
/// characters, or any non-`404` [`SyncError`] returned by the server.
pub fn revoke_session<H, K>(
    client: &mut SyncHttpClient<'_, H, K>,
    session_id: &str,
) -> Result<bool, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if !is_sha256_hex(session_id) {
        return Err(SyncError::Protocol(
            "sessionId must be 64 lowercase hex characters".to_owned(),
        ));
    }
    let path = format!("/auth/sessions/{session_id}");
    match client.delete_json(&path, true) {
        Ok(_) => Ok(true),
        Err(SyncError::HttpStatus { status: 404, .. }) => Ok(false),
        Err(err) => Err(err),
    }
}
