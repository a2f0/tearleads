//! What a pairing does with the device that this install had before. That one makes way
//! only if it was removed: the verified list says so, and nothing that is not signed.

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpMethod, HttpPort, RngPort, StoragePort,
};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::UserDeviceChain;

use super::device_management::{DeviceMutationActor, RemoveUserDeviceInput, remove_user_device};
use super::device_pairing_types::{ApprovedPairingPayload, InitiatorPairingSession};
use super::send_unauthenticated_json;
use crate::sync::http::SyncHttpClient;
use crate::sync::{OwnDeviceFault, SyncError, hex_lower};

/// The API's answer to a sign-in with a key of no active device. Its tests pin the text.
const UNKNOWN_KEY: &str = "Unknown fingerprint";

/// Whether the server refused a sign-in because it does not know the key. Any other 404, such as
/// a proxy's, says nothing about the key.
#[must_use]
pub fn is_unknown_sign_in_key(err: &SyncError) -> bool {
    matches!(err, SyncError::HttpStatus(http) if http.status == 404 && http.message == UNKNOWN_KEY)
}

/// What this install stored of its device, unless that one is known to be removed.
fn stored_device<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
) -> Result<Option<UserDeviceEnrollment>, SyncError> {
    let stored = get_user_device_enrollment(storage, api_origin, user_id)?;
    Ok(stored.filter(|row| row.status != DeviceEnrollmentStatus::Removed))
}

/// Asks the server whether the device that is stored here is still registered, before
/// another device approves a pairing that this install would then refuse. The answer is
/// not signed, so it changes nothing here.
///
/// # Errors
/// Returns [`OwnDeviceFault::StillRegistered`] if the server knows the device, and any
/// other [`SyncError`] if it did not say.
pub fn require_stored_device_unknown<S, H>(
    storage: &mut S,
    http: &mut H,
    api_origin: &str,
    user_id: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
{
    let Some(row) = stored_device(storage, api_origin, user_id)? else {
        return Ok(());
    };
    let key = decode_canonical_base64(&row.signing_public_key)
        .ok_or_else(|| SyncError::crypto("the stored device key is not valid base64"))?;
    let body = crate::json_obj! { "fingerprint": hex_lower(&sha256_bytes(&key)) };
    let path = "/auth/challenge";
    match send_unauthenticated_json(api_origin, http, HttpMethod::Post, path, &[], Some(&body)) {
        Ok(_) => Err(OwnDeviceFault::StillRegistered.into()),
        Err(err) if is_unknown_sign_in_key(&err) => Ok(()),
        Err(err) => Err(err),
    }
}

/// Whether `chain` still lists the device that is stored here, if it is not `paired_id`.
pub(super) fn lists_stored_device<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    paired_id: &str,
    chain: &UserDeviceChain,
) -> Result<bool, SyncError> {
    Ok(
        stored_device(storage, api_origin, user_id)?.is_some_and(|row| {
            row.device_id != paired_id
                && chain
                    .devices
                    .iter()
                    .any(|device| device.active && device.device_id == row.device_id)
        }),
    )
}

/// Removes the device of a refused pairing again, with its own key. The server ends its
/// session with that.
pub(super) fn withdraw_paired_device<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    session: &InitiatorPairingSession,
    approved: &ApprovedPairingPayload,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let device = &session.device_keys;
    remove_user_device(
        storage,
        client,
        crypto,
        rng,
        &RemoveUserDeviceInput {
            user_id: &approved.user_id,
            root_signing_public_key: &approved.root_signing_public_key,
            root_recovery_public_key: &approved.root_recovery_public_key,
            actor: DeviceMutationActor::Device {
                device_id: &device.device_id,
                signing_secret_key: &device.signing_secret_key,
                encapsulation_secret_key: &device.encapsulation_secret_key,
                root_key: None,
            },
            target_device_id: &device.device_id,
            now_iso,
        },
    )
    .map(|_| ())
}
