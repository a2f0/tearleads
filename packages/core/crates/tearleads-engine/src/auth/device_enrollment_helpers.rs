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
use super::device_enrollment::{
    DeviceEnrollmentOutcome, MAX_DEVICE_STATE_CONFLICT_ATTEMPTS, RootKeyMaterial,
};
use super::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, DeviceStateSigner, GeneratedDeviceKeys,
    UserDeviceDescriptor, author_user_device_state, decode_key_epoch_secrets,
    encode_key_epoch_secrets, generate_user_device_keys,
};
use super::device_state_author::AuthoredDeviceStateBundle;
use super::{copy_zeroized_secrets, is_stale_device_chain_head_key_error};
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
        return Err(SyncError::protocol(
            "enrolled device expected non-empty device chain on server",
        ));
    };
    let is_active = snap
        .chain
        .devices
        .iter()
        .any(|d| d.device_id == existing.device_id && d.active);
    if !is_active {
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
    if existing.chain_version == i64::from(chain_version(&snap)?)
        && existing.chain_state_hash == snap.checkpoint.state_hash
    {
        let held = decode_key_epoch_secrets(&existing.key_epoch_secrets)?;
        if u64::try_from(held.len()).is_ok_and(|held| held >= snap.head_key_epoch) {
            return Ok(DeviceEnrollmentOutcome::Enrolled {
                enrollment: existing.clone(),
                chain_version: chain_version(&snap)?,
                chain_state_hash: existing.chain_state_hash.clone(),
                key_epoch_secrets: held,
            });
        }
    }
    let keys = decode_enrollment_keys(existing)?;
    let recovered = fetch_and_open_user_device_keys(
        client,
        crypto,
        &snap.chain,
        &snap.head_state,
        &keys.encapsulation_secret_key,
    )?;
    persist_enrolled_from_recovered(
        storage,
        client.api_origin(),
        user_id,
        &keys,
        &snap,
        recovered.secrets_by_epoch.into_values().collect(),
        false,
        now_iso,
    )
}

fn chain_version(snap: &VerifiedDeviceChainSnapshot) -> Result<u32, SyncError> {
    u32::try_from(snap.checkpoint.version)
        .map_err(|_| SyncError::protocol("checkpoint version out of u32 range"))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn persist_enrolled_from_recovered<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    device_keys: &GeneratedDeviceKeys,
    snap: &VerifiedDeviceChainSnapshot,
    key_epoch_secrets: Vec<Zeroizing<[u8; 32]>>,
    allow_recovery_replacement: bool,
    now_iso: &str,
) -> Result<DeviceEnrollmentOutcome, SyncError> {
    let raw = copy_zeroized_secrets(&key_epoch_secrets);
    let version = chain_version(snap)?;
    let row = build_enrollment_row(
        api_origin,
        user_id,
        DeviceEnrollmentStatus::Enrolled,
        device_keys,
        &raw,
        snap.checkpoint.version,
        &snap.checkpoint.state_hash,
        now_iso,
    )?;
    let saved = save_user_device_enrollment(storage, &row, allow_recovery_replacement)?;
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

pub(super) fn prepare_pending_enrollment<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    api_origin: &str,
    user_id: &str,
    existing: Option<&UserDeviceEnrollment>,
    now_iso: &str,
) -> Result<(GeneratedDeviceKeys, bool), SyncError> {
    match existing {
        Some(row) if row.status == DeviceEnrollmentStatus::Pending => {
            Ok((decode_enrollment_keys(row)?, false))
        }
        Some(row) if row.status == DeviceEnrollmentStatus::Removed => {
            let fresh = generate_user_device_keys(rng)?;
            let pending = build_enrollment_row(
                api_origin,
                user_id,
                DeviceEnrollmentStatus::Pending,
                &fresh,
                &[],
                row.chain_version,
                &row.chain_state_hash,
                now_iso,
            )?;
            let _ = save_user_device_enrollment(storage, &pending, true)?;
            Ok((fresh, true))
        }
        _ => {
            let fresh = generate_user_device_keys(rng)?;
            let pending = build_enrollment_row(
                api_origin,
                user_id,
                DeviceEnrollmentStatus::Pending,
                &fresh,
                &[],
                0,
                "",
                now_iso,
            )?;
            let _ = save_user_device_enrollment(storage, &pending, false)?;
            Ok((fresh, false))
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_if_device_already_in_chain<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    api_origin: &str,
    user_id: &str,
    device_keys: &GeneratedDeviceKeys,
    snapshot: Option<&VerifiedDeviceChainSnapshot>,
    allow_recovery_replacement: bool,
    now_iso: &str,
) -> Result<Option<DeviceEnrollmentOutcome>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let Some(snap) = snapshot else {
        return Ok(None);
    };
    let Some(entry) = snap
        .chain
        .devices
        .iter()
        .find(|d| d.device_id == device_keys.device_id)
    else {
        return Ok(None);
    };
    if entry.active {
        let recovered = fetch_and_open_user_device_keys(
            client,
            crypto,
            &snap.chain,
            &snap.head_state,
            &device_keys.encapsulation_secret_key,
        )?;
        let outcome = persist_enrolled_from_recovered(
            storage,
            api_origin,
            user_id,
            device_keys,
            snap,
            recovered.secrets_by_epoch.into_values().collect(),
            allow_recovery_replacement,
            now_iso,
        )?;
        return Ok(Some(outcome));
    }
    let removed = scrub_removed_enrollment(
        storage,
        api_origin,
        user_id,
        &device_keys.device_id,
        snap,
        now_iso,
    )?;
    Ok(Some(DeviceEnrollmentOutcome::Removed {
        enrollment: removed,
    }))
}

pub(super) fn resolve_enrollment_secrets<H, K, C, R>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    root_keys: &RootKeyMaterial,
    snapshot: Option<&VerifiedDeviceChainSnapshot>,
    attempt: usize,
) -> Result<Option<Vec<Zeroizing<[u8; 32]>>>, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    match snapshot {
        None => {
            let mut genesis_secret = Zeroizing::new([0_u8; 32]);
            rng.fill_bytes(&mut *genesis_secret)?;
            Ok(Some(vec![genesis_secret]))
        }
        Some(snap) => match fetch_and_open_user_device_keys(
            client,
            crypto,
            &snap.chain,
            &snap.head_state,
            &root_keys.recovery_secret_key,
        ) {
            Ok(recovered) => Ok(Some(recovered.secrets_by_epoch.into_values().collect())),
            Err(err)
                if attempt + 1 < MAX_DEVICE_STATE_CONFLICT_ATTEMPTS
                    && is_stale_device_chain_head_key_error(&err) =>
            {
                Ok(None)
            }
            Err(err) => Err(err),
        },
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn finalize_committed_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    device_keys: &GeneratedDeviceKeys,
    authored: AuthoredDeviceStateBundle,
    key_epoch_secrets: Vec<Zeroizing<[u8; 32]>>,
    raw_secrets: &[[u8; 32]],
    allow_recovery_replacement: bool,
    now_iso: &str,
) -> Result<DeviceEnrollmentOutcome, SyncError> {
    let checkpoint = UserDeviceChainCheckpoint {
        identity_trust_domain: api_origin.to_owned(),
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: authored.head_state.root_signing_key_fingerprint.clone(),
        root_recovery_key_fingerprint: authored.head_state.root_recovery_key_fingerprint.clone(),
        version: i64::from(authored.version),
        state_hash: authored.state_hash.clone(),
        updated_at: now_iso.to_owned(),
    };
    let enrollment = build_enrollment_row(
        api_origin,
        user_id,
        DeviceEnrollmentStatus::Enrolled,
        device_keys,
        raw_secrets,
        i64::from(authored.version),
        &authored.state_hash,
        now_iso,
    )?;
    let saved = run_in_savepoint(storage, "finalize_device_enrollment", |tx| {
        let _ = advance_user_device_chain_checkpoint(tx, &checkpoint)?;
        save_user_device_enrollment(tx, &enrollment, allow_recovery_replacement)
    })?;
    Ok(DeviceEnrollmentOutcome::Enrolled {
        enrollment: saved,
        chain_version: authored.version,
        chain_state_hash: authored.state_hash,
        key_epoch_secrets,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn author_enrollment_transition<C, R>(
    crypto: &C,
    rng: &mut R,
    user_id: &str,
    root_keys: &RootKeyMaterial,
    device_keys: &GeneratedDeviceKeys,
    snapshot: Option<&VerifiedDeviceChainSnapshot>,
    label: Option<&str>,
    descriptor: Option<&UserDeviceDescriptor>,
    raw_secrets: &[[u8; 32]],
    now_iso: &str,
) -> Result<AuthoredDeviceStateBundle, SyncError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let add_spec = AuthoredDeviceSpec {
        device_id: &device_keys.device_id,
        signing_public_key: &device_keys.signing_public_key,
        encapsulation_public_key: &device_keys.encapsulation_public_key,
        label,
        descriptor,
    };
    let empty_labels = tearleads_core::canonical::StringMap::new();
    author_user_device_state(
        crypto,
        rng,
        &AuthorDeviceStateInput {
            user_id,
            root_signing_public_key: &root_keys.signing_public_key,
            root_recovery_public_key: &root_keys.recovery_public_key,
            previous: snapshot.map(VerifiedDeviceChainSnapshot::as_previous_context),
            add_devices: &[add_spec],
            remove_device_ids: &[],
            update_device_labels: &empty_labels,
            update_device_descriptors: &tearleads_core::canonical::StringMap::new(),
            key_epoch_secrets: raw_secrets,
            signer: DeviceStateSigner::Root {
                signing_secret_key: &root_keys.signing_secret_key,
            },
            signed_at: now_iso,
        },
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_enrollment_row(
    api_origin: &str,
    user_id: &str,
    status: DeviceEnrollmentStatus,
    keys: &GeneratedDeviceKeys,
    secrets: &[[u8; 32]],
    chain_version: i64,
    chain_state_hash: &str,
    now_iso: &str,
) -> Result<UserDeviceEnrollment, SyncError> {
    Ok(UserDeviceEnrollment {
        identity_trust_domain: api_origin.to_owned(),
        user_id: user_id.to_owned(),
        status,
        device_id: keys.device_id.clone(),
        signing_public_key: encode_canonical_base64(&keys.signing_public_key),
        signing_private_key: encode_canonical_base64(&keys.signing_secret_key),
        encapsulation_public_key: encode_canonical_base64(&keys.encapsulation_public_key),
        encapsulation_secret_key: encode_canonical_base64(&keys.encapsulation_secret_key),
        key_epoch_secrets: encode_key_epoch_secrets(secrets)?,
        chain_version,
        chain_state_hash: chain_state_hash.to_owned(),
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
