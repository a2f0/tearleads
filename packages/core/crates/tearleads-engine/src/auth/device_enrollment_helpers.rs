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
    author_user_device_state, decode_key_epoch_secrets, encode_key_epoch_secrets,
    generate_user_device_keys,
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
        return Err(SyncError::EmptyDeviceChain);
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

fn chain_version(snap: &VerifiedDeviceChainSnapshot) -> Result<u32, SyncError> {
    u32::try_from(snap.checkpoint.version)
        .map_err(|_| SyncError::protocol("checkpoint version out of u32 range"))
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
    key_epoch_secrets: Vec<Zeroizing<[u8; 32]>>,
) -> Result<DeviceEnrollmentOutcome, SyncError> {
    let raw = copy_zeroized_secrets(&key_epoch_secrets);
    let version = chain_version(snap)?;
    let row = build_enrollment_row(&EnrollmentRowSpec::at_checkpoint(
        EnrollmentIdentity {
            api_origin: scope.api_origin,
            user_id: scope.user_id,
        },
        DeviceEnrollmentStatus::Enrolled,
        scope.device_keys,
        &raw,
        &snap.checkpoint,
        scope.now_iso,
    ))?;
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
    api_origin: &str,
    user_id: &str,
    existing: Option<&UserDeviceEnrollment>,
    newest: &UserDeviceChainCheckpoint,
    now_iso: &str,
) -> Result<(GeneratedDeviceKeys, bool, Option<UserDeviceEnrollment>), SyncError> {
    match existing {
        Some(row) if row.status == DeviceEnrollmentStatus::Pending => {
            Ok((decode_enrollment_keys(row)?, false, None))
        }
        Some(row) if row.status == DeviceEnrollmentStatus::Removed => {
            let fresh = generate_user_device_keys(rng)?;
            let pending = build_enrollment_row(&EnrollmentRowSpec::at_checkpoint(
                EnrollmentIdentity {
                    api_origin,
                    user_id,
                },
                DeviceEnrollmentStatus::Pending,
                &fresh,
                &[],
                newest,
                now_iso,
            ))?;
            Ok((fresh, true, Some(pending)))
        }
        _ => {
            let fresh = generate_user_device_keys(rng)?;
            let pending = build_enrollment_row(&EnrollmentRowSpec {
                api_origin,
                user_id,
                status: DeviceEnrollmentStatus::Pending,
                keys: &fresh,
                secrets: &[],
                chain_version: 0,
                chain_state_hash: "",
                now_iso,
            })?;
            Ok((fresh, false, Some(pending)))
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

pub(super) fn resolve_enrollment_secrets<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    root_keys: &RootKeyMaterial,
    snap: &VerifiedDeviceChainSnapshot,
    attempt: usize,
) -> Result<Option<Vec<Zeroizing<[u8; 32]>>>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    match fetch_and_open_user_device_keys(
        storage,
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
    }
}

pub(super) fn finalize_committed_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope: &EnrollmentScope<'_>,
    authored: AuthoredDeviceStateBundle,
    key_epoch_secrets: Vec<Zeroizing<[u8; 32]>>,
    raw_secrets: &[[u8; 32]],
) -> Result<DeviceEnrollmentOutcome, SyncError> {
    let checkpoint = UserDeviceChainCheckpoint {
        identity_trust_domain: scope.api_origin.to_owned(),
        user_id: scope.user_id.to_owned(),
        root_signing_key_fingerprint: authored.head_state.root_signing_key_fingerprint.clone(),
        root_recovery_key_fingerprint: authored.head_state.root_recovery_key_fingerprint.clone(),
        version: i64::from(authored.version),
        state_hash: authored.state_hash.clone(),
        updated_at: scope.now_iso.to_owned(),
    };
    let enrollment = build_enrollment_row(&EnrollmentRowSpec {
        api_origin: scope.api_origin,
        user_id: scope.user_id,
        status: DeviceEnrollmentStatus::Enrolled,
        keys: scope.device_keys,
        secrets: raw_secrets,
        chain_version: i64::from(authored.version),
        chain_state_hash: &authored.state_hash,
        now_iso: scope.now_iso,
    })?;
    let saved = run_in_savepoint(storage, "finalize_device_enrollment", |tx| {
        let _ = advance_user_device_chain_checkpoint(tx, &checkpoint)?;
        save_user_device_enrollment(tx, &enrollment, scope.allow_recovery_replacement)
    })?;
    Ok(DeviceEnrollmentOutcome::Enrolled {
        enrollment: saved,
        chain_version: authored.version,
        chain_state_hash: authored.state_hash,
        key_epoch_secrets,
    })
}

pub(super) fn author_enrollment_transition<C>(
    crypto: &C,
    rng: &mut dyn RngPort,
    input: &super::device_enrollment::EnrollUserDeviceInput<'_>,
    device_keys: &GeneratedDeviceKeys,
    snapshot: &VerifiedDeviceChainSnapshot,
    raw_secrets: &[[u8; 32]],
) -> Result<AuthoredDeviceStateBundle, SyncError>
where
    C: BulkCryptoPort + ?Sized,
{
    let add_spec = AuthoredDeviceSpec {
        device_id: &device_keys.device_id,
        signing_public_key: &device_keys.signing_public_key,
        encapsulation_public_key: &device_keys.encapsulation_public_key,
        label: input.label,
        descriptor: input.descriptor,
    };
    let empty_labels = tearleads_core::canonical::StringMap::new();
    author_user_device_state(
        crypto,
        rng,
        &AuthorDeviceStateInput {
            user_id: input.user_id,
            root_signing_public_key: &input.root_keys.signing_public_key,
            root_recovery_public_key: &input.root_keys.recovery_public_key,
            previous: Some(snapshot.as_previous_context()),
            add_devices: &[add_spec],
            remove_device_ids: &[],
            update_device_labels: &empty_labels,
            update_device_descriptors: &tearleads_core::canonical::StringMap::new(),
            key_epoch_secrets: raw_secrets,
            signer: DeviceStateSigner::Root {
                signing_secret_key: &input.root_keys.signing_secret_key,
            },
            signed_at: input.now_iso,
        },
    )
}

#[derive(Clone, Copy)]
pub(crate) struct EnrollmentIdentity<'a> {
    pub(crate) api_origin: &'a str,
    pub(crate) user_id: &'a str,
}

#[derive(Clone, Copy)]
pub(crate) struct EnrollmentRowSpec<'a> {
    pub(crate) api_origin: &'a str,
    pub(crate) user_id: &'a str,
    pub(crate) status: DeviceEnrollmentStatus,
    pub(crate) keys: &'a GeneratedDeviceKeys,
    pub(crate) secrets: &'a [[u8; 32]],
    pub(crate) chain_version: i64,
    pub(crate) chain_state_hash: &'a str,
    pub(crate) now_iso: &'a str,
}

impl<'a> EnrollmentRowSpec<'a> {
    pub(crate) fn at_checkpoint(
        identity: EnrollmentIdentity<'a>,
        status: DeviceEnrollmentStatus,
        keys: &'a GeneratedDeviceKeys,
        secrets: &'a [[u8; 32]],
        checkpoint: &'a UserDeviceChainCheckpoint,
        now_iso: &'a str,
    ) -> Self {
        Self {
            api_origin: identity.api_origin,
            user_id: identity.user_id,
            status,
            keys,
            secrets,
            chain_version: checkpoint.version,
            chain_state_hash: &checkpoint.state_hash,
            now_iso,
        }
    }
}

pub(crate) fn build_enrollment_row(
    spec: &EnrollmentRowSpec<'_>,
) -> Result<UserDeviceEnrollment, SyncError> {
    Ok(UserDeviceEnrollment {
        identity_trust_domain: spec.api_origin.to_owned(),
        user_id: spec.user_id.to_owned(),
        status: spec.status,
        device_id: spec.keys.device_id.clone(),
        signing_public_key: encode_canonical_base64(&spec.keys.signing_public_key),
        signing_private_key: encode_canonical_base64(&spec.keys.signing_secret_key),
        encapsulation_public_key: encode_canonical_base64(&spec.keys.encapsulation_public_key),
        encapsulation_secret_key: encode_canonical_base64(&spec.keys.encapsulation_secret_key),
        key_epoch_secrets: encode_key_epoch_secrets(spec.secrets)?,
        chain_version: spec.chain_version,
        chain_state_hash: spec.chain_state_hash.to_owned(),
        updated_at: spec.now_iso.to_owned(),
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
