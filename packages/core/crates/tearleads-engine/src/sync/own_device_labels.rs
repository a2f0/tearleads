//! Own-device label decryption and formatting helpers (`#4643` Phase 2b).
//!
//! `UserDeviceEntry.encrypted_label` and `encrypted_descriptor` are encrypted
//! under the signed-in user's private `epoch_secret`, so only the user's own
//! devices can decrypt and cache them in device-local SQLite `own_device_labels`.

use tearleads_client::ports::{BulkCryptoPort, StoragePort};
use tearleads_client::repos::own_device_labels::{OwnDeviceLabelRecord, upsert_own_device_labels};
use tearleads_core::keying::device::entry::UserDeviceEntry;

use crate::auth::device_keys::{
    UserDeviceDescriptor, open_user_device_descriptor, open_user_device_label,
};

use super::SyncError;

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

/// Decrypts `encrypted_label` and `encrypted_descriptor` for `entries` from the
/// signed-in user's own `UserDeviceState` chain using `ordered_epoch_secrets`
/// (newest epoch first, falling back to earlier epochs so historical entries
/// decrypt cleanly) and persists them into `own_device_labels`.
///
/// # Errors
/// Returns [`SyncError`] on SQLite upsert failure.
#[inline(never)]
pub fn cache_own_device_labels_from_entries<S: StoragePort + ?Sized, C: BulkCryptoPort + ?Sized>(
    storage: &mut S,
    crypto: &C,
    identity_trust_domain: &str,
    user_id: &str,
    entries: &[UserDeviceEntry],
    ordered_epoch_secrets: &[&[u8; 32]],
    now_iso: &str,
) -> Result<(), SyncError> {
    if identity_trust_domain.is_empty()
        || user_id.is_empty()
        || entries.is_empty()
        || ordered_epoch_secrets.is_empty()
    {
        return Ok(());
    }
    let mut records = Vec::new();
    for entry in entries {
        if entry.encrypted_label.is_none() && entry.encrypted_descriptor.is_none() {
            continue;
        }
        let label = entry.encrypted_label.as_deref().and_then(|sealed| {
            ordered_epoch_secrets.iter().rev().find_map(|secret| {
                open_user_device_label(crypto, secret, user_id, &entry.device_id, sealed).ok()
            })
        });
        let descriptor_json = entry.encrypted_descriptor.as_deref().and_then(|sealed| {
            ordered_epoch_secrets.iter().rev().find_map(|secret| {
                open_user_device_descriptor(crypto, secret, user_id, &entry.device_id, sealed)
                    .ok()
                    .map(|desc| format_descriptor_json(&desc))
            })
        });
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
    if !records.is_empty() {
        upsert_own_device_labels(storage, &records)?;
    }
    Ok(())
}

/// Formats a user-facing device label from a cached [`OwnDeviceLabelRecord`].
///
/// Prefers the explicit `label` (e.g. `"MacBook Pro"`), falling back to a clean
/// descriptor summary (e.g. `"Desktop (macOS)"` or `"Web"`).
#[must_use]
pub fn format_own_device_label(rec: &OwnDeviceLabelRecord) -> Option<String> {
    if let Some(label) = rec
        .label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(label.to_owned());
    }
    let raw = rec.descriptor_json.as_deref()?;
    let val: serde_json::Value = serde_json::from_str(raw).ok()?;
    let platform = val.get("platform")?.as_str()?;
    let nice_platform = match platform {
        "ios" => "iOS",
        "android" => "Android",
        "desktop" => "Desktop",
        "web" => "Web",
        "cli" => "CLI",
        _ => platform,
    };
    match val
        .get("os")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(os) => Some(format!("{nice_platform} ({os})")),
        None => Some(nice_platform.to_owned()),
    }
}
