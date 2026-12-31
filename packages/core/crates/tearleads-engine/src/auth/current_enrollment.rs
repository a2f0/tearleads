//! This device's stored enrollment, compared with the newest state of its user's
//! device chain before a key is wrapped for the user or an artifact is signed.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
    save_user_device_enrollment,
};
use tearleads_core::keying::device::progress::UserDeviceChain;
use zeroize::Zeroizing;

use super::device_chain_pins::pinned_root_keys;
use super::device_enrollment::{
    decode_enrollment_keys, decode_key_epoch_secrets, encode_key_epoch_secrets,
};
use crate::sync::crypto::compute_user_encryption_key_fingerprint;
use crate::sync::device_chain::{
    DeviceKeysResponseWire, SyncUserDeviceChainParams, SyncedUserDeviceChain,
    open_user_device_keys_response, sync_user_device_chain,
};
use crate::sync::device_keys::RecoveredUserKeyEpochs;
use crate::sync::http::SyncHttpClient;
use crate::sync::recipient_checkpoints::{Recipient, RecipientCheckpoints};
use crate::sync::verified_read::as_contradiction;
use crate::sync::{OwnDeviceFault, SyncError, f64_to_u64};

const NOT_ENROLLED: &str = "this requires an enrolled user device encryption key";
const REMOVED: &str = "this device was removed from the user's devices";

/// A user's key epoch secrets, the oldest first.
type KeyEpochSecrets = Zeroizing<Vec<[u8; 32]>>;

/// The enrollment row of a device that `synced` no longer lists as active.
pub(crate) fn removed_enrollment(
    enrollment: &UserDeviceEnrollment,
    synced: &SyncedUserDeviceChain,
    now_iso: &str,
) -> Option<UserDeviceEnrollment> {
    if device_is_active(synced, &enrollment.device_id) {
        return None;
    }
    let mut removed = at_head(enrollment, synced, now_iso);
    removed.mark_removed(now_iso);
    Some(removed)
}

/// Whether the newest state in `synced` still lists the device.
pub(crate) fn device_is_active(synced: &SyncedUserDeviceChain, device_id: &str) -> bool {
    synced
        .chain
        .devices
        .iter()
        .any(|device| device.active && device.device_id == device_id)
}

/// Fails if this install's own device was removed from `chain`, the newest state of
/// its user's devices. `signing_device_id` is the enrolled device that signs, which has
/// to be active. The root key signs without one: then the stored device counts, since
/// an enrollment whose answer was lost can have put it on the chain.
pub(crate) fn require_own_device<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    signing_device_id: Option<&str>,
    chain: &UserDeviceChain,
) -> Result<(), SyncError> {
    let lists = |id: &str, active: bool| {
        let mut devices = chain.devices.iter();
        devices.any(|device| device.active == active && device.device_id == id)
    };
    let was_removed = match signing_device_id {
        Some(id) => !lists(id, true),
        None => get_user_device_enrollment(storage, api_origin, user_id)?.is_some_and(|row| {
            row.status == DeviceEnrollmentStatus::Removed || lists(&row.device_id, false)
        }),
    };
    if was_removed {
        let user_id = user_id.to_owned();
        return Err(OwnDeviceFault::Removed { user_id }.into());
    }
    Ok(())
}

/// `enrollment` with every key epoch that the device was given, and those secrets.
pub(crate) fn enrollment_with_epochs(
    enrollment: &UserDeviceEnrollment,
    synced: &SyncedUserDeviceChain,
    recovered: &RecoveredUserKeyEpochs,
    now_iso: &str,
) -> Result<(UserDeviceEnrollment, KeyEpochSecrets), SyncError> {
    let mut secrets = Zeroizing::new(Vec::with_capacity(recovered.secrets_by_epoch.len()));
    for epoch in 1..=recovered.head_key_epoch {
        let secret = recovered
            .secrets_by_epoch
            .get(&epoch)
            .ok_or_else(|| SyncError::crypto("recovered user key epochs are incomplete"))?;
        secrets.push(**secret);
    }
    let mut updated = at_head(enrollment, synced, now_iso);
    updated.key_epoch_secrets = encode_key_epoch_secrets(&secrets)?;
    Ok((updated, secrets))
}

fn at_head(
    enrollment: &UserDeviceEnrollment,
    synced: &SyncedUserDeviceChain,
    now_iso: &str,
) -> UserDeviceEnrollment {
    UserDeviceEnrollment {
        chain_version: synced.checkpoint.version,
        chain_state_hash: synced.checkpoint.state_hash.clone(),
        updated_at: now_iso.to_owned(),
        ..enrollment.clone()
    }
}

/// Loads this device's enrollment at the newest state of the user's device chain.
///
/// The stored row names the state it was written at. Another read can verify a
/// newer one without touching the row, and then the stored key may be one that a
/// removed device still holds. The chain is read again in that case, or whenever
/// `read_again` says so, and a newer key is fetched with it. A device that was
/// removed itself gets no key: its row is scrubbed and the call fails.
///
/// # Errors
/// Returns [`SyncError::RecipientBehind`] if the server does not hand out the newer
/// key, and [`SyncError`] if the device is not enrolled any more, or on storage,
/// transport or verification failure.
#[inline(never)]
pub(crate) fn load_current_enrollment<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    user_id: &str,
    read_again: bool,
    now_iso: &str,
) -> Result<UserDeviceEnrollment, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let api_origin = client.api_origin().to_owned();
    let enrollment = get_user_device_enrollment(storage, &api_origin, user_id)?
        .filter(|row| row.status == DeviceEnrollmentStatus::Enrolled)
        .ok_or_else(|| SyncError::protocol(NOT_ENROLLED))?;
    let current = RecipientCheckpoints::load(storage)?
        .check_user(user_id, &enrollment.chain_state_hash)
        .is_ok();
    if current && !read_again {
        return Ok(enrollment);
    }

    let (root_signing, root_recovery) = pinned_root_keys(storage, &api_origin, user_id)?;
    let synced = sync_user_device_chain(
        storage,
        client,
        SyncUserDeviceChainParams {
            user_id,
            root_signing_public_key: &root_signing,
            root_recovery_public_key: &root_recovery,
            starting_chain: None,
            now_iso,
        },
    )
    .map_err(as_contradiction)?;
    if let Some(removed) = removed_enrollment(&enrollment, &synced, now_iso) {
        let _ = save_user_device_enrollment(storage, &removed, false)?;
        return Err(SyncError::protocol(REMOVED));
    }
    let updated = if holds_head_key(&enrollment, &synced)? {
        at_head(&enrollment, &synced, now_iso)
    } else {
        let keys = fetch_key_epochs(storage, client, crypto, &enrollment, &synced)?;
        enrollment_with_epochs(&enrollment, &synced, &keys, now_iso)?.0
    };
    Ok(save_user_device_enrollment(storage, &updated, false)?)
}

fn holds_head_key(
    enrollment: &UserDeviceEnrollment,
    synced: &SyncedUserDeviceChain,
) -> Result<bool, SyncError> {
    let secrets = decode_key_epoch_secrets(&enrollment.key_epoch_secrets)?;
    let head_epoch = f64_to_u64(synced.chain.head_key_epoch)?;
    match secrets.last() {
        Some(last) if u64::try_from(secrets.len()).is_ok_and(|held| held == head_epoch) => {
            Ok(compute_user_encryption_key_fingerprint(last)?
                == synced.chain.head_user_encryption_key_fingerprint)
        }
        _ => Ok(false),
    }
}

fn fetch_key_epochs<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    enrollment: &UserDeviceEnrollment,
    synced: &SyncedUserDeviceChain,
) -> Result<RecoveredUserKeyEpochs, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let behind = || SyncError::RecipientBehind(Recipient::User(enrollment.user_id.clone()));
    let answer = match client.get_json_verified(storage, "/auth/device-state/keys", true) {
        Err(SyncError::HttpStatus(http)) if matches!(http.status, 403 | 404) => {
            return Err(behind());
        }
        answer => answer?,
    };
    let device = decode_enrollment_keys(enrollment)?;
    open_key_epochs(&answer, crypto, synced, &device.encapsulation_secret_key)
}

/// Opens the key epochs that the server hands out to a device, checked against the
/// newest state in `synced`.
pub(crate) fn open_key_epochs<C: BulkCryptoPort + ?Sized>(
    answer: &Value,
    crypto: &C,
    synced: &SyncedUserDeviceChain,
    device_secret_key: &[u8],
) -> Result<RecoveredUserKeyEpochs, SyncError> {
    let head = synced
        .advance
        .head
        .as_ref()
        .ok_or_else(|| SyncError::protocol("verified device chain has no head state"))?;
    open_user_device_keys_response(
        DeviceKeysResponseWire::from_wire(answer),
        crypto,
        &synced.chain,
        head,
        device_secret_key,
    )
}
