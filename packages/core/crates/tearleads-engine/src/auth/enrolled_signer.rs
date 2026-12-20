//! The enrolled device of this install as the signer of its user's changes.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, get_user_device_chain_checkpoint,
};
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use zeroize::Zeroizing;

use super::device_chain_pins::pinned_root_keys;
use super::device_enrollment::{
    DeviceEnrollmentOutcome, decode_enrollment_keys, decode_key_epoch_secrets,
};
use super::device_enrollment_helpers::sync_existing_enrolled_device;
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::http::SyncHttpClient;
use crate::sync::verified_read::is_rollback_refusal;
use crate::sync::{SyncError, hex_lower};

/// An enrolled device's signing key, and the user's keys that the device holds.
#[derive(Clone)]
pub struct EnrolledSigner {
    /// Device UUID.
    pub device_id: String,
    /// Name that artifacts carry: the device, and a chain state it is active in.
    pub signer_name: String,
    /// ML-DSA-87 public key.
    pub signing_public_key: Vec<u8>,
    /// ML-DSA-87 secret key.
    pub signing_secret_key: Zeroizing<Vec<u8>>,
    /// ML-KEM-1024 secret key of each user key epoch, by public key fingerprint.
    pub user_secret_keys_by_fingerprint: StringMap<Zeroizing<Vec<u8>>>,
}

impl std::fmt::Debug for EnrolledSigner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EnrolledSigner")
            .field("signer_name", &self.signer_name)
            .finish_non_exhaustive()
    }
}

impl EnrolledSigner {
    /// Reads the keys of an enrolled row, without asking whether it is current.
    ///
    /// # Errors
    /// Returns [`SyncError`] if a key cannot be decoded, or if the row names no
    /// chain state.
    pub fn from_enrollment(row: &UserDeviceEnrollment) -> Result<Self, SyncError> {
        let keys = decode_enrollment_keys(row)?;
        let signer_name = device_signer_name(&keys.device_id, &row.chain_state_hash)
            .ok_or_else(|| SyncError::protocol("enrolled device has no valid signer name"))?;
        Ok(Self {
            device_id: keys.device_id,
            signer_name,
            signing_public_key: keys.signing_public_key,
            signing_secret_key: keys.signing_secret_key,
            user_secret_keys_by_fingerprint: enrolled_user_keys(row)?,
        })
    }

    /// Lowercase SHA-256 hex fingerprint of the signing key.
    #[must_use]
    pub fn fingerprint(&self) -> String {
        hex_lower(&sha256_bytes(&self.signing_public_key))
    }
}

/// The user's secret key of every epoch that `row` holds, by fingerprint.
///
/// # Errors
/// Returns [`SyncError`] if a secret cannot be decoded.
pub fn enrolled_user_keys(
    row: &UserDeviceEnrollment,
) -> Result<StringMap<Zeroizing<Vec<u8>>>, SyncError> {
    let mut keys = StringMap::new();
    for secret in &decode_key_epoch_secrets(&row.key_epoch_secrets)? {
        let pair = derive_user_encryption_key_pair(secret)?;
        let fingerprint = hex_lower(&sha256_bytes(&pair.public_key));
        let _ = keys.insert(fingerprint, pair.secret_key);
    }
    Ok(keys)
}

/// Loads the signing key of this install's enrolled device, or `None` if the
/// device was removed. Its row is scrubbed then, so commit what this wrote.
///
/// # Errors
/// Returns [`SyncError`] if the install has no enrolled device for the user, or
/// if the user's device chain cannot be read and verified when it has to be.
#[inline(never)]
pub fn load_enrolled_signer<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    user_id: &str,
    now_iso: &str,
) -> Result<Option<EnrolledSigner>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let row = load_signing_enrollment(storage, client, crypto, user_id, now_iso)?;
    (row.status == DeviceEnrollmentStatus::Enrolled)
        .then(|| EnrolledSigner::from_enrollment(&row))
        .transpose()
}

/// This install's enrollment, at the newest state of the user's device chain.
///
/// A container change, a group change and a request to leave that an enrolled
/// device signs start here. The row names the state it was written at. Other
/// reads move the checkpoint past it, and the newer state may have removed this
/// device, so a row that is not at the checkpoint is not signed with: the chain
/// is read again, and the row saved.
fn load_signing_enrollment(
    storage: &mut (impl StoragePort + ?Sized),
    client: &mut SyncHttpClient<'_, impl HttpPort + ?Sized, impl ClockPort + ?Sized>,
    crypto: &(impl BulkCryptoPort + ?Sized),
    user_id: &str,
    now_iso: &str,
) -> Result<UserDeviceEnrollment, SyncError> {
    let api_origin = client.api_origin().to_owned();
    let row = get_user_device_enrollment(storage, &api_origin, user_id)?
        .filter(|row| row.status != DeviceEnrollmentStatus::Pending)
        .ok_or_else(|| SyncError::protocol("this device is not enrolled for the user"))?;
    if row.status == DeviceEnrollmentStatus::Removed {
        return Ok(row);
    }
    let (root_signing, root_recovery) = pinned_root_keys(storage, &api_origin, user_id)?;
    let roots = (root_signing.as_slice(), root_recovery.as_slice());
    let checkpoint = verified_chain_checkpoint(storage, &row, roots)?;
    if checkpoint
        .is_some_and(|at| at.version == row.chain_version && at.state_hash == row.chain_state_hash)
    {
        return Ok(row);
    }
    read_newest_enrollment(storage, client, crypto, user_id, roots, &row, now_iso)
}

/// The newest state of the user's devices that this install has verified. `row`
/// is behind it if the keys of that state could not be read.
fn verified_chain_checkpoint(
    storage: &mut (impl StoragePort + ?Sized),
    row: &UserDeviceEnrollment,
    (root_signing, root_recovery): (&[u8], &[u8]),
) -> Result<Option<UserDeviceChainCheckpoint>, SyncError> {
    Ok(get_user_device_chain_checkpoint(
        storage,
        &row.identity_trust_domain,
        &row.user_id,
        &hex_lower(&sha256_bytes(root_signing)),
        &hex_lower(&sha256_bytes(root_recovery)),
    )?)
}

/// The newest state of the user's device chain, as a sign-in's answer names it.
#[derive(Clone, Copy, Debug)]
pub struct NamedDeviceHead<'a> {
    /// Version of the chain.
    pub version: i64,
    /// Hash of that state.
    pub state_hash: &'a str,
}

/// Reads the user's device chain if `named` is not the state this install has
/// stored. The newer state may bring a new user key, for example because the user
/// removed a device elsewhere. Sends nothing for a state that is already stored.
///
/// `named` only says when to look: the chain itself is verified. A state older
/// than the stored one is ignored. An install that has verified a newer state
/// without getting its keys looks again whatever `named` says.
///
/// # Errors
/// Returns [`SyncError`] if the chain cannot be read and verified, or on a
/// storage error.
pub fn follow_named_device_head<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    user_id: &str,
    named: Option<NamedDeviceHead<'_>>,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let api_origin = client.api_origin().to_owned();
    let Some(row) = get_user_device_enrollment(storage, &api_origin, user_id)?
        .filter(|row| row.status == DeviceEnrollmentStatus::Enrolled)
    else {
        return Ok(());
    };
    let (root_signing, root_recovery) = pinned_root_keys(storage, &api_origin, user_id)?;
    let roots = (root_signing.as_slice(), root_recovery.as_slice());
    let is_new = named.is_some_and(|named| {
        named.version > row.chain_version
            || (named.version == row.chain_version && named.state_hash != row.chain_state_hash)
    });
    let is_behind = verified_chain_checkpoint(storage, &row, roots)?
        .is_some_and(|at| at.version > row.chain_version);
    if !is_new && !is_behind {
        return Ok(());
    }
    read_newest_enrollment(storage, client, crypto, user_id, roots, &row, now_iso).map(|_| ())
}

/// Reads the user's device chain, and brings the enrolled `row` to its newest
/// state with the keys of that state, or scrubs it if the device was removed.
pub(super) fn read_newest_enrollment(
    storage: &mut (impl StoragePort + ?Sized),
    client: &mut SyncHttpClient<'_, impl HttpPort + ?Sized, impl ClockPort + ?Sized>,
    crypto: &(impl BulkCryptoPort + ?Sized),
    user_id: &str,
    roots: (&[u8], &[u8]),
    row: &UserDeviceEnrollment,
    now_iso: &str,
) -> Result<UserDeviceEnrollment, SyncError> {
    let mut asked_again = false;
    loop {
        match sync_existing_enrolled_device(storage, client, crypto, user_id, roots, row, now_iso) {
            Ok(
                DeviceEnrollmentOutcome::Enrolled { enrollment, .. }
                | DeviceEnrollmentOutcome::Removed { enrollment },
            ) => return Ok(enrollment),
            // Another read may have moved the checkpoint while this answer was on
            // its way. Only an answer that was asked for after it is the server's.
            Err(err) if is_rollback_refusal(&err) && !asked_again => asked_again = true,
            Err(err) if is_rollback_refusal(&err) => {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::Rollback,
                    err.to_string(),
                )));
            }
            // Two lists that differ at one version cannot both be the user's.
            Err(SyncError::Repo(err @ RepoError::EquivocationDetected { .. })) => {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::Equivocation,
                    err.to_string(),
                )));
            }
            Err(err) => return Err(err),
        }
    }
}
