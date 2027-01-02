//! Own-device label decryption and formatting helpers (`#4643` Phase 2b).
//!
//! `UserDeviceEntry.encrypted_label` and `encrypted_descriptor` are encrypted
//! under the signed-in user's private `epoch_secret`, so only the user's own
//! devices can decrypt and cache them in device-local SQLite `own_device_labels`.

use tearleads_client::ports::{BulkCryptoPort, StoragePort};
pub use tearleads_client::repos::own_device_labels::format_own_device_label;
use tearleads_client::repos::own_device_labels::{
    OwnDeviceLabelRecord, list_own_device_labels, replace_own_device_labels,
};
use tearleads_core::keying::device::entry::UserDeviceEntry;
use zeroize::Zeroizing;

use crate::auth::device_keys::{
    UserDeviceDescriptor, open_user_device_descriptor, open_user_device_label,
};

use crate::sync::SyncError;

/// Formats a [`UserDeviceDescriptor`] into canonical JSON for `own_device_labels`.
fn format_descriptor_json(desc: &UserDeviceDescriptor) -> String {
    match desc.os.as_deref() {
        Some(os) => format!(
            "{{\"os\":{},\"platform\":{}}}",
            serde_json::to_string(os).unwrap_or_else(|_| "\"\"".to_owned()),
            serde_json::to_string(desc.platform.as_str()).unwrap_or_else(|_| "\"\"".to_owned()),
        ),
        None => format!(
            "{{\"platform\":{}}}",
            serde_json::to_string(desc.platform.as_str()).unwrap_or_else(|_| "\"\"".to_owned()),
        ),
    }
}

/// Decrypts `encrypted_label` and `encrypted_descriptor` for the authoritative
/// `entries` of the signed-in user's own `UserDeviceState` chain head using
/// `ordered_epoch_secrets` (newest epoch first, falling back to earlier epochs)
/// and replaces the cached `own_device_labels` rows for `(identity_trust_domain, user_id)`.
///
/// Entries whose ciphertext field is `None` authoritatively clear the cached
/// value; entries whose ciphertext cannot yet be opened with `ordered_epoch_secrets`
/// preserve any previously cached value until newer epoch secrets arrive.
///
/// # Errors
/// Returns [`SyncError`] on SQLite replacement failure.
#[inline(never)]
pub fn cache_own_device_labels_from_entries<S: StoragePort + ?Sized, C: BulkCryptoPort + ?Sized>(
    storage: &mut S,
    crypto: &C,
    identity_trust_domain: &str,
    user_id: &str,
    entries: &[UserDeviceEntry],
    ordered_epoch_secrets: &[Zeroizing<[u8; 32]>],
    now_iso: &str,
) -> Result<(), SyncError> {
    if identity_trust_domain.is_empty() || user_id.is_empty() || ordered_epoch_secrets.is_empty() {
        return Ok(());
    }
    let existing = list_own_device_labels(storage, identity_trust_domain, user_id)?;
    let mut records = Vec::new();
    for entry in entries {
        let prev = existing.get(&entry.device_id);
        let label = match entry.encrypted_label.as_deref() {
            None => None,
            Some(sealed) => ordered_epoch_secrets
                .iter()
                .rev()
                .find_map(|secret| {
                    open_user_device_label(crypto, secret, user_id, &entry.device_id, sealed).ok()
                })
                .or_else(|| prev.and_then(|p| p.label.clone())),
        };
        let descriptor_json = match entry.encrypted_descriptor.as_deref() {
            None => None,
            Some(sealed) => ordered_epoch_secrets
                .iter()
                .rev()
                .find_map(|secret| {
                    open_user_device_descriptor(crypto, secret, user_id, &entry.device_id, sealed)
                        .ok()
                        .map(|desc| format_descriptor_json(&desc))
                })
                .or_else(|| prev.and_then(|p| p.descriptor_json.clone())),
        };
        if label.is_some() || descriptor_json.is_some() {
            records.push(OwnDeviceLabelRecord {
                identity_trust_domain: identity_trust_domain.to_owned(),
                user_id: user_id.to_owned(),
                device_id: entry.device_id.clone(),
                label,
                descriptor_json,
                updated_at: now_iso.to_owned(),
            });
        }
    }
    replace_own_device_labels(storage, identity_trust_domain, user_id, &records)?;
    Ok(())
}
