//! Resumable device listing behind
//! [`super::device_management::list_user_devices`].

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, StoragePort};
use zeroize::Zeroizing;

use super::DeviceChainReadStep;
use super::device_chain_read_step::false_history_of;
use super::device_enrollment::VerifiedDeviceChainSnapshot;
use super::device_keys::{open_user_device_descriptor, open_user_device_label};
use super::device_management::UserDeviceSummary;
use crate::sync::SyncError;
use crate::sync::device_chain::{DeviceKeysResponseWire, open_user_device_keys_response};
use crate::sync::verified_read::{
    VerifiedReadCall, VerifiedReadProgress, VerifiedReadStep, take_read_response,
};

/// Owned parameters of one [`DeviceListReadStep`].
pub struct DeviceListRead {
    /// User whose devices to list.
    pub user_id: String,
    /// Pinned root ML-DSA-87 public key.
    pub root_signing_public_key: Vec<u8>,
    /// Pinned root ML-KEM-1024 public key.
    pub root_recovery_public_key: Vec<u8>,
    /// ML-KEM-1024 secret that opens this caller's key envelope.
    pub unwrap_secret_key: Zeroizing<Vec<u8>>,
    /// Device to mark as the current one.
    pub current_device_id: Option<String>,
}

impl std::fmt::Debug for DeviceListRead {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceListRead")
            .field("user_id", &self.user_id)
            .finish_non_exhaustive()
    }
}

enum DeviceListPhase {
    ReadingChain(Box<DeviceChainReadStep>),
    AwaitingKeys(Box<VerifiedDeviceChainSnapshot>),
    Finished,
}

/// Reads a user's verified device chain, then opens its labels.
pub struct DeviceListReadStep<'c, C: BulkCryptoPort + ?Sized> {
    crypto: &'c C,
    read: DeviceListRead,
    phase: DeviceListPhase,
}

impl<C: BulkCryptoPort + ?Sized> std::fmt::Debug for DeviceListReadStep<'_, C> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceListReadStep")
            .field("read", &self.read)
            .field(
                "awaits_keys",
                &matches!(self.phase, DeviceListPhase::AwaitingKeys(_)),
            )
            .finish_non_exhaustive()
    }
}

impl<'c, C: BulkCryptoPort + ?Sized> DeviceListReadStep<'c, C> {
    /// Prepares a listing that opens labels with `crypto`.
    #[must_use]
    pub fn new(crypto: &'c C, read: DeviceListRead) -> Self {
        let chain = DeviceChainReadStep::pinned(
            &read.user_id,
            &read.root_signing_public_key,
            &read.root_recovery_public_key,
        );
        Self {
            crypto,
            read,
            phase: DeviceListPhase::ReadingChain(Box::new(chain)),
        }
    }

    /// Like [`DeviceChainReadStep::false_history`], for the read behind the listing.
    #[must_use]
    pub fn false_history(&self, err: &SyncError) -> Option<SyncError> {
        false_history_of(&self.read.user_id, err)
    }
}

impl<C: BulkCryptoPort + ?Sized> VerifiedReadStep for DeviceListReadStep<'_, C> {
    type Output = Vec<UserDeviceSummary>;

    fn step_with_tape<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        call: VerifiedReadCall<'_>,
    ) -> Result<VerifiedReadProgress<Self::Output>, SyncError> {
        let phase = std::mem::replace(&mut self.phase, DeviceListPhase::Finished);
        match phase {
            DeviceListPhase::ReadingChain(mut chain) => {
                match chain.step_with_tape(storage, call)? {
                    VerifiedReadProgress::Get(path) => {
                        self.phase = DeviceListPhase::ReadingChain(chain);
                        Ok(VerifiedReadProgress::Get(path))
                    }
                    VerifiedReadProgress::Done(None) => Ok(VerifiedReadProgress::Done(Vec::new())),
                    VerifiedReadProgress::Done(Some(snapshot)) => {
                        self.phase = DeviceListPhase::AwaitingKeys(Box::new(snapshot));
                        Ok(VerifiedReadProgress::Get(
                            "/auth/device-state/keys".to_owned(),
                        ))
                    }
                }
            }
            DeviceListPhase::AwaitingKeys(snapshot) => {
                let keys = take_read_response(call.incoming)?;
                open_device_summaries(self.crypto, &self.read, &snapshot, &keys)
                    .map(VerifiedReadProgress::Done)
            }
            DeviceListPhase::Finished => {
                Err(SyncError::protocol("device list read already finished"))
            }
        }
    }
}

fn open_device_summaries<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    read: &DeviceListRead,
    snap: &VerifiedDeviceChainSnapshot,
    keys: &Value,
) -> Result<Vec<UserDeviceSummary>, SyncError> {
    let user_id = read.user_id.as_str();
    let current_device_id = read.current_device_id.as_deref();
    let recovered = open_user_device_keys_response(
        DeviceKeysResponseWire::from_wire(keys),
        crypto,
        &snap.chain,
        &snap.head_state,
        &read.unwrap_secret_key,
    )?;
    let head_secret = recovered
        .secrets_by_epoch
        .get(&recovered.head_key_epoch)
        .ok_or_else(|| SyncError::crypto("missing head key epoch secret"))?;
    let mut out = Vec::with_capacity(snap.head_state.devices.len());
    for chain_dev in &snap.chain.devices {
        if !chain_dev.active {
            continue;
        }
        let Some(entry) = snap
            .head_state
            .devices
            .iter()
            .find(|e| e.device_id == chain_dev.device_id)
        else {
            continue;
        };
        // Any active peer device may write a label or descriptor, so an entry
        // that fails decryption reads as `None` rather than blocking the device
        // list (matching `deviceManagement.ts` peer-DoS protection).
        let label = entry.encrypted_label.as_deref().and_then(|sealed| {
            open_user_device_label(crypto, head_secret, user_id, &entry.device_id, sealed).ok()
        });
        let descriptor = entry.encrypted_descriptor.as_deref().and_then(|sealed| {
            open_user_device_descriptor(crypto, head_secret, user_id, &entry.device_id, sealed).ok()
        });
        let label_unreadable = entry.encrypted_label.is_some() && label.is_none();
        let descriptor_unreadable = entry.encrypted_descriptor.is_some() && descriptor.is_none();
        out.push(UserDeviceSummary {
            device_id: entry.device_id.clone(),
            signing_key_fingerprint: entry.signing_key_fingerprint.clone(),
            encapsulation_key_fingerprint: entry.encapsulation_key_fingerprint.clone(),
            added_at: entry.added_at.clone(),
            label,
            label_unreadable,
            descriptor,
            descriptor_unreadable,
            is_current_device: current_device_id == Some(entry.device_id.as_str()),
        });
    }
    Ok(out)
}
