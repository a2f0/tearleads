//! Sealed device field updates (label or descriptor) over
//! `PUT /auth/device-state`, matching `deviceFieldUpdate.ts`.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::keying::limits::MAX_USER_DEVICE_LABEL_BYTES;

use super::device_change::{DeviceListChange, DeviceListEdit};
use super::device_keys::UserDeviceDescriptor;
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;

/// A new value for one sealed field of an active device's entry; `None` clears it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceFieldUpdate {
    /// Display label (`1..=128` UTF-8 bytes once trimmed).
    Label(Option<String>),
    /// Platform and operating system claim.
    Descriptor(Option<UserDeviceDescriptor>),
}

impl DeviceFieldUpdate {
    /// The value to seal: a label or operating system trimmed, an empty one
    /// read as `None`, and one that cannot be sealed refused before anything
    /// is read or signed (matching `normalizeDeviceLabel` and
    /// `prepareDeviceDescriptor`).
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] when the value cannot be sealed.
    pub fn normalized(&self) -> Result<Self, SyncError> {
        match self {
            Self::Label(label) => {
                let label = label.as_deref().and_then(trimmed_text);
                if label
                    .as_ref()
                    .is_some_and(|l| l.len() > MAX_USER_DEVICE_LABEL_BYTES)
                {
                    return Err(SyncError::Protocol(format!(
                        "device label must be at most {MAX_USER_DEVICE_LABEL_BYTES} UTF-8 bytes"
                    )));
                }
                Ok(Self::Label(label))
            }
            Self::Descriptor(None) => Ok(Self::Descriptor(None)),
            Self::Descriptor(Some(descriptor)) => {
                let descriptor = UserDeviceDescriptor {
                    os: descriptor.os.as_deref().and_then(trimmed_text),
                    platform: descriptor.platform,
                };
                descriptor.encode_canonical()?;
                Ok(Self::Descriptor(Some(descriptor)))
            }
        }
    }
}

/// `text` trimmed as ECMAScript `String.prototype.trim` trims it, so this and
/// the SDK seal the same value: `str::trim` also strips U+0085 and keeps
/// U+FEFF, which JavaScript does the other way round. `None` when nothing is
/// left.
fn trimmed_text(text: &str) -> Option<String> {
    let trimmed =
        text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Result of [`update_user_device_field`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateUserDeviceFieldOutcome {
    /// Target device UUID.
    pub device_id: String,
    /// The normalized value committed.
    pub update: DeviceFieldUpdate,
    /// Committed chain version.
    pub version: u32,
    /// Committed chain state hash (64-hex).
    pub state_hash: String,
}

/// Seals `update` into the entry of an active device under the current key epoch and
/// commits it. Any active device, or the root, may write any active device's label or
/// descriptor.
///
/// # Errors
/// Returns [`SyncError`] on a value that cannot be sealed, an inactive target,
/// actor refusal, conflict exhaustion, or HTTP/storage error.
pub fn update_user_device_field<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut dyn RngPort,
    change: &DeviceListChange<'_>,
    target_device_id: &str,
    update: &DeviceFieldUpdate,
) -> Result<UpdateUserDeviceFieldOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let update = update.normalized()?;
    let edit = DeviceListEdit {
        updates: Some((target_device_id, &update)),
        ..DeviceListEdit::default()
    };
    let list = change.commit(storage, client, crypto, rng, &edit)?;
    Ok(UpdateUserDeviceFieldOutcome {
        device_id: target_device_id.to_owned(),
        update,
        version: list.version,
        state_hash: list.state_hash,
    })
}
