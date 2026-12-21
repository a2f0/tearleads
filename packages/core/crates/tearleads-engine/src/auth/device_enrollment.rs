//! User device enrollment (`PUT /auth/device-state`) with 3-attempt
//! optimistic-concurrency `409` conflict retries and crash-safe SQLite
//! persistence in `user_device_enrollments` and `user_device_chain_checkpoints`.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use zeroize::Zeroizing;

use super::copy_zeroized_secrets;
pub use super::device_chain_read::{
    VerifiedDeviceChainSnapshot, commit_device_state_bundle, fetch_optional_verified_device_chain,
    self_pin_root_identity,
};
pub(crate) use super::device_enrollment_helpers::build_enrollment_row;
pub use super::device_enrollment_helpers::decode_enrollment_keys;
use super::device_enrollment_helpers::{
    author_enrollment_transition, finalize_committed_enrollment, prepare_pending_enrollment,
    resolve_enrollment_secrets, resolve_if_device_already_in_chain, sync_existing_enrolled_device,
};
use super::device_keys::UserDeviceDescriptor;
pub use super::device_keys::{decode_key_epoch_secrets, encode_key_epoch_secrets};
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;

/// Maximum attempts for optimistic-concurrency `409` retries on `PUT /auth/device-state`.
pub const MAX_DEVICE_STATE_CONFLICT_ATTEMPTS: usize = 3;

/// Server error code emitted on concurrent `PUT /auth/device-state` conflict.
pub const USER_DEVICE_STATE_CONFLICT_CODE: &str = "user_device_state_conflict";

/// Root identity key material held in memory (secret keys zeroized on drop).
#[derive(Clone)]
pub struct RootKeyMaterial {
    /// Root ML-DSA-87 signing public key (`2,592` bytes).
    pub signing_public_key: Vec<u8>,
    /// Root ML-DSA-87 signing secret key (`4,896` bytes).
    pub signing_secret_key: Zeroizing<Vec<u8>>,
    /// Root ML-KEM-1024 recovery public key (`1,568` bytes).
    pub recovery_public_key: Vec<u8>,
    /// Root ML-KEM-1024 recovery secret key (`3,168` bytes).
    pub recovery_secret_key: Zeroizing<Vec<u8>>,
}

impl std::fmt::Debug for RootKeyMaterial {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RootKeyMaterial")
            .field("signing_public_key_len", &self.signing_public_key.len())
            .field("signing_secret_key", &"[REDACTED]")
            .field("recovery_public_key_len", &self.recovery_public_key.len())
            .field("recovery_secret_key", &"[REDACTED]")
            .finish()
    }
}

/// Persisted result of [`enroll_user_device`].
#[derive(Clone)]
pub enum DeviceEnrollmentOutcome {
    /// Device is enrolled and active in the verified chain.
    Enrolled {
        /// Persisted `user_device_enrollments` row.
        enrollment: UserDeviceEnrollment,
        /// Verified chain version (`>= 1`).
        chain_version: u32,
        /// Verified chain state hash (64-hex).
        chain_state_hash: String,
        /// Verified user key epoch secrets `1..=head_epoch` (oldest first).
        key_epoch_secrets: Vec<Zeroizing<[u8; 32]>>,
    },
    /// This install's previously enrolled device was removed remotely; keys scrubbed.
    Removed {
        /// Scrubbed `user_device_enrollments` row (`status == Removed`).
        enrollment: UserDeviceEnrollment,
    },
}

impl std::fmt::Debug for DeviceEnrollmentOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Enrolled {
                enrollment,
                chain_version,
                chain_state_hash,
                key_epoch_secrets,
            } => f
                .debug_struct("DeviceEnrollmentOutcome::Enrolled")
                .field("device_id", &enrollment.device_id)
                .field("chain_version", chain_version)
                .field("chain_state_hash", chain_state_hash)
                .field("epoch_count", &key_epoch_secrets.len())
                .finish(),
            Self::Removed { enrollment } => f
                .debug_struct("DeviceEnrollmentOutcome::Removed")
                .field("device_id", &enrollment.device_id)
                .finish(),
        }
    }
}

/// Enrolls this install's device into the authenticated user's device chain
/// using the root identity keys, with crash-safe `Pending -> Enrolled`
/// persistence in `user_device_enrollments` and a 3-attempt optimistic
/// concurrency retry loop on `409 user_device_state_conflict`.
///
/// # Errors
/// Returns [`SyncError`] on invalid root keys, conflict exhaustion, crypto
/// failure, rollback/equivocation, or storage error.
#[allow(clippy::too_many_arguments)]
pub fn enroll_user_device<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    user_id: &str,
    root_keys: &RootKeyMaterial,
    label: Option<&str>,
    descriptor: Option<&UserDeviceDescriptor>,
    now_iso: &str,
) -> Result<DeviceEnrollmentOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let api_origin = client.api_origin().to_owned();
    let _ = self_pin_root_identity(
        storage,
        &api_origin,
        user_id,
        &root_keys.signing_public_key,
        &root_keys.recovery_public_key,
        now_iso,
    )?;

    let existing = get_user_device_enrollment(storage, &api_origin, user_id)?;
    if let Some(ref row) = existing
        && row.status == DeviceEnrollmentStatus::Enrolled
    {
        return sync_existing_enrolled_device(
            storage,
            client,
            crypto,
            user_id,
            (
                &root_keys.signing_public_key,
                &root_keys.recovery_public_key,
            ),
            row,
            now_iso,
        );
    }
    let mut snapshot = fetch_required_device_chain(storage, client, user_id, root_keys, now_iso)?;
    let (device_keys, allow_recovery_replacement) = prepare_pending_enrollment(
        storage,
        rng,
        &api_origin,
        user_id,
        existing.as_ref(),
        now_iso,
    )?;

    for attempt in 0..MAX_DEVICE_STATE_CONFLICT_ATTEMPTS {
        if attempt > 0 {
            snapshot = fetch_required_device_chain(storage, client, user_id, root_keys, now_iso)?;
        }
        if let Some(outcome) = resolve_if_device_already_in_chain(
            storage,
            client,
            crypto,
            &api_origin,
            user_id,
            &device_keys,
            &snapshot,
            allow_recovery_replacement,
            now_iso,
        )? {
            return Ok(outcome);
        }
        let Some(key_epoch_secrets) =
            resolve_enrollment_secrets(client, crypto, root_keys, &snapshot, attempt)?
        else {
            continue;
        };
        let raw_secrets = copy_zeroized_secrets(&key_epoch_secrets);
        let authored = author_enrollment_transition(
            crypto,
            rng,
            user_id,
            root_keys,
            &device_keys,
            &snapshot,
            label,
            descriptor,
            &raw_secrets,
            now_iso,
        )?;
        match commit_device_state_bundle(client, &authored) {
            Ok(()) => {
                return finalize_committed_enrollment(
                    storage,
                    &api_origin,
                    user_id,
                    &device_keys,
                    authored,
                    key_epoch_secrets,
                    &raw_secrets,
                    allow_recovery_replacement,
                    now_iso,
                );
            }
            Err(err)
                if is_device_state_conflict(&err)
                    && attempt + 1 < MAX_DEVICE_STATE_CONFLICT_ATTEMPTS => {}
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::protocol(
        "device enrollment exceeded maximum optimistic-concurrency conflict attempts",
    ))
}

fn fetch_required_device_chain<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    user_id: &str,
    root_keys: &RootKeyMaterial,
    now_iso: &str,
) -> Result<VerifiedDeviceChainSnapshot, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    fetch_optional_verified_device_chain(
        storage,
        client,
        user_id,
        &root_keys.signing_public_key,
        &root_keys.recovery_public_key,
        now_iso,
    )?
    .ok_or(SyncError::EmptyDeviceChain)
}

pub(crate) fn is_device_state_conflict(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus { status: 409, code: Some(code), .. }
            if code == USER_DEVICE_STATE_CONFLICT_CODE
    )
}
