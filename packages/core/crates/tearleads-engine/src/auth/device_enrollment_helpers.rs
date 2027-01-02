//! Helper steps for [`super::device_enrollment`]: crash-safe pending row
//! preparation, remote-chain reconciliation, epoch-secret recovery, and
//! committed enrollment persistence.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use super::device_chain_read::{VerifiedDeviceChainSnapshot, fetch_optional_verified_device_chain};
use super::device_change::EpochSecrets;
use super::device_enrollment::DeviceEnrollmentOutcome;
use super::device_keys::{
    AuthoredDeviceStateBundle, GeneratedDeviceKeys, decode_key_epoch_secrets,
    encode_key_epoch_secrets, generate_user_device_keys,
};
use crate::sync::SyncError;
use crate::sync::device_chain::fetch_and_open_user_device_keys;
use crate::sync::http::SyncHttpClient;

/// Brings the row of an enrolled device to the newest state of its user's chain,
/// with the key epochs of that state, or scrubs it if the device was removed. Does
/// not ask for the keys of a state that the row has already.
pub(super) fn sync_existing_enrolled_device<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    user_id: &str,
    (root_signing_public_key, root_recovery_public_key): (&[u8], &[u8]),
    existing: &UserDeviceEnrollment,
    now_iso: &str,
) -> Result<DeviceEnrollmentOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let Some(snap) = fetch_optional_verified_device_chain(
        storage,
        client,
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        now_iso,
    )?
    else {
        return Err(SyncError::EmptyDeviceChain);
    };
    if !snap.has_active(&existing.device_id) {
        let removed = scrub_removed_enrollment(
            storage,
            client.api_origin(),
            user_id,
            &existing.device_id,
            &snap,
            now_iso,
        )?;
        return Ok(DeviceEnrollmentOutcome::Removed {
            enrollment: removed,
        });
    }
    if existing.chain_version == snap.checkpoint.version
        && existing.chain_state_hash == snap.checkpoint.state_hash
    {
        let held = decode_key_epoch_secrets(&existing.key_epoch_secrets)?;
        if u64::try_from(held.len()).is_ok_and(|held| held >= snap.head_key_epoch) {
            return Ok(DeviceEnrollmentOutcome::Enrolled {
                enrollment: existing.clone(),
                chain_version: snap.version()?,
                chain_state_hash: existing.chain_state_hash.clone(),
                key_epoch_secrets: held,
            });
        }
    }
    let keys = decode_enrollment_keys(existing)?;
    let recovered = fetch_and_open_user_device_keys(
        storage,
        client,
        crypto,
        &snap.chain,
        &snap.head_state,
        &keys.encapsulation_secret_key,
    )?;
    persist_enrolled_from_recovered(
        storage,
        &EnrollmentScope {
            api_origin: client.api_origin(),
            user_id,
            device_keys: &keys,
            allow_recovery_replacement: false,
            now_iso,
        },
        &snap,
        recovered.secrets_by_epoch.into_values().collect(),
    )
}

#[derive(Clone, Copy)]
pub(super) struct EnrollmentScope<'a> {
    pub(super) api_origin: &'a str,
    pub(super) user_id: &'a str,
    pub(super) device_keys: &'a GeneratedDeviceKeys,
    pub(super) allow_recovery_replacement: bool,
    pub(super) now_iso: &'a str,
}

pub(super) fn persist_enrolled_from_recovered<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope: &EnrollmentScope<'_>,
    snap: &VerifiedDeviceChainSnapshot,
    key_epoch_secrets: EpochSecrets,
) -> Result<DeviceEnrollmentOutcome, SyncError> {
    let version = snap.version()?;
    let row = enrollment_row(
        &snap.checkpoint,
        DeviceEnrollmentStatus::Enrolled,
        scope.device_keys,
        &key_epoch_secrets,
        scope.now_iso,
    )?;
    let saved = save_user_device_enrollment(storage, &row, scope.allow_recovery_replacement)?;
    Ok(DeviceEnrollmentOutcome::Enrolled {
        enrollment: saved,
        chain_version: version,
        chain_state_hash: snap.checkpoint.state_hash.clone(),
        key_epoch_secrets,
    })
}

pub(super) fn scrub_removed_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    device_id: &str,
    snap: &VerifiedDeviceChainSnapshot,
    now_iso: &str,
) -> Result<UserDeviceEnrollment, SyncError> {
    let removed = UserDeviceEnrollment {
        identity_trust_domain: api_origin.to_owned(),
        user_id: user_id.to_owned(),
        status: DeviceEnrollmentStatus::Removed,
        device_id: device_id.to_owned(),
        signing_public_key: String::new(),
        signing_private_key: String::new(),
        encapsulation_public_key: String::new(),
        encapsulation_secret_key: String::new(),
        key_epoch_secrets: "[]".to_owned(),
        chain_version: snap.checkpoint.version,
        chain_state_hash: snap.checkpoint.state_hash.clone(),
        updated_at: now_iso.to_owned(),
    };
    Ok(save_user_device_enrollment(storage, &removed, false)?)
}

/// Prepares the keys (and optional unsaved `Pending` row) of the device that is about to be
/// enrolled. The caller persists the row right before `PUT /auth/device-state` so an earlier
/// failure (for example on `GET /auth/device-state/keys`) leaves no pending keys behind. The row
/// of one that takes the place of a removed device names the newest state of the chain, which
/// tells it from a first enrollment: that one starts without a state.
pub(super) fn prepare_pending_enrollment(
    rng: &mut dyn RngPort,
    existing: Option<&UserDeviceEnrollment>,
    newest: &UserDeviceChainCheckpoint,
    now_iso: &str,
) -> Result<(GeneratedDeviceKeys, bool, Option<UserDeviceEnrollment>), SyncError> {
    match existing {
        Some(row) if row.status == DeviceEnrollmentStatus::Pending => {
            Ok((decode_enrollment_keys(row)?, false, None))
        }
        replaced => {
            let fresh = generate_user_device_keys(rng)?;
            let status = DeviceEnrollmentStatus::Pending;
            let mut pending = enrollment_row(newest, status, &fresh, &[], now_iso)?;
            let replaces_removed =
                replaced.is_some_and(|row| row.status == DeviceEnrollmentStatus::Removed);
            if !replaces_removed {
                pending.chain_version = 0;
                pending.chain_state_hash.clear();
            }
            Ok((fresh, replaces_removed, Some(pending)))
        }
    }
}

pub(super) fn resolve_if_device_already_in_chain<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    scope: &EnrollmentScope<'_>,
    snap: &VerifiedDeviceChainSnapshot,
) -> Result<Option<DeviceEnrollmentOutcome>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let Some(entry) = snap
        .chain
        .devices
        .iter()
        .find(|d| d.device_id == scope.device_keys.device_id)
    else {
        return Ok(None);
    };
    if entry.active {
        let recovered = fetch_and_open_user_device_keys(
            storage,
            client,
            crypto,
            &snap.chain,
            &snap.head_state,
            &scope.device_keys.encapsulation_secret_key,
        )?;
        let outcome = persist_enrolled_from_recovered(
            storage,
            scope,
            snap,
            recovered.secrets_by_epoch.into_values().collect(),
        )?;
        return Ok(Some(outcome));
    }
    let removed = scrub_removed_enrollment(
        storage,
        scope.api_origin,
        scope.user_id,
        &scope.device_keys.device_id,
        snap,
        scope.now_iso,
    )?;
    Ok(Some(DeviceEnrollmentOutcome::Removed {
        enrollment: removed,
    }))
}

pub(super) fn finalize_committed_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope: &EnrollmentScope<'_>,
    authored: AuthoredDeviceStateBundle,
    key_epoch_secrets: EpochSecrets,
) -> Result<DeviceEnrollmentOutcome, SyncError> {
    let head = authored.checkpoint(scope.api_origin, scope.now_iso);
    let enrollment = enrollment_row(
        &head,
        DeviceEnrollmentStatus::Enrolled,
        scope.device_keys,
        &key_epoch_secrets,
        scope.now_iso,
    )?;
    let saved = run_in_savepoint(storage, "finalize_device_enrollment", |tx| {
        let _ = advance_user_device_chain_checkpoint(tx, &head)?;
        save_user_device_enrollment(tx, &enrollment, scope.allow_recovery_replacement)
    })?;
    Ok(DeviceEnrollmentOutcome::Enrolled {
        enrollment: saved,
        chain_version: authored.version,
        chain_state_hash: authored.state_hash,
        key_epoch_secrets,
    })
}

/// The row of the device with `keys`, as of the state `head` of its user's list.
pub(super) fn enrollment_row(
    head: &UserDeviceChainCheckpoint,
    status: DeviceEnrollmentStatus,
    keys: &GeneratedDeviceKeys,
    secrets: &[Zeroizing<[u8; 32]>],
    now_iso: &str,
) -> Result<UserDeviceEnrollment, SyncError> {
    Ok(UserDeviceEnrollment {
        identity_trust_domain: head.identity_trust_domain.clone(),
        user_id: head.user_id.clone(),
        status,
        device_id: keys.device_id.clone(),
        signing_public_key: encode_canonical_base64(&keys.signing_public_key),
        signing_private_key: encode_canonical_base64(&keys.signing_secret_key),
        encapsulation_public_key: encode_canonical_base64(&keys.encapsulation_public_key),
        encapsulation_secret_key: encode_canonical_base64(&keys.encapsulation_secret_key),
        key_epoch_secrets: encode_key_epoch_secrets(secrets)?,
        chain_version: head.version,
        chain_state_hash: head.state_hash.clone(),
        updated_at: now_iso.to_owned(),
    })
}

/// Decodes the base64 ML-DSA-87 and ML-KEM-1024 keypairs stored on a
/// [`UserDeviceEnrollment`] row into [`GeneratedDeviceKeys`] (with secret keys
/// wrapped in [`Zeroizing`]).
///
/// # Errors
/// Returns [`SyncError::Crypto`] if any key field is not valid canonical base64.
pub fn decode_enrollment_keys(
    row: &UserDeviceEnrollment,
) -> Result<GeneratedDeviceKeys, SyncError> {
    let dec = |val: &str, label: &str| {
        decode_canonical_base64(val).ok_or_else(|| {
            SyncError::Crypto(format!("stored device enrollment {label} invalid base64"))
        })
    };
    Ok(GeneratedDeviceKeys {
        device_id: row.device_id.clone(),
        signing_public_key: dec(&row.signing_public_key, "signing_public_key")?,
        signing_secret_key: Zeroizing::new(dec(&row.signing_private_key, "signing_private_key")?),
        encapsulation_public_key: dec(&row.encapsulation_public_key, "encapsulation_public_key")?,
        encapsulation_secret_key: Zeroizing::new(dec(
            &row.encapsulation_secret_key,
            "encapsulation_secret_key",
        )?),
    })
}
