//! Data types and explicit lifecycle state machine for [`super::device_pairing`].

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
    save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use zeroize::Zeroizing;

use super::device_enrollment::self_pin_root_identity;
use super::device_keys::GeneratedDeviceKeys;
use crate::sync::SyncError;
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

/// Explicit closed lifecycle state of an initiator pairing session, carrying
/// the verified [`ApprovedPairingPayload`] directly in the states where it
/// exists so state and payload can never diverge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InitiatorPairingState {
    /// Waiting for an existing device to approve the pairing rendezvous.
    Pending,
    /// Approving device completed pairing and the HMAC approval tag verified.
    Approved(ApprovedPairingPayload),
    /// Authenticating, verifying the chain, and unwrapping user keys.
    Finishing(ApprovedPairingPayload),
    /// Pairing completed and local enrollment persisted (terminal).
    Finished,
    /// Pairing rendezvous expired on the server (HTTP 404, terminal).
    Expired,
    /// Pairing rendezvous was cancelled (terminal).
    Cancelled,
}

impl InitiatorPairingState {
    /// Short state label for diagnostics without formatting approval payloads.
    #[must_use]
    pub const fn kind_name(&self) -> &'static str {
        match self {
            Self::Pending => "Pending",
            Self::Approved(_) => "Approved",
            Self::Finishing(_) => "Finishing",
            Self::Finished => "Finished",
            Self::Expired => "Expired",
            Self::Cancelled => "Cancelled",
        }
    }
}

/// Typed events driving [`transition_initiator_pairing`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InitiatorPairingEvent {
    /// Verified `completed` status payload observed from the server.
    ObserveApproved(ApprovedPairingPayload),
    /// Server returned `404` for the pairing rendezvous before approval.
    Expire,
    /// Caller began [`super::device_pairing::finish_device_pairing`].
    BeginFinish,
    /// Finishing succeeded and local enrollment persisted.
    FinishSucceeded,
    /// Finishing failed; revert to `Approved` so the caller may retry.
    FinishFailed,
    /// Caller requested cancellation of an unfinished session.
    Cancel,
}

impl InitiatorPairingEvent {
    /// Short event label for diagnostics without formatting approval payloads.
    #[must_use]
    pub const fn kind_name(&self) -> &'static str {
        match self {
            Self::ObserveApproved(_) => "ObserveApproved",
            Self::Expire => "Expire",
            Self::BeginFinish => "BeginFinish",
            Self::FinishSucceeded => "FinishSucceeded",
            Self::FinishFailed => "FinishFailed",
            Self::Cancel => "Cancel",
        }
    }
}

/// Pure transition function for [`InitiatorPairingState`].
///
/// # Errors
/// Returns [`SyncError::Protocol`] when `event` is illegal for `state`.
pub fn transition_initiator_pairing(
    state: &InitiatorPairingState,
    event: InitiatorPairingEvent,
) -> Result<InitiatorPairingState, SyncError> {
    match (state, event) {
        (InitiatorPairingState::Pending, InitiatorPairingEvent::ObserveApproved(payload)) => {
            Ok(InitiatorPairingState::Approved(payload))
        }
        (InitiatorPairingState::Pending, InitiatorPairingEvent::Expire) => {
            Ok(InitiatorPairingState::Expired)
        }
        (InitiatorPairingState::Approved(payload), InitiatorPairingEvent::BeginFinish) => {
            Ok(InitiatorPairingState::Finishing(payload.clone()))
        }
        (InitiatorPairingState::Finishing(_), InitiatorPairingEvent::FinishSucceeded) => {
            Ok(InitiatorPairingState::Finished)
        }
        (InitiatorPairingState::Finishing(payload), InitiatorPairingEvent::FinishFailed) => {
            Ok(InitiatorPairingState::Approved(payload.clone()))
        }
        (
            InitiatorPairingState::Pending | InitiatorPairingState::Approved(_),
            InitiatorPairingEvent::Cancel,
        ) => Ok(InitiatorPairingState::Cancelled),
        (state, event) => Err(SyncError::Protocol(format!(
            "illegal initiator pairing transition: event {} in state {}",
            event.kind_name(),
            state.kind_name()
        ))),
    }
}

/// Active initiator pairing session driven by [`transition_initiator_pairing`].
#[derive(Clone)]
pub struct InitiatorPairingSession {
    /// Explicit closed lifecycle state carrying any verified approval payload.
    pub state: InitiatorPairingState,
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
    /// Pairing rendezvous expired or was deleted on the server (HTTP 404).
    Expired,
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

/// A device that has just joined an account, as this install stores it.
pub(super) struct JoinedDevice<'a> {
    pub(super) root_signing_public_key: &'a [u8],
    pub(super) root_recovery_public_key: &'a [u8],
    pub(super) checkpoint: &'a UserDeviceChainCheckpoint,
    pub(super) row: &'a UserDeviceEnrollment,
}

impl JoinedDevice<'_> {
    /// Pins the root, moves the device chain checkpoint and saves the row, all in
    /// the savepoint `name`. `before_row` runs just before the row is saved.
    pub(super) fn persist<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        name: &str,
        before_row: impl FnOnce(&mut S) -> Result<(), RepoError>,
    ) -> Result<UserDeviceEnrollment, SyncError> {
        let mut pin_refusal: Option<SyncError> = None;
        let saved = run_in_savepoint(storage, name, |tx| {
            if let Err(err) = self_pin_root_identity(
                tx,
                &self.row.identity_trust_domain,
                &self.row.user_id,
                self.root_signing_public_key,
                self.root_recovery_public_key,
                &self.row.updated_at,
            ) {
                pin_refusal = Some(err);
                return Err(RepoError::Conflict(format!("{name} pin failed")));
            }
            let _ = advance_user_device_chain_checkpoint(tx, self.checkpoint)?;
            before_row(tx)?;
            save_user_device_enrollment(tx, self.row, true)
        });
        match pin_refusal {
            Some(err) => Err(err),
            None => Ok(saved?),
        }
    }

    /// Marks another device that this install stored for the account as removed.
    /// The caller has made sure that it is not listed any more.
    pub(super) fn retire_previous<S: StoragePort + ?Sized>(
        &self,
        tx: &mut S,
    ) -> Result<(), RepoError> {
        if let Some(mut prev) =
            get_user_device_enrollment(tx, &self.row.identity_trust_domain, &self.row.user_id)?
            && prev.device_id != self.row.device_id
            && prev.status != DeviceEnrollmentStatus::Removed
        {
            prev.mark_removed(&self.row.updated_at);
            let _ = save_user_device_enrollment(tx, &prev, false)?;
        }
        Ok(())
    }
}
