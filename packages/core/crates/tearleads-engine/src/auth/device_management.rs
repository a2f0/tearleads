//! Device listing, removal, and key-epoch rotation workflows over
//! `GET /auth/device-states/{userId}`, `GET /auth/device-state/keys`, and
//! `PUT /auth/device-state`.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_core::keying::device::progress::UserDeviceChain;
use tearleads_core::keying::limits::{
    MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION, MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
    MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES,
};
use zeroize::Zeroizing;

use super::current_enrollment::require_own_device;
use super::device_enrollment::{
    MAX_DEVICE_STATE_CONFLICT_ATTEMPTS, RootKeyMaterial, VerifiedDeviceChainSnapshot,
    fetch_optional_verified_device_chain,
};
pub use super::device_field_update::{
    DeviceFieldUpdate, UpdateUserDeviceFieldInput, UpdateUserDeviceFieldOutcome,
    update_user_device_field,
};
use super::device_keys::{DeviceStateSigner, GeneratedDeviceKeys, UserDeviceDescriptor};
use super::device_list_read::{DeviceListRead, DeviceListReadStep};
pub(crate) use super::device_management_ops::{
    ChainHeadPersistInput, persist_authored_chain_head, persist_chain_head_and_enrollment,
};
pub use super::device_management_ops::{
    RemoveUserDeviceInput, RotateUserDeviceKeyEpochInput, remove_user_device,
    rotate_user_device_key_epoch,
};
use super::is_stale_device_chain_head_key_error;
use crate::sync::device_chain::fetch_and_open_user_device_keys;
use crate::sync::http::SyncHttpClient;
use crate::sync::verified_read::run_verified_read;
use crate::sync::{SyncError, f64_to_u64};

/// Signing and unwrapping actor for device-chain mutations.
#[derive(Clone, Copy)]
pub enum DeviceMutationActor<'a> {
    /// Root identity signing & recovery keypair.
    Root(&'a RootKeyMaterial),
    /// Currently enrolled active device keys.
    Device {
        /// Signing device UUID.
        device_id: &'a str,
        /// Device ML-DSA-87 signing secret key.
        signing_secret_key: &'a [u8],
        /// Device ML-KEM-1024 encapsulation secret key.
        encapsulation_secret_key: &'a [u8],
        /// The root key, if this install holds it. It signs only a change that the
        /// limits of the chain leave to it.
        root_key: Option<&'a RootKeyMaterial>,
    },
}

impl std::fmt::Debug for DeviceMutationActor<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Root(_) => f.write_str("DeviceMutationActor::Root([REDACTED])"),
            Self::Device { device_id, .. } => f
                .debug_struct("DeviceMutationActor::Device")
                .field("device_id", device_id)
                .field("keys", &"[REDACTED]")
                .finish(),
        }
    }
}

impl<'a> DeviceMutationActor<'a> {
    /// The device that holds `keys`, and the root key if this install has it.
    #[must_use]
    pub fn device(keys: &'a GeneratedDeviceKeys, root_key: Option<&'a RootKeyMaterial>) -> Self {
        Self::Device {
            device_id: &keys.device_id,
            signing_secret_key: &keys.signing_secret_key,
            encapsulation_secret_key: &keys.encapsulation_secret_key,
            root_key,
        }
    }

    /// The key that signs the next state of `chain`. For a device, [`require_chain`]
    /// has found it active there.
    pub(crate) fn state_signer(
        self,
        chain: &UserDeviceChain,
        rotates_key_epoch: bool,
        adds_device: bool,
    ) -> Result<DeviceStateSigner<'a>, SyncError> {
        let root = match self {
            Self::Root(root) => root,
            Self::Device {
                device_id,
                signing_secret_key,
                root_key,
                ..
            } => {
                if !requires_root_for_device_chain_mutation(chain, rotates_key_epoch, adds_device)?
                {
                    return Ok(DeviceStateSigner::Device {
                        device_id,
                        signing_secret_key,
                    });
                }
                root_key.ok_or_else(|| {
                    SyncError::protocol(
                        "device chain headroom requires the root identity key for this transition",
                    )
                })?
            }
        };
        Ok(DeviceStateSigner::Root {
            signing_secret_key: &root.signing_secret_key,
        })
    }

    pub(crate) fn unwrap_secret_key(&self) -> &'a [u8] {
        match self {
            Self::Root(root) => &root.recovery_secret_key,
            Self::Device {
                encapsulation_secret_key,
                ..
            } => encapsulation_secret_key,
        }
    }

    pub(crate) const fn acting_device_id(&self) -> Option<&'a str> {
        match self {
            Self::Root(_) => None,
            Self::Device { device_id, .. } => Some(device_id),
        }
    }
}

/// Active device metadata returned by [`list_user_devices`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserDeviceSummary {
    /// Device `UUIDv4`.
    pub device_id: String,
    /// SHA-256 hex fingerprint of the device's ML-DSA-87 signing key.
    pub signing_key_fingerprint: String,
    /// SHA-256 hex fingerprint of the device's ML-KEM-1024 encapsulation key.
    pub encapsulation_key_fingerprint: String,
    /// ISO-8601 `addedAt` timestamp when the device entered the chain.
    pub added_at: String,
    /// Decrypted optional display label (`None` if unset or unreadable).
    pub label: Option<String>,
    /// `true` when `encrypted_label` was present on the chain head but failed decryption.
    pub label_unreadable: bool,
    /// Decrypted optional platform/OS descriptor (`None` if unset or unreadable).
    pub descriptor: Option<UserDeviceDescriptor>,
    /// `true` when `encrypted_descriptor` was present on the chain head but failed decryption.
    pub descriptor_unreadable: bool,
    /// Whether this entry matches the caller's `current_device_id`.
    pub is_current_device: bool,
}

/// Result of [`remove_user_device`].
#[derive(Clone, PartialEq, Eq)]
pub struct RemoveUserDeviceOutcome {
    /// Removed device UUID.
    pub removed_device_id: String,
    /// Committed chain version.
    pub version: u32,
    /// Newly opened user key epoch (`previous_epoch + 1`).
    pub key_epoch: u32,
    /// Committed chain state hash (64-hex).
    pub state_hash: String,
    /// Whether the locally enrolled install device was itself removed and scrubbed.
    pub removed_current_device: bool,
    /// Updated key epoch secrets `1..=key_epoch`.
    pub key_epoch_secrets: Vec<Zeroizing<[u8; 32]>>,
}

impl std::fmt::Debug for RemoveUserDeviceOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoveUserDeviceOutcome")
            .field("removed_device_id", &self.removed_device_id)
            .field("version", &self.version)
            .field("key_epoch", &self.key_epoch)
            .field("state_hash", &self.state_hash)
            .field("removed_current_device", &self.removed_current_device)
            .field(
                "key_epoch_secrets",
                &format!("[{} redacted]", self.key_epoch_secrets.len()),
            )
            .finish()
    }
}

/// Result of [`rotate_user_device_key_epoch`].
#[derive(Clone, PartialEq, Eq)]
pub struct RotateUserDeviceKeyEpochOutcome {
    /// Committed chain version.
    pub version: u32,
    /// Newly opened user key epoch (`previous_epoch + 1`).
    pub key_epoch: u32,
    /// Committed chain state hash (64-hex).
    pub state_hash: String,
    /// Updated key epoch secrets `1..=key_epoch`.
    pub key_epoch_secrets: Vec<Zeroizing<[u8; 32]>>,
}

impl std::fmt::Debug for RotateUserDeviceKeyEpochOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RotateUserDeviceKeyEpochOutcome")
            .field("version", &self.version)
            .field("key_epoch", &self.key_epoch)
            .field("state_hash", &self.state_hash)
            .field(
                "key_epoch_secrets",
                &format!("[{} redacted]", self.key_epoch_secrets.len()),
            )
            .finish()
    }
}

/// Returns `true` when the next device-chain transition exceeds the headroom
/// reserved for device-signed mutations and therefore requires the root key.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the chain's version or key epoch is invalid.
fn requires_root_for_device_chain_mutation(
    chain: &UserDeviceChain,
    rotates_key_epoch: bool,
    adds_device: bool,
) -> Result<bool, SyncError> {
    let next_ver = f64_to_u64(chain.head_version)?.saturating_add(1);
    let next_epoch = f64_to_u64(chain.head_key_epoch)?.saturating_add(u64::from(rotates_key_epoch));
    let next_lifetime_devices = u64::try_from(chain.devices.len())
        .unwrap_or(u64::MAX)
        .saturating_add(u64::from(adds_device));
    Ok(
        next_ver > u64::from(MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION)
            || next_epoch > u64::from(MAX_DEVICE_SIGNED_USER_KEY_EPOCH)
            || next_lifetime_devices > u64::from(MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES),
    )
}

/// Inputs for [`list_user_devices`].
#[derive(Clone, Copy)]
pub struct ListUserDevicesInput<'a> {
    /// Target user identifier.
    pub user_id: &'a str,
    /// Optional local enrolled device identifier to mark as current.
    pub current_device_id: Option<&'a str>,
    /// Root ML-DSA-87 signing public key bytes.
    pub root_signing_public_key: &'a [u8],
    /// Root ML-KEM-1024 recovery public key bytes.
    pub root_recovery_public_key: &'a [u8],
    /// ML-KEM-1024 secret key used to unwrap the current key epoch secret.
    pub unwrap_secret_key: &'a [u8],
    /// ISO-8601 timestamp for checkpoint verification and persistence.
    pub now_iso: &'a str,
}

impl std::fmt::Debug for ListUserDevicesInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "ListUserDevicesInput {{ user_id: {:?}, current_device_id: {:?}, now_iso: {:?}, .. }}",
            self.user_id, self.current_device_id, self.now_iso
        )
    }
}

/// Fetches the verified device chain and current key epoch secret, returning all
/// active devices with decrypted labels and descriptors.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, verification failure, or key-unwrap error.
pub fn list_user_devices<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    input: &ListUserDevicesInput<'_>,
) -> Result<Vec<UserDeviceSummary>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let mut step = DeviceListReadStep::new(
        crypto,
        DeviceListRead {
            user_id: input.user_id.to_owned(),
            root_signing_public_key: input.root_signing_public_key.to_vec(),
            root_recovery_public_key: input.root_recovery_public_key.to_vec(),
            unwrap_secret_key: Zeroizing::new(input.unwrap_secret_key.to_vec()),
            current_device_id: input.current_device_id.map(str::to_owned),
        },
    );
    run_verified_read(&mut step, storage, client, input.now_iso)
}

/// Reads the chain that `actor` is about to extend. Fails if this install's own device
/// was removed from it.
pub(crate) fn require_chain<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    actor: DeviceMutationActor<'_>,
    now_iso: &str,
) -> Result<VerifiedDeviceChainSnapshot, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let snap = fetch_optional_verified_device_chain(
        storage,
        client,
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        now_iso,
    )?
    .ok_or_else(|| SyncError::protocol("user has no committed device chain yet"))?;
    require_own_device(
        storage,
        client.api_origin(),
        user_id,
        actor.acting_device_id(),
        &snap.chain,
    )?;
    Ok(snap)
}

pub(crate) fn recover_secrets_for_mutation<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    snap: &VerifiedDeviceChainSnapshot,
    actor: DeviceMutationActor<'_>,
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
        actor.unwrap_secret_key(),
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
