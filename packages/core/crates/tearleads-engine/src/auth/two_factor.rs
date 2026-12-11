//! Two-factor authentication management endpoints matching
//! `packages/api/src/routes/auth/twoFactor.ts` and
//! `packages/client-sdk/src/client/twoFactor/index.ts`:
//! - `GET /auth/two-factor`
//! - `POST /auth/two-factor/setup` (root-key signed + single-use challenge retry)
//! - `POST /auth/two-factor/enable` (root-key signed)
//! - `POST /auth/two-factor/disable`
//! - `POST /auth/two-factor/recovery-codes`

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ml_dsa87_sign};
use zeroize::Zeroizing;

use super::{opt_str, req_str};
use crate::sync::crypto::{two_factor_enable_signing_bytes, two_factor_setup_signing_bytes};
use crate::sync::http::SyncHttpClient;
use crate::sync::{SyncError, hex_lower, is_sha256_hex};

/// Server error code returned when a fresh root-key signature challenge is required.
pub const TWO_FACTOR_ROOT_KEY_REQUIRED_CODE: &str = "two_factor_root_key_required";
/// Server error code returned when a TOTP or recovery code is invalid.
pub const TWO_FACTOR_INVALID_CODE: &str = "two_factor_invalid";
/// Server error code returned when 2FA verification is temporarily rate-limited.
pub const TWO_FACTOR_LOCKED_CODE: &str = "two_factor_locked";
/// Server error code returned when an organization policy forbids disabling 2FA.
pub const TWO_FACTOR_REQUIRED_BY_ORGANIZATION_CODE: &str = "two_factor_required_by_organization";

/// Verification method for disabling 2FA or regenerating recovery codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TwoFactorMethod {
    /// 6-digit TOTP authenticator code (`"totp"`).
    Totp,
    /// Single-use recovery code (`"recovery_code"`).
    RecoveryCode,
}

impl TwoFactorMethod {
    /// Canonical API wire string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Totp => "totp",
            Self::RecoveryCode => "recovery_code",
        }
    }
}

/// Current account 2FA status returned by `GET /auth/two-factor` and `POST /auth/two-factor/disable`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TwoFactorStatus {
    /// Whether TOTP two-factor authentication is currently enabled.
    pub enabled: bool,
    /// Remaining unused recovery codes.
    pub recovery_codes_remaining: u32,
    /// Organization IDs enforcing mandatory 2FA for this user.
    pub required_by_organization_ids: Vec<String>,
    /// Whether the current session has completed 2FA verification.
    pub session_verified: bool,
}

/// Pending 2FA setup material returned by `POST /auth/two-factor/setup`.
#[derive(Clone, PartialEq, Eq)]
pub struct TwoFactorSetup {
    /// Provisioning `otpauth://` URI for authenticator apps.
    pub otpauth_uri: Zeroizing<String>,
    /// Base32 TOTP shared secret.
    pub secret: Zeroizing<String>,
    /// 64-hex single-use setup challenge bound to the root-key enable signature.
    pub setup_challenge: String,
}

impl std::fmt::Debug for TwoFactorSetup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TwoFactorSetup")
            .field("otpauth_uri", &"[REDACTED]")
            .field("secret", &"[REDACTED]")
            .field("setup_challenge", &self.setup_challenge)
            .finish()
    }
}

/// Result returned by `POST /auth/two-factor/enable`.
#[derive(Clone, PartialEq, Eq)]
pub struct TwoFactorEnableResult {
    /// Always `true` on success.
    pub enabled: bool,
    /// Newly generated single-use recovery codes (caller must display/store once).
    pub recovery_codes: Vec<Zeroizing<String>>,
    /// Trusted-device token when `remember_device` was requested and issued.
    pub device_token: Option<Zeroizing<String>>,
}

impl std::fmt::Debug for TwoFactorEnableResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TwoFactorEnableResult")
            .field("enabled", &self.enabled)
            .field("recovery_codes_count", &self.recovery_codes.len())
            .field(
                "device_token",
                &self.device_token.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

/// Newly regenerated recovery codes returned by `POST /auth/two-factor/recovery-codes`.
#[derive(Clone, PartialEq, Eq)]
pub struct TwoFactorRecoveryCodes {
    /// Fresh single-use recovery codes replacing all prior unused codes.
    pub recovery_codes: Vec<Zeroizing<String>>,
}

impl std::fmt::Debug for TwoFactorRecoveryCodes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TwoFactorRecoveryCodes")
            .field("recovery_codes_count", &self.recovery_codes.len())
            .finish()
    }
}

/// Fetches the authenticated user's 2FA status from `GET /auth/two-factor`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP error or malformed response.
pub fn get_two_factor_status<H, K>(
    client: &mut SyncHttpClient<'_, H, K>,
) -> Result<TwoFactorStatus, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let resp = client.get_json("/auth/two-factor", true)?;
    parse_two_factor_status(&resp, "GET /auth/two-factor")
}

/// Begins TOTP 2FA setup via `POST /auth/challenge` + root ML-DSA-87 signature
/// over `tearleads.auth.two-factor-setup.v1` + `POST /auth/two-factor/setup`.
///
/// Because `POST /auth/challenge` issues a single-use challenge per fingerprint,
/// a concurrent challenge consumption can produce `403 two_factor_root_key_required`;
/// matching `client-sdk`, this retries ONCE with a fresh challenge.
///
/// # Errors
/// Returns [`SyncError`] on invalid root key, RNG/signing error, HTTP failure,
/// or malformed setup payload.
pub fn begin_two_factor_setup<H, K, R>(
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    root_signing_public_key: &[u8],
    root_signing_secret_key: &[u8],
) -> Result<TwoFactorSetup, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let root_fp = validate_root_signing_public_key(root_signing_public_key)?;
    let api_origin = client.api_origin().to_owned();
    for attempt in 0..2_u8 {
        let challenge_resp = client.post_json(
            "/auth/challenge",
            Some(&json!({ "fingerprint": root_fp })),
            false,
        )?;
        let challenge = challenge_resp
            .get("challenge")
            .and_then(Value::as_str)
            .filter(|c| is_sha256_hex(c))
            .ok_or_else(|| {
                SyncError::Protocol(
                    "POST /auth/challenge returned invalid challenge hex for 2FA setup".to_owned(),
                )
            })?;
        let signing_bytes = two_factor_setup_signing_bytes(&api_origin, challenge, &root_fp)?;
        let root_signature = sign_with_ml_dsa87(&signing_bytes, root_signing_secret_key, rng)?;
        match client.post_json(
            "/auth/two-factor/setup",
            Some(&json!({ "rootSignature": root_signature })),
            true,
        ) {
            Ok(resp) => {
                let otpauth_uri = req_str(&resp, "otpauthUri", "two-factor setup")?.to_owned();
                let secret = req_str(&resp, "secret", "two-factor setup")?.to_owned();
                let setup_challenge = req_str(&resp, "setupChallenge", "two-factor setup")?;
                if !is_sha256_hex(setup_challenge) {
                    return Err(SyncError::Protocol(
                        "two-factor setup returned non-canonical setupChallenge".to_owned(),
                    ));
                }
                return Ok(TwoFactorSetup {
                    otpauth_uri: Zeroizing::new(otpauth_uri),
                    secret: Zeroizing::new(secret),
                    setup_challenge: setup_challenge.to_owned(),
                });
            }
            Err(SyncError::HttpStatus {
                status: 403,
                code: Some(ref code),
                ..
            }) if attempt == 0 && code == TWO_FACTOR_ROOT_KEY_REQUIRED_CODE => {}
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::Protocol(
        "two-factor setup exhausted challenge retry".to_owned(),
    ))
}

/// Enables TOTP 2FA via `POST /auth/two-factor/enable`, signing
/// `tearleads.auth.two-factor-enable.v1` with the root ML-DSA-87 secret key.
///
/// # Errors
/// Returns [`SyncError`] on invalid inputs, signing failure, HTTP failure, or
/// malformed response.
pub fn enable_two_factor<H, K, R>(
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    root_signing_public_key: &[u8],
    root_signing_secret_key: &[u8],
    setup_challenge: &str,
    totp_code: &str,
    remember_device: bool,
) -> Result<TwoFactorEnableResult, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    if totp_code.trim().is_empty() {
        return Err(SyncError::Protocol(
            "two-factor enable requires a non-empty TOTP code".to_owned(),
        ));
    }
    if !is_sha256_hex(setup_challenge) {
        return Err(SyncError::Protocol(
            "two-factor enable requires a 64-hex setupChallenge".to_owned(),
        ));
    }
    let root_fp = validate_root_signing_public_key(root_signing_public_key)?;
    let api_origin = client.api_origin().to_owned();
    let signing_bytes = two_factor_enable_signing_bytes(&api_origin, &root_fp, setup_challenge)?;
    let root_signature = sign_with_ml_dsa87(&signing_bytes, root_signing_secret_key, rng)?;

    let body = json!({
        "code": totp_code,
        "rememberDevice": remember_device,
        "rootSignature": root_signature,
        "setupChallenge": setup_challenge,
    });
    let resp = client.post_json("/auth/two-factor/enable", Some(&body), true)?;
    let enabled = resp
        .get("enabled")
        .and_then(Value::as_bool)
        .filter(|&v| v)
        .ok_or_else(|| {
            SyncError::Protocol("two-factor enable did not return enabled: true".to_owned())
        })?;
    let recovery_codes = parse_recovery_codes(&resp, "two-factor enable")?;
    let device_token = opt_str(&resp, "deviceToken").map(Zeroizing::new);
    Ok(TwoFactorEnableResult {
        enabled,
        recovery_codes,
        device_token,
    })
}

/// Disables TOTP 2FA via `POST /auth/two-factor/disable`.
///
/// # Errors
/// Returns [`SyncError`] on empty code, HTTP failure (e.g.
/// `two_factor_required_by_organization`), or malformed response.
pub fn disable_two_factor<H, K>(
    client: &mut SyncHttpClient<'_, H, K>,
    code: &str,
    method: TwoFactorMethod,
) -> Result<TwoFactorStatus, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if code.trim().is_empty() {
        return Err(SyncError::Protocol(
            "two-factor disable requires a non-empty verification code".to_owned(),
        ));
    }
    let body = json!({
        "code": code,
        "method": method.as_str(),
    });
    let resp = client.post_json("/auth/two-factor/disable", Some(&body), true)?;
    parse_two_factor_status(&resp, "POST /auth/two-factor/disable")
}

/// Regenerates all single-use 2FA recovery codes via `POST /auth/two-factor/recovery-codes`.
///
/// # Errors
/// Returns [`SyncError`] on empty code, HTTP failure, or malformed response.
pub fn regenerate_two_factor_recovery_codes<H, K>(
    client: &mut SyncHttpClient<'_, H, K>,
    code: &str,
    method: TwoFactorMethod,
) -> Result<TwoFactorRecoveryCodes, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if code.trim().is_empty() {
        return Err(SyncError::Protocol(
            "recovery-code regeneration requires a non-empty verification code".to_owned(),
        ));
    }
    let body = json!({
        "code": code,
        "method": method.as_str(),
    });
    let resp = client.post_json("/auth/two-factor/recovery-codes", Some(&body), true)?;
    let recovery_codes = parse_recovery_codes(&resp, "two-factor recovery-codes")?;
    Ok(TwoFactorRecoveryCodes { recovery_codes })
}

fn validate_root_signing_public_key(public_key: &[u8]) -> Result<String, SyncError> {
    if public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err(SyncError::Crypto(format!(
            "root signing public key must be {ML_DSA87_PUBLIC_KEY_BYTES} bytes"
        )));
    }
    Ok(hex_lower(&sha256_bytes(public_key)))
}

fn sign_with_ml_dsa87<R: RngPort + ?Sized>(
    msg: &[u8],
    secret_key: &[u8],
    rng: &mut R,
) -> Result<String, SyncError> {
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    let sig = ml_dsa87_sign(msg, secret_key, &*hedge, &[], false)?;
    Ok(encode_canonical_base64(&sig))
}

fn parse_two_factor_status(val: &Value, label: &str) -> Result<TwoFactorStatus, SyncError> {
    let enabled = val
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing enabled bool")))?;
    let remaining_u64 = val
        .get("recoveryCodesRemaining")
        .and_then(Value::as_u64)
        .ok_or_else(|| {
            SyncError::Protocol(format!("{label} missing recoveryCodesRemaining integer"))
        })?;
    let recovery_codes_remaining = u32::try_from(remaining_u64)
        .map_err(|_| SyncError::Protocol(format!("{label} recoveryCodesRemaining out of range")))?;
    let session_verified = val
        .get("sessionVerified")
        .and_then(Value::as_bool)
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing sessionVerified bool")))?;
    let org_arr = val
        .get("requiredByOrganizationIds")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol(format!("{label} missing requiredByOrganizationIds array"))
        })?;
    let mut required_by_organization_ids = Vec::with_capacity(org_arr.len());
    for item in org_arr {
        let org_id = item.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::Protocol(format!(
                "{label} requiredByOrganizationIds must contain non-empty strings"
            ))
        })?;
        required_by_organization_ids.push(org_id.to_owned());
    }
    Ok(TwoFactorStatus {
        enabled,
        recovery_codes_remaining,
        required_by_organization_ids,
        session_verified,
    })
}

fn parse_recovery_codes(val: &Value, label: &str) -> Result<Vec<Zeroizing<String>>, SyncError> {
    let arr = val
        .get("recoveryCodes")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing recoveryCodes array")))?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let code = item.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::Protocol(format!("{label} recoveryCodes must contain strings"))
        })?;
        out.push(Zeroizing::new(code.to_owned()));
    }
    Ok(out)
}
