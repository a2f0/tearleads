//! How user device states and chains cross `UserDeviceStateService`.

use tearleads_proto::v1 as proto;

use crate::CoreError;
use crate::keying::device::entry::{SignerKind, UserDeviceEntry};
use crate::keying::device::progress::{
    AddedDevice, ChainAdvance, ChainDevice, HeldSigningKey, OpenedKeyEpoch, UserDeviceChain,
};
use crate::keying::device::state::UserDeviceState;

/// A version or a key epoch of a state the core read: a positive integer
/// within its limit, which is far below `u32::MAX`.
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "a reader accepted the number as a positive integer within its limit"
)]
fn ordinal(number: f64) -> u32 {
    number as u32
}

pub(super) fn state_value(state: UserDeviceState) -> proto::UserDeviceStateValue {
    proto::UserDeviceStateValue {
        user_id: state.user_id,
        version: state.version,
        prev_state_hash: state.prev_state_hash,
        key_epoch: state.key_epoch,
        root_signing_key_fingerprint: state.root_signing_key_fingerprint,
        root_recovery_key_fingerprint: state.root_recovery_key_fingerprint,
        user_encryption_key_fingerprint: state.user_encryption_key_fingerprint,
        devices: state
            .devices
            .into_iter()
            .map(|device| proto::UserDeviceEntryValue {
                device_id: device.device_id,
                signing_key_fingerprint: device.signing_key_fingerprint,
                encapsulation_key_fingerprint: device.encapsulation_key_fingerprint,
                added_at: device.added_at,
                encrypted_label: device.encrypted_label,
                encrypted_descriptor: device.encrypted_descriptor,
            })
            .collect(),
        key_envelopes_hash: state.key_envelopes_hash,
        sealed_user_keyring_hash: state.sealed_user_keyring_hash,
        signed_at: state.signed_at,
        signer_kind: state.signer_kind.as_str().to_owned(),
        signer_device_id: state.signer_device_id,
        signer_key_fingerprint: state.signer_key_fingerprint,
    }
}

/// A state the caller holds as verified.
pub(super) fn trusted_state(
    state: Option<proto::UserDeviceStateValue>,
    field: &str,
) -> Result<UserDeviceState, CoreError> {
    let invalid = |problem: &str| CoreError::InvalidArgument(format!("{field} {problem}"));
    let state = state.ok_or_else(|| invalid("is required"))?;
    let signer_kind =
        SignerKind::parse(&state.signer_kind).ok_or_else(|| invalid("names no signer kind"))?;
    Ok(UserDeviceState {
        user_id: state.user_id,
        version: state.version,
        prev_state_hash: state.prev_state_hash,
        key_epoch: state.key_epoch,
        root_signing_key_fingerprint: state.root_signing_key_fingerprint,
        root_recovery_key_fingerprint: state.root_recovery_key_fingerprint,
        user_encryption_key_fingerprint: state.user_encryption_key_fingerprint,
        devices: state
            .devices
            .into_iter()
            .map(|device| UserDeviceEntry {
                device_id: device.device_id,
                signing_key_fingerprint: device.signing_key_fingerprint,
                encapsulation_key_fingerprint: device.encapsulation_key_fingerprint,
                added_at: device.added_at,
                encrypted_label: device.encrypted_label,
                encrypted_descriptor: device.encrypted_descriptor,
            })
            .collect(),
        key_envelopes_hash: state.key_envelopes_hash,
        sealed_user_keyring_hash: state.sealed_user_keyring_hash,
        signed_at: state.signed_at,
        signer_kind,
        signer_device_id: state.signer_device_id,
        signer_key_fingerprint: state.signer_key_fingerprint,
    })
}

/// A chain the caller holds as verified.
pub(super) fn trusted_chain(chain: proto::UserDeviceChainView) -> UserDeviceChain {
    use proto::user_device_chain_device_view::SigningKey;
    UserDeviceChain {
        user_id: chain.user_id,
        root_signing_key_fingerprint: chain.root_signing_key_fingerprint,
        root_recovery_key_fingerprint: chain.root_recovery_key_fingerprint,
        head_version: chain.head_version,
        head_key_epoch: chain.head_key_epoch,
        head_user_encryption_key_fingerprint: chain.head_user_encryption_key_fingerprint,
        head_state_hash: chain.head_state_hash,
        devices: chain
            .devices
            .into_iter()
            .map(|device| ChainDevice {
                device_id: device.device_id,
                signing_key_fingerprint: device.signing_key_fingerprint,
                encapsulation_key_fingerprint: device.encapsulation_key_fingerprint,
                added_at: device.added_at,
                active: device.active,
                signing_public_key: match device.signing_key {
                    Some(SigningKey::SigningPublicKey(key)) => HeldSigningKey::Bytes(key),
                    Some(SigningKey::SigningPublicKeyError(thrown)) => {
                        HeldSigningKey::Undecodable(thrown)
                    }
                    None => HeldSigningKey::Absent,
                },
            })
            .collect(),
        key_epoch_fingerprints: chain.key_epoch_fingerprints,
    }
}

fn added_device(device: AddedDevice) -> proto::UserDeviceChainDeviceValue {
    proto::UserDeviceChainDeviceValue {
        device_id: device.device_id,
        signing_public_key: device.signing_public_key,
        signing_key_fingerprint: device.signing_key_fingerprint,
        encapsulation_public_key: device.encapsulation_public_key,
        encapsulation_key_fingerprint: device.encapsulation_key_fingerprint,
        added_at: device.added_at,
        added_version: ordinal(device.added_version),
        removed_version: device.removed_version.map(ordinal),
    }
}

fn opened_key_epoch(epoch: OpenedKeyEpoch) -> proto::UserDeviceChainKeyEpochValue {
    proto::UserDeviceChainKeyEpochValue {
        key_epoch: ordinal(epoch.key_epoch),
        user_encryption_public_key: epoch.user_encryption_public_key,
        user_encryption_key_fingerprint: epoch.user_encryption_key_fingerprint,
        opened_version: ordinal(epoch.opened_version),
    }
}

pub(super) fn chain_advance(advance: ChainAdvance) -> proto::UserDeviceChainAdvance {
    let (removed_device_indexes, removed_device_versions) = advance
        .removals
        .into_iter()
        .map(|(position, version)| {
            (
                u32::try_from(position).unwrap_or(u32::MAX),
                ordinal(version),
            )
        })
        .unzip();
    proto::UserDeviceChainAdvance {
        head: advance.head.map(state_value),
        state_hashes: advance.state_hashes.concat(),
        removed_device_indexes,
        removed_device_versions,
        added_devices: advance
            .added_devices
            .into_iter()
            .map(added_device)
            .collect(),
        opened_key_epochs: advance
            .opened_key_epochs
            .into_iter()
            .map(opened_key_epoch)
            .collect(),
    }
}
