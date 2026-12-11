//! Data types for [`super::device_pairing`].

use tearleads_client::repos::device_enrollments::UserDeviceEnrollment;
use tearleads_client::subsystems::identity::PairingSessionState;
use zeroize::Zeroizing;

use super::device_keys::GeneratedDeviceKeys;
use crate::sync::auth::AuthenticatedSession;

/// HTTP header carrying the unauthenticated pairing status/cancel capability token.
pub const PAIRING_STATUS_TOKEN_HEADER: &str = "X-Pairing-Status-Token";

/// Verified approval payload observed by [`super::device_pairing::poll_device_pairing`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovedPairingPayload {
    /// Approved user `UUIDv4`.
    pub user_id: String,
    /// Root ML-DSA-87 signing public key bytes (`2,592` bytes).
    pub root_signing_public_key: Vec<u8>,
    /// Root ML-KEM-1024 recovery public key bytes (`1,568` bytes).
    pub root_recovery_public_key: Vec<u8>,
    /// 64-hex head state hash committed by the approving device.
    pub head_state_hash: String,
    /// Verified 64-hex HMAC-SHA-256 approval tag.
    pub approval_tag: String,
    /// Server ISO-8601 expiry timestamp.
    pub expires_at: String,
}

/// Active initiator pairing session state (wrapping [`PairingSessionState`]).
#[derive(Clone)]
pub struct InitiatorPairingSession {
    /// Explicit pairing session state machine (`Pending -> Approved -> Finishing`).
    pub state: PairingSessionState,
    /// Fresh install device keypairs generated for this pairing attempt.
    pub device_keys: GeneratedDeviceKeys,
    /// 32-hex secret pairing nonce (never leaves the out-of-band token).
    pub pairing_nonce_hex: Zeroizing<String>,
    /// 32-hex server rendezvous ID.
    pub pairing_id: String,
    /// 64-hex server capability token for polling/cancelling.
    pub status_token: Zeroizing<String>,
    /// 64-hex commitment binding `(pairingId, deviceId, signingPublicKey, encapsulationPublicKey)`.
    pub commitment_hex: String,
    /// Formatted `tearleads-pair:v1:...` out-of-band token for QR/copy.
    pub token: Zeroizing<String>,
    /// Human-comparable `XXXX-XXXX` SAS code.
    pub sas_code: String,
    /// Server ISO-8601 expiry timestamp.
    pub expires_at: String,
    /// Verified approval payload once `state` reaches `Approved` or `Finishing`.
    pub approved: Option<ApprovedPairingPayload>,
}

impl std::fmt::Debug for InitiatorPairingSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InitiatorPairingSession")
            .field("state", &self.state)
            .field("device_keys", &self.device_keys)
            .field("pairing_nonce_hex", &"[REDACTED]")
            .field("pairing_id", &self.pairing_id)
            .field("status_token", &"[REDACTED]")
            .field("commitment_hex", &self.commitment_hex)
            .field("token", &"[REDACTED]")
            .field("sas_code", &self.sas_code)
            .field("expires_at", &self.expires_at)
            .field("approved", &self.approved)
            .finish()
    }
}

/// Outcome of one [`super::device_pairing::poll_device_pairing`] check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DevicePairingPollOutcome {
    /// Approving device has not completed pairing yet.
    Pending {
        /// Server expiry timestamp.
        expires_at: String,
    },
    /// Approving device completed pairing and the HMAC approval tag verified.
    Approved(ApprovedPairingPayload),
}

/// Result of [`super::device_pairing::finish_device_pairing`] after authenticating,
/// verifying the chain, unwrapping the user key epoch secrets via ML-KEM-1024,
/// and persisting enrollment.
#[derive(Clone)]
pub struct FinishedDevicePairing {
    /// Authenticated session established with the newly enrolled device signing key.
    pub authenticated: AuthenticatedSession,
    /// Persisted `user_device_enrollments` row (`status == Enrolled`).
    pub enrollment: UserDeviceEnrollment,
    /// Verified chain version (`>= 1`).
    pub chain_version: u32,
    /// Verified chain state hash (64-hex).
    pub chain_state_hash: String,
    /// All recovered user key epoch secrets `1..=head_epoch` (oldest first).
    pub key_epoch_secrets: Vec<Zeroizing<[u8; 32]>>,
}

impl std::fmt::Debug for FinishedDevicePairing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FinishedDevicePairing")
            .field("authenticated", &self.authenticated)
            .field("enrollment", &self.enrollment)
            .field("chain_version", &self.chain_version)
            .field("chain_state_hash", &self.chain_state_hash)
            .field(
                "key_epoch_secrets",
                &format!("[{} redacted]", self.key_epoch_secrets.len()),
            )
            .finish()
    }
}
