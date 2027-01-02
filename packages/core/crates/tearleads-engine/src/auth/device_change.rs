//! What every change to a user's device list does: read the verified list, sign the next
//! state of it, commit that, and start again if the list changed meanwhile.

use crate::sync::remote_reset::run_sync_savepoint;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment, mark_pending_personal_org_rotation,
    save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use super::current_enrollment::require_own_device;
use super::device_chain_read::{
    VerifiedDeviceChainSnapshot, commit_device_state_bundle, fetch_optional_verified_device_chain,
};
use super::device_enrollment::{
    MAX_DEVICE_STATE_CONFLICT_ATTEMPTS, USER_DEVICE_STATE_CONFLICT_CODE, decode_enrollment_keys,
    encode_key_epoch_secrets,
};
use super::device_field_update::DeviceFieldUpdate;
use super::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, AuthoredDeviceStateBundle, author_user_device_state,
};
use super::device_management::DeviceMutationActor;
use super::is_stale_device_chain_head_key_error;
use crate::sync::device_chain::fetch_and_open_user_device_keys;
use crate::sync::http::SyncHttpClient;
use crate::sync::{SyncError, hex_lower};

/// The secret of every key epoch of a user, oldest first.
pub(crate) type EpochSecrets = Vec<Zeroizing<[u8; 32]>>;

/// Runs `attempt` until it has a result. It may answer `None`, which says that the device
/// list changed meanwhile, only while it is told that it can be tried again.
pub(super) fn retry_while_list_changes<T>(
    mut attempt: impl FnMut(bool) -> Result<Option<T>, SyncError>,
) -> Result<T, SyncError> {
    for left in (0..MAX_DEVICE_STATE_CONFLICT_ATTEMPTS).rev() {
        if let Some(done) = attempt(left > 0)? {
            return Ok(done);
        }
    }
    Err(SyncError::protocol(
        "the device list changed during every attempt to change it",
    ))
}

/// The secrets that `unwrap_secret_key` opens, or `None` if the list changed after `snap`
/// was read and `can_retry` is set.
pub(super) fn open_epoch_secrets<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    snap: &VerifiedDeviceChainSnapshot,
    unwrap_secret_key: &[u8],
    can_retry: bool,
) -> Result<Option<EpochSecrets>, SyncError>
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
        unwrap_secret_key,
    ) {
        Ok(recovered) => Ok(Some(recovered.secrets_by_epoch.into_values().collect())),
        Err(err) if can_retry && is_stale_device_chain_head_key_error(&err) => Ok(None),
        Err(err) => Err(err),
    }
}

/// Commits `authored`. Answers `false` if the list changed first and `can_retry` is set.
pub(super) fn commit_unless_list_changed<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    authored: &AuthoredDeviceStateBundle,
    can_retry: bool,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    match commit_device_state_bundle(storage, client, authored) {
        Ok(()) => Ok(true),
        Err(SyncError::HttpStatus(http))
            if can_retry
                && http.status == 409
                && http.code.as_deref() == Some(USER_DEVICE_STATE_CONFLICT_CODE) =>
        {
            Ok(false)
        }
        Err(err) => Err(err),
    }
}

/// Adds the secret of a new key epoch.
pub(super) fn open_next_epoch(
    rng: &mut dyn RngPort,
    secrets: &mut EpochSecrets,
) -> Result<(), SyncError> {
    let mut next = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *next)?;
    secrets.push(next);
    Ok(())
}

/// A change to the device list of one user: whose list it is, the root keys that vouch for
/// it, and who signs the change.
#[derive(Clone, Copy)]
pub struct DeviceListChange<'a> {
    /// The user whose device list changes.
    pub user_id: &'a str,
    /// Root ML-DSA-87 signing public key bytes.
    pub root_signing_public_key: &'a [u8],
    /// Root ML-KEM-1024 recovery public key bytes.
    pub root_recovery_public_key: &'a [u8],
    /// Who signs the change and opens the current key epochs.
    pub actor: DeviceMutationActor<'a>,
    /// ISO-8601 timestamp for signing and local persistence.
    pub now_iso: &'a str,
}

tearleads_core::debug_fields! { DeviceListChange<'_> { user_id, actor, now_iso, .. } }

/// What the change does to the list.
pub(super) enum DeviceListEdit<'a> {
    /// A device joins. An earlier attempt can have added it already.
    Add(AuthoredDeviceSpec<'a>),
    /// A device leaves, and the user gets a new key that it does not know.
    Remove {
        device_id: &'a str,
        /// The user's own organization has to move to the new key.
        owes_org_rotation: bool,
    },
    /// A device gets a new label or descriptor.
    Update {
        device_id: &'a str,
        field: &'a DeviceFieldUpdate,
    },
    /// The user gets a new key, and every device stays.
    #[cfg(test)]
    RotateKey,
}

impl DeviceListEdit<'_> {
    const fn added(&self) -> Option<&AuthoredDeviceSpec<'_>> {
        match self {
            Self::Add(device) => Some(device),
            _ => None,
        }
    }

    const fn removed(&self) -> Option<&str> {
        match self {
            Self::Remove { device_id, .. } => Some(device_id),
            _ => None,
        }
    }

    const fn updated(&self) -> Option<(&str, &DeviceFieldUpdate)> {
        match self {
            Self::Update { device_id, field } => Some((device_id, field)),
            _ => None,
        }
    }

    const fn opens_key_epoch(&self) -> bool {
        !matches!(self, Self::Add(_) | Self::Update { .. })
    }

    const fn owes_org_rotation(&self) -> bool {
        match self {
            Self::Add(_) | Self::Update { .. } => false,
            Self::Remove {
                owes_org_rotation, ..
            } => *owes_org_rotation,
            #[cfg(test)]
            Self::RotateKey => true,
        }
    }
}

/// The list as a change left it.
pub(crate) struct ChangedDeviceList {
    pub(crate) version: u32,
    pub(crate) key_epoch: u32,
    pub(crate) state_hash: String,
    pub(crate) secrets: EpochSecrets,
    /// The device that this install was enrolled as is the one that left.
    pub(super) removed_own_device: bool,
}

impl DeviceListChange<'_> {
    /// Commits `edit` and stores the new head of the list, with its key epochs for the
    /// device that this install is enrolled as.
    pub(super) fn commit<S, H, K, C>(
        &self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut dyn RngPort,
        edit: &DeviceListEdit<'_>,
    ) -> Result<ChangedDeviceList, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
    {
        retry_while_list_changes(|can_retry| {
            let snap = self.read_list(storage, client)?;
            let is_listed = match edit.added() {
                Some(device) => lists_new_device(&snap, device)?,
                None => false,
            };
            let signer = if is_listed {
                None
            } else {
                let adds = edit.added().is_some();
                let actor = self.actor;
                Some(actor.state_signer(&snap.chain, edit.opens_key_epoch(), adds)?)
            };
            let unwrap_key = self.actor.unwrap_secret_key();
            let Some(mut secrets) =
                open_epoch_secrets(storage, client, crypto, &snap, unwrap_key, can_retry)?
            else {
                return Ok(None);
            };
            let (head, version, key_epoch) = if let Some(signer) = signer {
                if edit.opens_key_epoch() {
                    open_next_epoch(rng, &mut secrets)?;
                }
                let authored = author_user_device_state(
                    crypto,
                    rng,
                    &AuthorDeviceStateInput {
                        user_id: self.user_id,
                        root_signing_public_key: self.root_signing_public_key,
                        root_recovery_public_key: self.root_recovery_public_key,
                        previous: Some(snap.as_previous_context()),
                        add_devices: edit.added().map_or(&[], std::slice::from_ref),
                        remove_device_ids: edit.removed().as_slice(),
                        update_field: edit.updated(),
                        key_epoch_secrets: &secrets,
                        signer,
                        signed_at: self.now_iso,
                    },
                )?;
                // Recorded before the commit, so that a crash or a lost answer leaves the
                // rotation owed. It is compared with the live list when it runs.
                if edit.owes_org_rotation() {
                    mark_pending_personal_org_rotation(
                        storage,
                        client.api_origin(),
                        self.user_id,
                        i64::from(authored.key_epoch),
                        self.now_iso,
                    )?;
                }
                if !commit_unless_list_changed(storage, client, &authored, can_retry)? {
                    return Ok(None);
                }
                let head = authored.checkpoint(client.api_origin(), self.now_iso);
                (head, authored.version, authored.key_epoch)
            } else {
                let version = snap.version()?;
                let key_epoch = u32::try_from(snap.head_key_epoch)
                    .map_err(|_| SyncError::protocol("key epoch out of u32 range"))?;
                let updated_at = self.now_iso.to_owned();
                let head = UserDeviceChainCheckpoint {
                    updated_at,
                    ..snap.checkpoint
                };
                (head, version, key_epoch)
            };
            let removed_own_device = store_list_head(storage, &head, &secrets, edit.removed())?;
            Ok(Some(ChangedDeviceList {
                version,
                key_epoch,
                state_hash: head.state_hash,
                secrets,
                removed_own_device,
            }))
        })
    }

    /// Reads the list that the change extends. Fails if this install's own device was
    /// removed from it.
    fn read_list<S, H, K>(
        &self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
    ) -> Result<VerifiedDeviceChainSnapshot, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let snap = fetch_optional_verified_device_chain(
            storage,
            client,
            self.user_id,
            self.root_signing_public_key,
            self.root_recovery_public_key,
            self.now_iso,
        )?
        .ok_or_else(|| SyncError::protocol("user has no committed device chain yet"))?;
        require_own_device(
            storage,
            client.api_origin(),
            self.user_id,
            self.actor.acting_device_id(),
            &snap.chain,
        )?;
        Ok(snap)
    }
}

/// Whether an earlier attempt has added `device` already, for example one whose answer was
/// lost.
fn lists_new_device(
    snap: &VerifiedDeviceChainSnapshot,
    device: &AuthoredDeviceSpec<'_>,
) -> Result<bool, SyncError> {
    let mut devices = snap.chain.devices.iter();
    let Some(listed) = devices.find(|d| d.device_id == device.device_id) else {
        return Ok(false);
    };
    if !listed.active {
        return Err(SyncError::protocol(
            "pairing candidate device was already removed from device chain",
        ));
    }
    if listed.signing_key_fingerprint != hex_lower(&sha256_bytes(device.signing_public_key))
        || listed.encapsulation_key_fingerprint
            != hex_lower(&sha256_bytes(device.encapsulation_public_key))
    {
        return Err(SyncError::crypto(
            "pairing candidate deviceId already active with mismatched key fingerprints",
        ));
    }
    Ok(true)
}

/// Stores `head`, and its key epochs for the device that this install is enrolled as.
/// Answers whether that device is `removed_device_id`, whose keys are wiped then.
fn store_list_head<S: StoragePort + ?Sized>(
    storage: &mut S,
    head: &UserDeviceChainCheckpoint,
    secrets: &[Zeroizing<[u8; 32]>],
    removed_device_id: Option<&str>,
) -> Result<bool, SyncError> {
    let encoded_secrets = encode_key_epoch_secrets(secrets)?;
    run_sync_savepoint(storage, "persist_device_chain_head", |tx| {
        let _ = advance_user_device_chain_checkpoint(tx, head)?;
        let Some(mut existing) =
            get_user_device_enrollment(tx, &head.identity_trust_domain, &head.user_id)?
        else {
            return Ok(false);
        };
        // Also if the answer to its enrollment was lost, and it is still pending here.
        if removed_device_id == Some(existing.device_id.as_str())
            && existing.status != DeviceEnrollmentStatus::Removed
        {
            existing.mark_removed(&head.updated_at);
            let _ = save_user_device_enrollment(tx, &existing, false)?;
            return Ok(true);
        }
        if existing.status != DeviceEnrollmentStatus::Enrolled {
            return Ok(false);
        }
        let _ = decode_enrollment_keys(&existing)?;
        existing.key_epoch_secrets.clone_from(&encoded_secrets);
        existing.chain_version = head.version;
        existing.chain_state_hash.clone_from(&head.state_hash);
        existing.updated_at.clone_from(&head.updated_at);
        let _ = save_user_device_enrollment(tx, &existing, false)?;
        Ok(false)
    })
}
