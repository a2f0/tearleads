//! Sealed device field updates (label or descriptor) over
//! `PUT /auth/device-state`, matching `deviceFieldUpdate.ts`.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::keying::limits::MAX_USER_DEVICE_LABEL_BYTES;

use super::copy_zeroized_secrets;
use super::device_enrollment::{
    MAX_DEVICE_STATE_CONFLICT_ATTEMPTS, commit_device_state_bundle, is_device_state_conflict,
};
use super::device_keys::{AuthorDeviceStateInput, UserDeviceDescriptor, author_user_device_state};
use super::device_management::{
    DeviceMutationActor, persist_chain_head_and_enrollment, recover_secrets_for_mutation,
    require_chain,
};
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

/// Inputs for [`update_user_device_field`].
#[derive(Clone, Copy)]
pub struct UpdateUserDeviceFieldInput<'a> {
    /// Target user identifier.
    pub user_id: &'a str,
    /// Root ML-DSA-87 signing public key bytes.
    pub root_signing_public_key: &'a [u8],
    /// Root ML-KEM-1024 recovery public key bytes.
    pub root_recovery_public_key: &'a [u8],
    /// Signing and unwrapping actor authorizing the device-state update.
    pub actor: DeviceMutationActor<'a>,
    /// Active target device identifier whose field is updated.
    pub target_device_id: &'a str,
    /// Label or descriptor mutation to seal and commit.
    pub update: &'a DeviceFieldUpdate,
    /// ISO-8601 timestamp for signing and local persistence.
    pub now_iso: &'a str,
}

impl std::fmt::Debug for UpdateUserDeviceFieldInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UpdateUserDeviceFieldInput")
            .field("user_id", &self.user_id)
            .field("target_device_id", &self.target_device_id)
            .field("now_iso", &self.now_iso)
            .finish_non_exhaustive()
    }
}

/// Seals `input.update` into an active device's entry under the current key epoch
/// and commits the successor state via `PUT /auth/device-state`, reading the
/// chain again on up to 3 `409` conflicts. Any active device, or the root, may
/// write any active device's label or descriptor.
///
/// # Errors
/// Returns [`SyncError`] on a value that cannot be sealed, an inactive target,
/// actor refusal, conflict exhaustion, or HTTP/storage error.
pub fn update_user_device_field<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    input: UpdateUserDeviceFieldInput<'_>,
) -> Result<UpdateUserDeviceFieldOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let UpdateUserDeviceFieldInput {
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        actor,
        target_device_id,
        update,
        now_iso,
    } = input;
    let update = update.normalized()?;
    let mut labels = tearleads_core::canonical::StringMap::new();
    let mut descriptors = tearleads_core::canonical::StringMap::new();
    match &update {
        DeviceFieldUpdate::Label(label) => {
            let _ = labels.insert(target_device_id.to_owned(), label.clone());
        }
        DeviceFieldUpdate::Descriptor(descriptor) => {
            let _ = descriptors.insert(target_device_id.to_owned(), descriptor.clone());
        }
    }

    for attempt in 0..MAX_DEVICE_STATE_CONFLICT_ATTEMPTS {
        let snap = require_chain(
            storage,
            client,
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
            now_iso,
        )?;
        let signer = actor.state_signer(&snap.chain, false, false)?;
        let Some(secrets) =
            recover_secrets_for_mutation(storage, client, crypto, &snap, actor, attempt)?
        else {
            continue;
        };
        let raw = copy_zeroized_secrets(&secrets);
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
                update_device_labels: &labels,
                update_device_descriptors: &descriptors,
                key_epoch_secrets: &raw,
                signer,
                signed_at: now_iso,
            },
        )?;
        match commit_device_state_bundle(storage, client, &authored) {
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
                return Ok(UpdateUserDeviceFieldOutcome {
                    device_id: target_device_id.to_owned(),
                    update,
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
    Err(SyncError::protocol(
        "device field update exceeded maximum conflict retry attempts",
    ))
}
