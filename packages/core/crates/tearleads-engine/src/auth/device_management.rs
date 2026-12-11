//! Device listing, renaming, removal, and key-epoch rotation workflows over
//! `GET /auth/device-states/{userId}`, `GET /auth/device-state/keys`, and
//! `PUT /auth/device-state`.

use std::collections::BTreeMap;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment, save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_core::keying::device::progress::UserDeviceChain;
use tearleads_core::keying::limits::{
    MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION, MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
    MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES,
};
use zeroize::Zeroizing;

use super::device_enrollment::{
    MAX_DEVICE_STATE_CONFLICT_ATTEMPTS, RootKeyMaterial, VerifiedDeviceChainSnapshot,
    commit_device_state_bundle, decode_enrollment_keys, encode_key_epoch_secrets,
    fetch_optional_verified_device_chain, is_device_state_conflict,
};
use super::device_keys::{
    AuthorDeviceStateInput, DeviceStateSigner, UserDeviceDescriptor, author_user_device_state,
    open_user_device_descriptor, open_user_device_label,
};
pub use super::device_management_ops::{remove_user_device, rotate_user_device_key_epoch};
use crate::sync::device_chain::fetch_and_open_user_device_keys;
use crate::sync::http::SyncHttpClient;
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
    pub(crate) fn as_signer(&self) -> DeviceStateSigner<'a> {
        match self {
            Self::Root(root) => DeviceStateSigner::Root {
                signing_secret_key: &root.signing_secret_key,
            },
            Self::Device {
                device_id,
                signing_secret_key,
                ..
            } => DeviceStateSigner::Device {
                device_id,
                signing_secret_key,
            },
        }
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
    /// Decrypted optional platform/OS descriptor (`None` if unset or unreadable).
    pub descriptor: Option<UserDeviceDescriptor>,
    /// Whether this entry matches the caller's `current_device_id`.
    pub is_current_device: bool,
}

/// Result of [`rename_user_device`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenameUserDeviceOutcome {
    /// Target device UUID.
    pub device_id: String,
    /// Normalized label stored (`None` when cleared).
    pub label: Option<String>,
    /// Committed chain version.
    pub version: u32,
    /// Committed chain state hash (64-hex).
    pub state_hash: String,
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
pub fn requires_root_for_device_chain_mutation(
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

/// Fetches the verified device chain and current key epoch secret, returning all
/// active devices with decrypted labels and descriptors.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, verification failure, or key-unwrap error.
#[allow(clippy::too_many_arguments)]
pub fn list_user_devices<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    unwrap_secret_key: &[u8],
    current_device_id: Option<&str>,
    now_iso: &str,
) -> Result<Vec<UserDeviceSummary>, SyncError>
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
        return Ok(Vec::new());
    };
    let recovered = fetch_and_open_user_device_keys(
        client,
        crypto,
        &snap.chain,
        &snap.head_state,
        unwrap_secret_key,
    )?;
    let head_secret = recovered
        .secrets_by_epoch
        .get(&recovered.head_key_epoch)
        .ok_or_else(|| SyncError::Crypto("missing head key epoch secret".to_owned()))?;
    let mut out = Vec::with_capacity(snap.head_state.devices.len());
    for entry in &snap.head_state.devices {
        // Any active peer device may write a label or descriptor, so an entry
        // that fails decryption reads as `None` rather than blocking the device
        // list (matching `deviceManagement.ts` peer-DoS protection).
        let label = entry.encrypted_label.as_deref().and_then(|sealed| {
            open_user_device_label(crypto, head_secret, user_id, &entry.device_id, sealed).ok()
        });
        let descriptor = entry.encrypted_descriptor.as_deref().and_then(|sealed| {
            open_user_device_descriptor(crypto, head_secret, user_id, &entry.device_id, sealed).ok()
        });
        out.push(UserDeviceSummary {
            device_id: entry.device_id.clone(),
            signing_key_fingerprint: entry.signing_key_fingerprint.clone(),
            encapsulation_key_fingerprint: entry.encapsulation_key_fingerprint.clone(),
            added_at: entry.added_at.clone(),
            label,
            descriptor,
            is_current_device: current_device_id == Some(entry.device_id.as_str()),
        });
    }
    Ok(out)
}

/// Renames (or clears the label of) an active device in the verified chain via
/// `PUT /auth/device-state`, retrying up to 3 times on `409` conflicts.
///
/// # Errors
/// Returns [`SyncError`] on invalid target/actor, conflict exhaustion, or HTTP/storage error.
#[allow(clippy::too_many_arguments)]
pub fn rename_user_device<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    actor: DeviceMutationActor<'_>,
    target_device_id: &str,
    new_label: Option<&str>,
    now_iso: &str,
) -> Result<RenameUserDeviceOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let normalized = new_label
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let mut updates = BTreeMap::new();
    updates.insert(target_device_id.to_owned(), normalized.clone());

    for attempt in 0..MAX_DEVICE_STATE_CONFLICT_ATTEMPTS {
        let snap = require_chain(
            storage,
            client,
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            now_iso,
        )?;
        enforce_actor_headroom(&snap.chain, actor, false, false)?;
        let Some(secrets) = recover_secrets_for_mutation(client, crypto, &snap, actor, attempt)?
        else {
            continue;
        };
        let raw: Vec<[u8; 32]> = secrets.iter().map(|s| **s).collect();
        let authored = author_user_device_state(
            crypto,
            rng,
            &AuthorDeviceStateInput {
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                previous: Some(snap.as_previous_context()),
                add_devices: &[],
                remove_device_ids: &[],
                update_device_labels: &updates,
                key_epoch_secrets: &raw,
                signer: actor.as_signer(),
                signed_at: now_iso,
            },
        )?;
        match commit_device_state_bundle(client, &authored) {
            Ok(()) => {
                persist_chain_head_and_enrollment(
                    storage,
                    client.api_origin(),
                    user_id,
                    &authored.head_state.root_signing_key_fingerprint,
                    &authored.head_state.root_recovery_key_fingerprint,
                    authored.version,
                    &authored.state_hash,
                    &raw,
                    None,
                    now_iso,
                )?;
                return Ok(RenameUserDeviceOutcome {
                    device_id: target_device_id.to_owned(),
                    label: normalized,
                    version: authored.version,
                    state_hash: authored.state_hash,
                });
            }
            Err(err)
                if is_device_state_conflict(&err)
                    && attempt + 1 < MAX_DEVICE_STATE_CONFLICT_ATTEMPTS => {}
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::Protocol(
        "rename device exceeded maximum conflict retry attempts".to_owned(),
    ))
}

pub(crate) fn require_chain<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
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
        root_signing_public_key,
        root_recovery_public_key,
        now_iso,
    )?
    .ok_or_else(|| SyncError::Protocol("user has no committed device chain yet".to_owned()))
}

pub(crate) fn enforce_actor_headroom(
    chain: &UserDeviceChain,
    actor: DeviceMutationActor<'_>,
    rotates_key_epoch: bool,
    adds_device: bool,
) -> Result<(), SyncError> {
    if matches!(actor, DeviceMutationActor::Device { .. })
        && requires_root_for_device_chain_mutation(chain, rotates_key_epoch, adds_device)?
    {
        return Err(SyncError::Protocol(
            "device chain headroom requires the root identity key for this transition".to_owned(),
        ));
    }
    Ok(())
}

pub(crate) fn recover_secrets_for_mutation<H, K, C>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    snap: &VerifiedDeviceChainSnapshot,
    actor: DeviceMutationActor<'_>,
    attempt: usize,
) -> Result<Option<Vec<Zeroizing<[u8; 32]>>>, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    match fetch_and_open_user_device_keys(
        client,
        crypto,
        &snap.chain,
        &snap.head_state,
        actor.unwrap_secret_key(),
    ) {
        Ok(recovered) => Ok(Some(recovered.secrets_by_epoch.into_values().collect())),
        Err(SyncError::Protocol(msg))
            if attempt + 1 < MAX_DEVICE_STATE_CONFLICT_ATTEMPTS
                && msg.contains("does not match verified device chain head") =>
        {
            Ok(None)
        }
        Err(err) => Err(err),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn persist_chain_head_and_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    root_signing_fp: &str,
    root_recovery_fp: &str,
    version: u32,
    state_hash: &str,
    key_epoch_secrets: &[[u8; 32]],
    removed_device_id: Option<&str>,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let _ = advance_user_device_chain_checkpoint(
        storage,
        &UserDeviceChainCheckpoint {
            identity_trust_domain: api_origin.to_owned(),
            user_id: user_id.to_owned(),
            root_signing_key_fingerprint: root_signing_fp.to_owned(),
            root_recovery_key_fingerprint: root_recovery_fp.to_owned(),
            version: i64::from(version),
            state_hash: state_hash.to_owned(),
            updated_at: now_iso.to_owned(),
        },
    )?;
    let Some(mut existing) = get_user_device_enrollment(storage, api_origin, user_id)? else {
        return Ok(false);
    };
    if existing.status != DeviceEnrollmentStatus::Enrolled {
        return Ok(false);
    }
    if removed_device_id == Some(existing.device_id.as_str()) {
        existing.status = DeviceEnrollmentStatus::Removed;
        now_iso.clone_into(&mut existing.updated_at);
        let _ = save_user_device_enrollment(storage, &existing, false)?;
        return Ok(true);
    }
    let _ = decode_enrollment_keys(&existing)?;
    existing.key_epoch_secrets = encode_key_epoch_secrets(key_epoch_secrets)?;
    existing.chain_version = i64::from(version);
    state_hash.clone_into(&mut existing.chain_state_hash);
    now_iso.clone_into(&mut existing.updated_at);
    let _ = save_user_device_enrollment(storage, &existing, false)?;
    Ok(false)
}
