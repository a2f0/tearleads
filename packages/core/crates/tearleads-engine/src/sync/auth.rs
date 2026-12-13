//! Challenge-response authentication (`POST /auth/challenge`, `POST /auth/verify`,
//! `POST /auth/logout`) and verified immutable user-identity pinning
//! (`GET /auth/user-identity/{userId}` -> `trusted_user_identity_pins`).

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES, ml_kem1024_is_valid_public_key,
};

use super::SyncError;
use super::crypto::sign_auth_challenge;
use super::http::{LoginWsTicket, SessionContext, SyncHttpClient};
use super::{hex_lower, is_sha256_hex, validate_path_segment};

const ML_DSA_87_SUITE: &str = "ML-DSA-87";
const ML_KEM_1024_SUITE: &str = "ML-KEM-1024";

/// Optional two-factor proof supplied on `POST /auth/verify`.
#[derive(Clone, PartialEq, Eq)]
pub enum TwoFactorCredential<'a> {
    /// 6-digit TOTP authenticator code.
    TotpCode(&'a str),
    /// Single-use recovery code.
    RecoveryCode(&'a str),
}

impl std::fmt::Debug for TwoFactorCredential<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TotpCode(_) => f.write_str("TwoFactorCredential::TotpCode([REDACTED])"),
            Self::RecoveryCode(_) => f.write_str("TwoFactorCredential::RecoveryCode([REDACTED])"),
        }
    }
}

/// Optional parameters for [`authenticate_with_signing_key`].
#[derive(Default, Clone)]
pub struct AuthenticateOptions<'a> {
    /// Target user ID being authenticated. When an active session is already
    /// installed on `client` for a different user, authentication is refused
    /// before calling `/auth/challenge` so no orphaned server session is minted;
    /// when `/auth/verify` returns a different `userId`, the new token is
    /// revoked and authentication fails.
    pub user_id: Option<&'a str>,
    /// Pre-fetched 64-hex challenge string from `POST /auth/challenge`. When
    /// `Some`, skips issuing a second `POST /auth/challenge` request.
    pub challenge_hex: Option<&'a str>,
    /// Two-factor verification code when prompted (`401 two_factor_required`).
    pub two_factor: Option<TwoFactorCredential<'a>>,
    /// Whether the server should remember this device for 2FA (`rememberDevice`).
    pub remember_device: bool,
    /// Request a short-lived single-use device handoff token (`singleUseDeviceToken`)
    /// when `two_factor` is supplied and `remember_device` is `false`.
    pub single_use_device_token: bool,
    /// Trusted-device token returned by a previous 2FA login.
    pub two_factor_device_token: Option<&'a str>,
}

impl std::fmt::Debug for AuthenticateOptions<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthenticateOptions")
            .field("user_id", &self.user_id)
            .field("challenge_hex", &self.challenge_hex.map(|_| "[PRESENT]"))
            .field("two_factor", &self.two_factor)
            .field("remember_device", &self.remember_device)
            .field("single_use_device_token", &self.single_use_device_token)
            .field(
                "two_factor_device_token",
                &self.two_factor_device_token.map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

/// Result returned by [`authenticate_with_signing_key`] after binding the new
/// [`SessionContext`] on the client.
#[derive(Clone, PartialEq, Eq)]
pub struct AuthenticatedSession {
    /// Actor-bound session context installed on [`SyncHttpClient`].
    pub session: SessionContext,
    /// Authenticated user's personal/default organization ID, if returned.
    pub organization_id: Option<String>,
    /// User's root container ID, if returned.
    pub root_container_id: Option<String>,
    /// Whether this user has root operator privileges.
    pub is_root: bool,
    /// Newly issued trusted-device 2FA token, if any.
    pub two_factor_device_token: Option<String>,
}

impl std::fmt::Debug for AuthenticatedSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthenticatedSession")
            .field("session", &self.session)
            .field("organization_id", &self.organization_id)
            .field("root_container_id", &self.root_container_id)
            .field("is_root", &self.is_root)
            .field(
                "two_factor_device_token",
                &self.two_factor_device_token.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

/// Executes the two-step ML-DSA-87 challenge-response login (`POST /auth/challenge`
/// -> domain-separated `tearleads.auth.challenge.v2` signature -> `POST /auth/verify`)
/// and installs the resulting actor-bound [`SessionContext`] on `client`.
///
/// # Errors
/// Returns [`SyncError`] on invalid key material, HTTP/2FA/suspension errors,
/// actor mismatch on renewal (`SessionRetryIdentity`), or malformed responses.
pub fn authenticate_with_signing_key<H, K, R>(
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    signing_public_key: &[u8],
    signing_secret_key: &[u8],
    options: &AuthenticateOptions<'_>,
) -> Result<AuthenticatedSession, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    if signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err(SyncError::Crypto(format!(
            "signing public key must be {ML_DSA87_PUBLIC_KEY_BYTES} bytes"
        )));
    }
    if let (Some(current), Some(requested_uid)) = (client.session(), options.user_id)
        && current.user_id != requested_uid
    {
        return Err(SyncError::SessionActorChanged {
            expected_user_id: current.user_id.clone(),
            actual_user_id: requested_uid.to_owned(),
        });
    }
    let fingerprint = hex_lower(&sha256_bytes(signing_public_key));
    let challenge = resolve_auth_challenge(client, &fingerprint, options.challenge_hex)?;

    let api_origin = client.api_origin().to_owned();
    let signature = sign_auth_challenge(
        &api_origin,
        &challenge,
        &fingerprint,
        signing_secret_key,
        rng,
    )?;

    let verify_body = build_auth_verify_body(fingerprint, signature, options);
    let resp = client.post_json("/auth/verify", Some(&verify_body), false)?;
    let authenticated = resp.get("authenticated").and_then(Value::as_bool);
    if authenticated != Some(true) {
        return Err(SyncError::Protocol(
            "POST /auth/verify did not return authenticated: true".to_owned(),
        ));
    }
    let token = req_non_empty_str(&resp, "token")?;
    let user_id = req_non_empty_str(&resp, "userId")?;
    if let Some(requested_uid) = options.user_id
        && user_id != requested_uid
    {
        client.revoke_token_best_effort(&token);
        return Err(SyncError::SessionActorChanged {
            expected_user_id: requested_uid.to_owned(),
            actual_user_id: user_id,
        });
    }
    let ws_ticket = opt_non_empty_str(&resp, "wsTicket");
    let previous_token = client.session().map(|s| s.token.clone());
    let now = client.now_ms();
    let session = SessionContext {
        user_id,
        token: token.clone(),
        issued_at_ms: now,
        login_ws_ticket: ws_ticket.map(|ticket| LoginWsTicket {
            ticket,
            issued_at_ms: now,
        }),
    };
    if let Err(err) = client.set_session(session.clone()) {
        client.revoke_token_best_effort(&token);
        return Err(err);
    }
    if let Some(old_token) = previous_token
        && old_token != token
    {
        client.revoke_token_best_effort(&old_token);
    }

    Ok(AuthenticatedSession {
        session,
        organization_id: opt_non_empty_str(&resp, "organizationId"),
        root_container_id: opt_non_empty_str(&resp, "rootContainerId"),
        is_root: resp.get("isRoot").and_then(Value::as_bool).unwrap_or(false),
        two_factor_device_token: opt_non_empty_str(&resp, "twoFactorDeviceToken"),
    })
}

fn resolve_auth_challenge<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    fingerprint: &str,
    supplied_challenge: Option<&str>,
) -> Result<String, SyncError> {
    if let Some(supplied) = supplied_challenge {
        if !is_sha256_hex(supplied) {
            return Err(SyncError::Protocol(
                "supplied auth challenge must be 64-char lowercase hex".to_owned(),
            ));
        }
        return Ok(supplied.to_owned());
    }
    let challenge_resp = client.post_json(
        "/auth/challenge",
        Some(&json!({ "fingerprint": fingerprint })),
        false,
    )?;
    challenge_resp
        .get("challenge")
        .and_then(Value::as_str)
        .filter(|c| is_sha256_hex(c))
        .map(str::to_owned)
        .ok_or_else(|| {
            SyncError::Protocol("POST /auth/challenge returned invalid challenge hex".to_owned())
        })
}

fn build_auth_verify_body(
    fingerprint: String,
    signature: String,
    options: &AuthenticateOptions<'_>,
) -> Value {
    let mut verify_body = serde_json::Map::new();
    verify_body.insert("fingerprint".to_owned(), Value::String(fingerprint));
    verify_body.insert("signature".to_owned(), Value::String(signature));
    if let Some(tf) = &options.two_factor {
        let (code, method) = match tf {
            TwoFactorCredential::TotpCode(code) => (*code, "totp"),
            TwoFactorCredential::RecoveryCode(code) => (*code, "recovery_code"),
        };
        let mut tf_map = serde_json::Map::new();
        tf_map.insert("code".to_owned(), Value::String(code.to_owned()));
        tf_map.insert("method".to_owned(), Value::String(method.to_owned()));
        tf_map.insert(
            "rememberDevice".to_owned(),
            Value::Bool(options.remember_device),
        );
        if options.single_use_device_token {
            tf_map.insert("singleUseDeviceToken".to_owned(), Value::Bool(true));
        }
        verify_body.insert("twoFactor".to_owned(), Value::Object(tf_map));
    }
    if let Some(device_token) = options.two_factor_device_token {
        verify_body.insert(
            "twoFactorDeviceToken".to_owned(),
            Value::String(device_token.to_owned()),
        );
    }
    Value::Object(verify_body)
}

/// Logs out the current session via `POST /auth/logout`, always clearing local
/// credentials before returning any server error.
///
/// # Errors
/// Returns [`SyncError`] if the HTTP logout call fails.
pub fn logout_session<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
) -> Result<(), SyncError> {
    let res = client.post_json("/auth/logout", None, true);
    client.clear_session();
    res.map(|_| ())
}

/// Fetches a user's root identity keys from `GET /auth/user-identity/{userId}`,
/// validates ML-DSA-87 and ML-KEM-1024 public keys against their SHA-256
/// fingerprints, and pins/checks them in `trusted_user_identity_pins`.
///
/// Any conflict with an already-pinned identity raises
/// [`tearleads_client::repos::RepoError::EquivocationDetected`] (`DurableIdentityBinding.tla`).
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, malformed/mismatched keys, or pin equivocation.
pub fn fetch_and_pin_user_identity<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    user_id: &str,
    provenance: IdentityPinProvenance,
    now_iso: &str,
) -> Result<TrustedUserIdentityPin, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(user_id, "userId")?;
    let path = format!("/auth/user-identity/{user_id}");
    let resp = client.get_json(&path, true)?;
    verify_and_pin_user_identity_response(
        storage,
        client.api_origin(),
        user_id,
        &resp,
        provenance,
        now_iso,
    )
}

pub(crate) fn verify_and_pin_user_identity_response<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    resp: &Value,
    provenance: IdentityPinProvenance,
    now_iso: &str,
) -> Result<TrustedUserIdentityPin, SyncError> {
    let resp_user_id = req_non_empty_str(resp, "userId")?;
    if resp_user_id != user_id {
        return Err(SyncError::Protocol(format!(
            "user-identity response userId mismatch: expected {user_id}, got {resp_user_id}"
        )));
    }
    let signing_pk_b64 = req_non_empty_str(resp, "signingPublicKey")?;
    let signing_fp = req_non_empty_str(resp, "signingKeyFingerprint")?;
    let enc_pk_b64 = req_non_empty_str(resp, "encapsulationPublicKey")?;
    let enc_fp = req_non_empty_str(resp, "encapsulationKeyFingerprint")?;

    let signing_pk = decode_canonical_base64(&signing_pk_b64).ok_or_else(|| {
        SyncError::Crypto("user signingPublicKey is not canonical base64".to_owned())
    })?;
    if signing_pk.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err(SyncError::Crypto(format!(
            "user signingPublicKey must be {ML_DSA87_PUBLIC_KEY_BYTES} bytes"
        )));
    }
    if hex_lower(&sha256_bytes(&signing_pk)) != signing_fp {
        return Err(SyncError::Crypto(
            "user signingKeyFingerprint does not match signingPublicKey".to_owned(),
        ));
    }

    let enc_pk = decode_canonical_base64(&enc_pk_b64).ok_or_else(|| {
        SyncError::Crypto("user encapsulationPublicKey is not canonical base64".to_owned())
    })?;
    if enc_pk.len() != ML_KEM1024_PUBLIC_KEY_BYTES || !ml_kem1024_is_valid_public_key(&enc_pk) {
        return Err(SyncError::Crypto(
            "user encapsulationPublicKey is not a valid ML-KEM-1024 public key".to_owned(),
        ));
    }
    if hex_lower(&sha256_bytes(&enc_pk)) != enc_fp {
        return Err(SyncError::Crypto(
            "user encapsulationKeyFingerprint does not match encapsulationPublicKey".to_owned(),
        ));
    }

    let pin = TrustedUserIdentityPin {
        identity_trust_domain: api_origin.to_owned(),
        user_id: user_id.to_owned(),
        format_version: 1,
        signing_suite: ML_DSA_87_SUITE.to_owned(),
        signing_public_key: signing_pk_b64,
        signing_key_fingerprint: signing_fp,
        encapsulation_suite: ML_KEM_1024_SUITE.to_owned(),
        encapsulation_public_key: enc_pk_b64,
        encapsulation_key_fingerprint: enc_fp,
        first_seen_at: now_iso.to_owned(),
        provenance,
    };
    Ok(upsert_trusted_user_identity_pin(storage, &pin)?)
}

fn req_non_empty_str(val: &Value, key: &str) -> Result<String, SyncError> {
    val.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| SyncError::Protocol(format!("auth response missing string field {key}")))
}

fn opt_non_empty_str(val: &Value, key: &str) -> Option<String> {
    val.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}
