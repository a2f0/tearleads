//! User device enrollment (`PUT /auth/device-state`) with 3-attempt
//! optimistic-concurrency `409` conflict retries and crash-safe SQLite
//! persistence in `user_device_enrollments` and `user_device_chain_checkpoints`.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
    save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use zeroize::Zeroizing;

use super::copy_zeroized_secrets;
pub use super::device_chain_read::{
    VerifiedDeviceChainSnapshot, commit_device_state_bundle, fetch_optional_verified_device_chain,
    self_pin_root_identity,
};
pub use super::device_enrollment_helpers::decode_enrollment_keys;
pub(crate) use super::device_enrollment_helpers::{EnrollmentRowSpec, build_enrollment_row};
use super::device_enrollment_helpers::{
    EnrollmentScope, author_enrollment_transition, finalize_committed_enrollment,
    prepare_pending_enrollment, resolve_enrollment_secrets, resolve_if_device_already_in_chain,
    sync_existing_enrolled_device,
};
use super::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, AuthoredDeviceStateBundle, DeviceStateSigner,
    GeneratedDeviceKeys, UserDeviceDescriptor, author_user_device_state, generate_user_device_keys,
};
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

/// Inputs for [`enroll_user_device`].
#[derive(Clone, Copy)]
pub struct EnrollUserDeviceInput<'a> {
    /// Authenticated user identifier.
    pub user_id: &'a str,
    /// Root identity signing and recovery key material.
    pub root_keys: &'a RootKeyMaterial,
    /// Optional human-readable device label.
    pub label: Option<&'a str>,
    /// Optional platform/OS device descriptor.
    pub descriptor: Option<&'a UserDeviceDescriptor>,
    /// Canonical ISO-8601 timestamp for signing and local persistence.
    pub now_iso: &'a str,
}

impl std::fmt::Debug for EnrollUserDeviceInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "EnrollUserDeviceInput {{ user_id: {:?}, label: {:?}, now_iso: {:?}, .. }}",
            self.user_id, self.label, self.now_iso
        )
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
pub fn enroll_user_device<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    input: &EnrollUserDeviceInput<'_>,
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
        input.user_id,
        &input.root_keys.signing_public_key,
        &input.root_keys.recovery_public_key,
        input.now_iso,
    )?;

    let existing = get_user_device_enrollment(storage, &api_origin, input.user_id)?;
    if let Some(ref row) = existing
        && row.status == DeviceEnrollmentStatus::Enrolled
    {
        return sync_existing_enrolled_device(
            storage,
            client,
            crypto,
            input.user_id,
            (
                &input.root_keys.signing_public_key,
                &input.root_keys.recovery_public_key,
            ),
            row,
            input.now_iso,
        );
    }
    let mut snapshot = fetch_required_device_chain(storage, client, input)?;
    let (device_keys, allow_recovery_replacement, mut pending_to_save) =
        prepare_pending_enrollment(
            rng,
            &api_origin,
            input.user_id,
            existing.as_ref(),
            &snapshot.checkpoint,
            input.now_iso,
        )?;
    let scope = EnrollmentScope {
        api_origin: &api_origin,
        user_id: input.user_id,
        device_keys: &device_keys,
        allow_recovery_replacement,
        now_iso: input.now_iso,
    };

    for attempt in 0..MAX_DEVICE_STATE_CONFLICT_ATTEMPTS {
        if attempt > 0 {
            snapshot = fetch_required_device_chain(storage, client, input)?;
        }
        if let Some(outcome) =
            resolve_if_device_already_in_chain(storage, client, crypto, &scope, &snapshot)?
        {
            return Ok(outcome);
        }
        let Some(key_epoch_secrets) = resolve_enrollment_secrets(
            storage,
            client,
            crypto,
            input.root_keys,
            &snapshot,
            attempt,
        )?
        else {
            continue;
        };
        let raw_secrets = copy_zeroized_secrets(&key_epoch_secrets);
        let authored = author_enrollment_transition(
            crypto,
            rng,
            input,
            &device_keys,
            &snapshot,
            &raw_secrets,
        )?;
        if let Some(pending) = pending_to_save.take() {
            let _ = save_user_device_enrollment(storage, &pending, allow_recovery_replacement)?;
        }
        match commit_device_state_bundle(storage, client, &authored) {
            Ok(()) => {
                return finalize_committed_enrollment(
                    storage,
                    &scope,
                    authored,
                    key_epoch_secrets,
                    &raw_secrets,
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
    input: &EnrollUserDeviceInput<'_>,
) -> Result<VerifiedDeviceChainSnapshot, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    fetch_optional_verified_device_chain(
        storage,
        client,
        input.user_id,
        &input.root_keys.signing_public_key,
        &input.root_keys.recovery_public_key,
        input.now_iso,
    )?
    .ok_or(SyncError::EmptyDeviceChain)
}

/// Authored genesis (v1) device state, its freshly generated device keypair,
/// and the initial user key epoch 1 secret.
pub struct AuthoredGenesisDevice {
    /// Fresh ML-DSA-87 + ML-KEM-1024 device keypair for the founding install.
    pub device_keys: GeneratedDeviceKeys,
    /// Initial 32-byte user key epoch 1 secret (zeroized on drop).
    pub epoch1_secret: Zeroizing<[u8; 32]>,
    /// Signed genesis (v1) device-state bundle ready for `POST /auth/register`.
    pub bundle: AuthoredDeviceStateBundle,
}

impl std::fmt::Debug for AuthoredGenesisDevice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthoredGenesisDevice")
            .field("device_id", &self.device_keys.device_id)
            .field("version", &self.bundle.version)
            .field("state_hash", &self.bundle.state_hash)
            .field("epoch1_secret", &"[REDACTED]")
            .finish()
    }
}

/// Generates a founding device keypair and epoch 1 user key secret and authors
/// the genesis (v1) user device state bundle signed by `root_keys`.
///
/// Reserved exclusively for `POST /auth/register` (and registration fixtures):
/// sign-in enrollment and seed-phrase recovery must never invoke this helper.
///
/// # Errors
/// Returns [`SyncError`] on RNG, key generation, or signing failure.
#[doc(hidden)]
pub fn author_genesis_device_state<C, R>(
    crypto: &C,
    rng: &mut R,
    user_id: &str,
    root_keys: &RootKeyMaterial,
    label: Option<&str>,
    descriptor: Option<&UserDeviceDescriptor>,
    now_iso: &str,
) -> Result<AuthoredGenesisDevice, SyncError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let device_keys = generate_user_device_keys(rng)?;
    let mut epoch1_secret = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *epoch1_secret)?;
    let add_spec = AuthoredDeviceSpec {
        device_id: &device_keys.device_id,
        signing_public_key: &device_keys.signing_public_key,
        encapsulation_public_key: &device_keys.encapsulation_public_key,
        label,
        descriptor,
    };
    let empty_labels = tearleads_core::canonical::StringMap::new();
    let bundle = author_user_device_state(
        crypto,
        rng,
        &AuthorDeviceStateInput {
            user_id,
            root_signing_public_key: &root_keys.signing_public_key,
            root_recovery_public_key: &root_keys.recovery_public_key,
            previous: None,
            add_devices: &[add_spec],
            remove_device_ids: &[],
            update_device_labels: &empty_labels,
            update_device_descriptors: &tearleads_core::canonical::StringMap::new(),
            key_epoch_secrets: &[*epoch1_secret],
            signer: DeviceStateSigner::Root {
                signing_secret_key: &root_keys.signing_secret_key,
            },
            signed_at: now_iso,
        },
    )?;
    Ok(AuthoredGenesisDevice {
        device_keys,
        epoch1_secret,
        bundle,
    })
}

/// Persists the founding device's root self-pin, genesis (v1) device-chain
/// checkpoint, and `Enrolled` row into `storage`.
///
/// Reserved exclusively for `POST /auth/register`'s savepoint (and registration
/// fixtures): sign-in enrollment and seed-phrase recovery must never invoke this
/// helper.
///
/// # Errors
/// Returns [`SyncError`] on conflicting pin, checkpoint rollback, or storage
/// failure.
#[doc(hidden)]
pub fn persist_genesis_device_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    root_keys: &RootKeyMaterial,
    genesis: &AuthoredGenesisDevice,
    now_iso: &str,
) -> Result<UserDeviceEnrollment, SyncError> {
    let _ = self_pin_root_identity(
        storage,
        api_origin,
        user_id,
        &root_keys.signing_public_key,
        &root_keys.recovery_public_key,
        now_iso,
    )?;
    let _ = advance_user_device_chain_checkpoint(
        storage,
        &UserDeviceChainCheckpoint {
            identity_trust_domain: api_origin.to_owned(),
            user_id: user_id.to_owned(),
            root_signing_key_fingerprint: genesis
                .bundle
                .head_state
                .root_signing_key_fingerprint
                .clone(),
            root_recovery_key_fingerprint: genesis
                .bundle
                .head_state
                .root_recovery_key_fingerprint
                .clone(),
            version: i64::from(genesis.bundle.version),
            state_hash: genesis.bundle.state_hash.clone(),
            updated_at: now_iso.to_owned(),
        },
    )?;
    let enrollment_row = build_enrollment_row(&EnrollmentRowSpec {
        api_origin,
        user_id,
        status: DeviceEnrollmentStatus::Enrolled,
        keys: &genesis.device_keys,
        secrets: &[*genesis.epoch1_secret],
        chain_version: i64::from(genesis.bundle.version),
        chain_state_hash: &genesis.bundle.state_hash,
        now_iso,
    })?;
    Ok(save_user_device_enrollment(
        storage,
        &enrollment_row,
        false,
    )?)
}

pub(crate) fn is_device_state_conflict(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus(http)
            if http.status == 409 && http.code.as_deref() == Some(USER_DEVICE_STATE_CONFLICT_CODE)
    )
}
