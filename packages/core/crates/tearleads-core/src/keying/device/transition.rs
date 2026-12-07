//! Whether a state may follow a verified chain: `userDeviceStateTransition.ts`
//! of `@tearleads/crypto`.
//!
//! The rules, in one place:
//!
//! - Genesis is version 1 and only the root identity signs it.
//! - A successor extends the head by one version and names its hash.
//! - The root identity may sign any successor, with or without devices left;
//!   otherwise the signer is a device the head holds active. A device a state
//!   adds cannot sign that state.
//! - A device's keys never change, and a removed device id or key never
//!   returns. A chain holds a bounded number of devices over its lifetime.
//! - Device-signed states stop below the lifetime version, device, and
//!   key-epoch caps, so headroom remains for root-signed recovery.
//! - Removing a device opens a new key epoch under a key the chain has never
//!   used, so the removed device cannot unwrap what is wrapped afterwards.
//!   The key epoch otherwise stays, or advances by one under a new key.

use super::entry::SignerKind;
use super::progress::{ChainDevice, UserDeviceChain};
use super::state::UserDeviceState;
use crate::keying::limits::{
    MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION, MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
    MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES, MAX_USER_LIFETIME_DEVICES,
};
use crate::keying::{KeyingRefusal, KeyingVerificationCode};

/// Why a state may not follow a verified chain.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransitionMismatch {
    /// An added device is not stamped with the state's signing time.
    DeviceAddedAtMismatch,
    /// A device signed what only the root identity may sign.
    DeviceCapRequiresRoot,
    /// A held device's keys or admission time changed.
    DeviceIdentityChanged,
    /// A device id or key the chain has held returns.
    DeviceKeyReuse,
    /// The chain would hold more devices than it ever may.
    DeviceLifetimeLimit,
    /// The key epoch advances under the key it had.
    EpochAdvanceWithoutKeyChange,
    /// Genesis is not signed by the root identity.
    GenesisNotRootSigned,
    /// The user encryption key changes within a key epoch.
    KeyChangeWithoutEpoch,
    /// The key epoch goes back.
    KeyEpochDecrease,
    /// The key epoch advances by more than one.
    KeyEpochJump,
    /// A new key epoch opens under a key the chain has used.
    KeyReuse,
    /// The state does not name the head's hash.
    PreviousHashMismatch,
    /// A device is removed without a new key epoch.
    RemovalWithoutKeyRotation,
    /// The state names another root identity.
    RootIdentityChanged,
    /// The signing device is not one the head holds active.
    SignerNotActive,
    /// The state belongs to another user.
    UserMismatch,
    /// The state is not the head's next version.
    VersionNotContiguous,
}

impl TransitionMismatch {
    /// The mismatch as `@tearleads/crypto` spells it.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DeviceAddedAtMismatch => "device_added_at_mismatch",
            Self::DeviceCapRequiresRoot => "device_cap_requires_root",
            Self::DeviceIdentityChanged => "device_identity_changed",
            Self::DeviceKeyReuse => "device_key_reuse",
            Self::DeviceLifetimeLimit => "device_lifetime_limit",
            Self::EpochAdvanceWithoutKeyChange => "epoch_advance_without_key_change",
            Self::GenesisNotRootSigned => "genesis_not_root_signed",
            Self::KeyChangeWithoutEpoch => "key_change_without_epoch",
            Self::KeyEpochDecrease => "key_epoch_decrease",
            Self::KeyEpochJump => "key_epoch_jump",
            Self::KeyReuse => "key_reuse",
            Self::PreviousHashMismatch => "previous_hash_mismatch",
            Self::RemovalWithoutKeyRotation => "removal_without_key_rotation",
            Self::RootIdentityChanged => "root_identity_changed",
            Self::SignerNotActive => "signer_not_active",
            Self::UserMismatch => "user_mismatch",
            Self::VersionNotContiguous => "version_not_contiguous",
        }
    }

    /// The code a verifier refuses the mismatch with.
    #[must_use]
    pub const fn code(self) -> KeyingVerificationCode {
        match self {
            Self::DeviceAddedAtMismatch | Self::DeviceLifetimeLimit => {
                KeyingVerificationCode::InvalidShape
            }
            Self::DeviceCapRequiresRoot | Self::GenesisNotRootSigned | Self::SignerNotActive => {
                KeyingVerificationCode::Unauthorized
            }
            Self::DeviceIdentityChanged => KeyingVerificationCode::HashMismatch,
            Self::DeviceKeyReuse => KeyingVerificationCode::DuplicateEntry,
            Self::EpochAdvanceWithoutKeyChange
            | Self::KeyChangeWithoutEpoch
            | Self::KeyEpochDecrease
            | Self::KeyEpochJump
            | Self::KeyReuse
            | Self::RemovalWithoutKeyRotation => KeyingVerificationCode::KeyEpochReuse,
            Self::PreviousHashMismatch | Self::VersionNotContiguous => {
                KeyingVerificationCode::StalePredecessor
            }
            Self::RootIdentityChanged | Self::UserMismatch => {
                KeyingVerificationCode::ObjectMismatch
            }
        }
    }

    /// `throwUserDeviceStateTransitionError`: the refusal of this mismatch.
    #[must_use]
    pub fn refusal(self) -> KeyingRefusal {
        KeyingRefusal::verification(
            self.code(),
            format!("user device state transition refused: {}", self.as_str()),
        )
    }
}

/// `===` for the numbers JavaScript holds a version or a key epoch in.
#[expect(
    clippy::float_cmp,
    reason = "JavaScript compares these numbers exactly"
)]
fn same_number(left: f64, right: f64) -> bool {
    left == right
}

/// The device the chain holds active under `device_id`. A verified chain
/// holds an id once; of two, the TypeScript's map keeps the later.
fn active_device<'c>(chain: &'c UserDeviceChain, device_id: &str) -> Option<&'c ChainDevice> {
    chain
        .devices
        .iter()
        .rev()
        .find(|device| device.active && device.device_id == device_id)
}

fn device_lifetime_limit_mismatch(
    ever_held: usize,
    added: usize,
    signer_kind: SignerKind,
) -> Option<TransitionMismatch> {
    if added == 0 {
        return None;
    }
    let held = ever_held.saturating_add(added);
    if held > MAX_USER_LIFETIME_DEVICES as usize {
        return Some(TransitionMismatch::DeviceLifetimeLimit);
    }
    if signer_kind == SignerKind::Device && held > MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES as usize
    {
        return Some(TransitionMismatch::DeviceCapRequiresRoot);
    }
    None
}

fn device_mismatch(
    previous: Option<&UserDeviceChain>,
    next: &UserDeviceState,
) -> Option<TransitionMismatch> {
    let ever_held: &[ChainDevice] = previous.map_or(&[], |chain| &chain.devices);
    let held = |device_id: &str| previous.and_then(|chain| active_device(chain, device_id));
    let added = next
        .devices
        .iter()
        .filter(|device| held(&device.device_id).is_none())
        .count();
    if let Some(mismatch) = device_lifetime_limit_mismatch(ever_held.len(), added, next.signer_kind)
    {
        return Some(mismatch);
    }
    for device in &next.devices {
        if let Some(held) = held(&device.device_id) {
            if held.signing_key_fingerprint != device.signing_key_fingerprint
                || held.encapsulation_key_fingerprint != device.encapsulation_key_fingerprint
                || held.added_at != device.added_at
            {
                return Some(TransitionMismatch::DeviceIdentityChanged);
            }
            continue;
        }
        let user_key = previous.is_some_and(|chain| {
            chain
                .key_epoch_fingerprints
                .contains(&device.encapsulation_key_fingerprint)
        });
        let returns = ever_held.iter().any(|other| {
            other.device_id == device.device_id
                || other.signing_key_fingerprint == device.signing_key_fingerprint
                || other.encapsulation_key_fingerprint == device.encapsulation_key_fingerprint
        });
        if user_key || returns {
            return Some(TransitionMismatch::DeviceKeyReuse);
        }
        if device.added_at != next.signed_at {
            return Some(TransitionMismatch::DeviceAddedAtMismatch);
        }
    }
    None
}

fn key_epoch_mismatch(
    previous: &UserDeviceChain,
    next: &UserDeviceState,
) -> Option<TransitionMismatch> {
    if next.key_epoch < previous.head_key_epoch {
        return Some(TransitionMismatch::KeyEpochDecrease);
    }
    if next.key_epoch > previous.head_key_epoch + 1.0 {
        return Some(TransitionMismatch::KeyEpochJump);
    }
    let same_key =
        next.user_encryption_key_fingerprint == previous.head_user_encryption_key_fingerprint;
    if same_number(next.key_epoch, previous.head_key_epoch) {
        if !same_key {
            return Some(TransitionMismatch::KeyChangeWithoutEpoch);
        }
        let every_device_kept =
            previous
                .devices
                .iter()
                .filter(|device| device.active)
                .all(|device| {
                    next.devices
                        .iter()
                        .any(|kept| kept.device_id == device.device_id)
                });
        return (!every_device_kept).then_some(TransitionMismatch::RemovalWithoutKeyRotation);
    }
    if same_key {
        return Some(TransitionMismatch::EpochAdvanceWithoutKeyChange);
    }
    let used = previous
        .key_epoch_fingerprints
        .contains(&next.user_encryption_key_fingerprint)
        || previous.devices.iter().any(|device| {
            device.encapsulation_key_fingerprint == next.user_encryption_key_fingerprint
        });
    used.then_some(TransitionMismatch::KeyReuse)
}

fn device_signer_mismatch(
    previous: &UserDeviceChain,
    next: &UserDeviceState,
) -> Option<TransitionMismatch> {
    if next.signer_kind != SignerKind::Device {
        return None;
    }
    let active_signer = previous.devices.iter().any(|device| {
        device.active
            && next.signer_device_id.as_deref() == Some(device.device_id.as_str())
            && device.signing_key_fingerprint == next.signer_key_fingerprint
    });
    if !active_signer {
        return Some(TransitionMismatch::SignerNotActive);
    }
    if next.version > f64::from(MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION)
        || next.key_epoch > f64::from(MAX_DEVICE_SIGNED_USER_KEY_EPOCH)
    {
        return Some(TransitionMismatch::DeviceCapRequiresRoot);
    }
    None
}

/// `getUserDeviceStateTransitionMismatch`: why `next` may not follow
/// `previous` (`None` to follow nothing, as genesis does), or `None` if it
/// may. It decides from a verified chain and a state in canonical form alone:
/// it checks no signature and no key material.
#[must_use]
pub fn transition_mismatch(
    previous: Option<&UserDeviceChain>,
    next: &UserDeviceState,
) -> Option<TransitionMismatch> {
    let Some(previous) = previous else {
        if !same_number(next.version, 1.0) {
            return Some(TransitionMismatch::VersionNotContiguous);
        }
        if next.signer_kind != SignerKind::Root {
            return Some(TransitionMismatch::GenesisNotRootSigned);
        }
        return device_mismatch(None, next);
    };
    if next.user_id != previous.user_id {
        return Some(TransitionMismatch::UserMismatch);
    }
    if next.root_signing_key_fingerprint != previous.root_signing_key_fingerprint
        || next.root_recovery_key_fingerprint != previous.root_recovery_key_fingerprint
    {
        return Some(TransitionMismatch::RootIdentityChanged);
    }
    if !same_number(next.version, previous.head_version + 1.0) {
        return Some(TransitionMismatch::VersionNotContiguous);
    }
    // A chain with no state hash has no head for a successor to name.
    let names_head = previous
        .head_state_hash
        .as_ref()
        .is_some_and(|head| next.prev_state_hash.as_ref() == Some(head));
    if !names_head {
        return Some(TransitionMismatch::PreviousHashMismatch);
    }
    device_signer_mismatch(previous, next)
        .or_else(|| device_mismatch(Some(previous), next))
        .or_else(|| key_epoch_mismatch(previous, next))
}
