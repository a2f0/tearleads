//! Explicit wire-JSON parsing boundary for challenge-response authentication
//! (`POST /auth/challenge`, `POST /auth/verify`) and root user identity
//! responses (`GET /auth/user-identity/{userId}`).

use serde_json::Value;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_proto::v1::ArtifactJson;

use crate::sync::{SyncError, artifact_from_json, is_sha256_hex};

/// Borrowed wire JSON view over a `GET /auth/user-identity/{userId}` response
/// before key validation, `rootIdentityPop` verification, and pinning.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(crate) struct UserIdentityResponseWire<'a>(&'a Value);

/// Borrowed string fields parsed from [`UserIdentityResponseWire`].
pub(crate) struct ParsedUserIdentityKeys<'a> {
    pub(crate) signing_pk_b64: &'a str,
    pub(crate) signing_fp: &'a str,
    pub(crate) enc_pk_b64: &'a str,
    pub(crate) enc_fp: &'a str,
}

impl<'a> UserIdentityResponseWire<'a> {
    /// Wraps a decoded `GET /auth/user-identity/{userId}` JSON response.
    #[must_use]
    pub(crate) const fn from_wire(resp: &'a Value) -> Self {
        Self(resp)
    }

    /// Parses the required non-empty `userId` field.
    pub(crate) fn user_id(self) -> Result<&'a str, SyncError> {
        req_non_empty_str(self.0, "userId")
    }

    /// Parses the required root public key and fingerprint string fields.
    pub(crate) fn parse_keys(self) -> Result<ParsedUserIdentityKeys<'a>, SyncError> {
        Ok(ParsedUserIdentityKeys {
            signing_pk_b64: req_non_empty_str(self.0, "signingPublicKey")?,
            signing_fp: req_non_empty_str(self.0, "signingKeyFingerprint")?,
            enc_pk_b64: req_non_empty_str(self.0, "encapsulationPublicKey")?,
            enc_fp: req_non_empty_str(self.0, "encapsulationKeyFingerprint")?,
        })
    }

    /// Extracts and canonicalizes the required `rootIdentityPop` JSON object.
    ///
    /// Refuses fail-closed on missing, `null`, or non-object `rootIdentityPop`
    /// statements so a dishonest server cannot strip proof of possession.
    pub(crate) fn root_identity_pop_artifact(self) -> Result<ArtifactJson, SyncError> {
        let Some(pop_val) = self.0.get("rootIdentityPop") else {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                "user-identity response missing required rootIdentityPop",
            )));
        };
        if !pop_val.is_object() {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "user-identity rootIdentityPop must be a canonical JSON object",
            )));
        }
        artifact_from_json(pop_val)
    }
}

/// Borrowed fields parsed from a `POST /auth/verify` JSON response.
pub(crate) struct ParsedAuthVerifyResponse<'a> {
    pub(crate) token: &'a str,
    pub(crate) user_id: &'a str,
    pub(crate) ws_ticket: Option<&'a str>,
    pub(crate) organization_id: Option<&'a str>,
    pub(crate) root_container_id: Option<&'a str>,
    pub(crate) is_root: bool,
    pub(crate) two_factor_device_token: Option<&'a str>,
    pub(crate) user_device_head_version: Option<i64>,
    pub(crate) user_device_head_state_hash: Option<&'a str>,
}

/// Parses a `POST /auth/challenge` JSON response and validates its 64-hex challenge.
pub(crate) fn parse_auth_challenge_response(resp: &Value) -> Result<String, SyncError> {
    resp.get("challenge")
        .and_then(Value::as_str)
        .filter(|c| is_sha256_hex(c))
        .map(str::to_owned)
        .ok_or_else(|| SyncError::protocol("POST /auth/challenge returned invalid challenge hex"))
}

/// Parses a `POST /auth/verify` JSON response, refusing responses that do not
/// confirm `authenticated: true` or omit `token` / `userId`.
pub(crate) fn parse_auth_verify_response(
    resp: &Value,
) -> Result<ParsedAuthVerifyResponse<'_>, SyncError> {
    let authenticated = resp.get("authenticated").and_then(Value::as_bool);
    if authenticated != Some(true) {
        return Err(SyncError::protocol(
            "POST /auth/verify did not return authenticated: true",
        ));
    }
    let token = req_non_empty_str(resp, "token")?;
    let user_id = req_non_empty_str(resp, "userId")?;
    let user_device_head = resp.get("userDeviceHead").and_then(Value::as_object);
    let user_device_head_version = user_device_head
        .and_then(|h| h.get("version"))
        .and_then(Value::as_i64);
    let user_device_head_state_hash = user_device_head
        .and_then(|h| h.get("stateHash"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    Ok(ParsedAuthVerifyResponse {
        token,
        user_id,
        ws_ticket: opt_non_empty_str(resp, "wsTicket"),
        organization_id: opt_non_empty_str(resp, "organizationId"),
        root_container_id: opt_non_empty_str(resp, "rootContainerId"),
        is_root: resp.get("isRoot").and_then(Value::as_bool).unwrap_or(false),
        two_factor_device_token: opt_non_empty_str(resp, "twoFactorDeviceToken"),
        user_device_head_version,
        user_device_head_state_hash,
    })
}

#[inline(never)]
fn req_non_empty_str<'a>(val: &'a Value, key: &str) -> Result<&'a str, SyncError> {
    opt_non_empty_str(val, key)
        .ok_or_else(|| SyncError::Protocol(format!("auth response missing string field {key}")))
}

#[inline(never)]
fn opt_non_empty_str<'a>(val: &'a Value, key: &str) -> Option<&'a str> {
    val.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}
