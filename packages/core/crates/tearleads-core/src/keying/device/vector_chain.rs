//! A verified chain as a vector holds it, and as a vector's answer holds one:
//! the progress `@tearleads/crypto` keeps, which the core reads through
//! [`UserDeviceChain`] and extends through [`ChainAdvance`].

use super::entry::{SignerKind, UserDeviceEntry};
use super::progress::{AddedDevice, ChainAdvance, ChainDevice, HeldSigningKey, UserDeviceChain};
use super::state::UserDeviceState;
use crate::encode_lower_hex;
use crate::keying::base64::decode_canonical_base64;
use crate::keying::{Draft, JsRecord, JsValue};

fn text(record: JsRecord<'_>, key: &str) -> String {
    record
        .get(key)
        .as_string()
        .unwrap_or_else(|| panic!("{key} must be a string"))
        .as_str()
        .to_owned()
}

fn nullable_text(record: JsRecord<'_>, key: &str) -> Option<String> {
    (!record.get(key).is_null()).then(|| text(record, key))
}

fn number(record: JsRecord<'_>, key: &str) -> f64 {
    record
        .get(key)
        .as_number()
        .unwrap_or_else(|| panic!("{key} must be a number"))
}

fn items<'t>(record: JsRecord<'t>, key: &str) -> Vec<JsValue<'t>> {
    record
        .get(key)
        .as_array()
        .unwrap_or_else(|| panic!("{key} must be an array"))
        .iter()
        .collect()
}

/// The id of the `index`th device a vector's `retired` count stands for.
fn retired_id(index: usize) -> String {
    format!("00000000-0000-4000-8000-{index:012x}")
}

fn retired_fingerprint(prefix: char, index: usize) -> String {
    format!("{prefix}{index:063x}")
}

/// A state a vector holds as verified, read without judging it.
pub(super) fn trusted_state(value: JsValue<'_>) -> UserDeviceState {
    let record = value.as_record().expect("a state must be an object");
    UserDeviceState {
        user_id: text(record, "userId"),
        version: number(record, "version"),
        prev_state_hash: nullable_text(record, "prevStateHash"),
        key_epoch: number(record, "keyEpoch"),
        root_signing_key_fingerprint: text(record, "rootSigningKeyFingerprint"),
        root_recovery_key_fingerprint: text(record, "rootRecoveryKeyFingerprint"),
        user_encryption_key_fingerprint: text(record, "userEncryptionKeyFingerprint"),
        devices: items(record, "devices")
            .into_iter()
            .map(|device| {
                let device = device.as_record().expect("a device must be an object");
                UserDeviceEntry {
                    device_id: text(device, "deviceId"),
                    signing_key_fingerprint: text(device, "signingKeyFingerprint"),
                    encapsulation_key_fingerprint: text(device, "encapsulationKeyFingerprint"),
                    added_at: text(device, "addedAt"),
                    encrypted_label: nullable_text(device, "encryptedLabel"),
                    encrypted_descriptor: nullable_text(device, "encryptedDescriptor"),
                }
            })
            .collect(),
        key_envelopes_hash: text(record, "keyEnvelopesHash"),
        sealed_user_keyring_hash: nullable_text(record, "sealedUserKeyringHash"),
        signed_at: text(record, "signedAt"),
        signer_kind: SignerKind::parse(&text(record, "signerKind")).expect("a signer kind"),
        signer_device_id: nullable_text(record, "signerDeviceId"),
        signer_key_fingerprint: text(record, "signerKeyFingerprint"),
    }
}

/// The chain a vector holds as verified progress, with `retired` removed
/// devices ahead of its own; `None` for no progress.
pub(super) fn trusted_chain(progress: JsValue<'_>, retired: usize) -> Option<UserDeviceChain> {
    let record = progress.as_record()?;
    let head = record.get("head").as_record().expect("progress has a head");
    let devices = items(record, "devices").into_iter().map(|device| {
        let device = device.as_record().expect("a device must be an object");
        let signing_public_key = device
            .get("signingPublicKey")
            .as_string()
            .and_then(|key| decode_canonical_base64(key.as_str()))
            .map_or(HeldSigningKey::Absent, HeldSigningKey::Bytes);
        ChainDevice {
            device_id: text(device, "deviceId"),
            signing_key_fingerprint: text(device, "signingKeyFingerprint"),
            encapsulation_key_fingerprint: text(device, "encapsulationKeyFingerprint"),
            added_at: text(device, "addedAt"),
            active: device.get("removedVersion").is_null(),
            signing_public_key,
        }
    });
    let retired = (0..retired).map(|index| ChainDevice {
        device_id: retired_id(index),
        signing_key_fingerprint: retired_fingerprint('a', index),
        encapsulation_key_fingerprint: retired_fingerprint('b', index),
        added_at: "2026-01-01T00:00:00.000Z".to_owned(),
        active: false,
        signing_public_key: HeldSigningKey::Absent,
    });
    Some(UserDeviceChain {
        user_id: text(record, "userId"),
        root_signing_key_fingerprint: text(record, "rootSigningKeyFingerprint"),
        root_recovery_key_fingerprint: text(record, "rootRecoveryKeyFingerprint"),
        head_version: number(head, "version"),
        head_key_epoch: number(head, "keyEpoch"),
        head_user_encryption_key_fingerprint: text(head, "userEncryptionKeyFingerprint"),
        head_state_hash: items(record, "stateHashes")
            .last()
            .and_then(|hash| hash.as_string())
            .map(|hash| hash.as_str().to_owned()),
        devices: retired.chain(devices).collect(),
        key_epoch_fingerprints: items(record, "keyEpochs")
            .into_iter()
            .map(|epoch| {
                let epoch = epoch.as_record().expect("a key epoch must be an object");
                text(epoch, "userEncryptionKeyFingerprint")
            })
            .collect(),
    })
}

fn retired_draft<'t>(index: usize) -> Draft<'t> {
    Draft::object([
        ("deviceId", retired_id(index).into()),
        ("signingPublicKey", "".into()),
        (
            "signingKeyFingerprint",
            retired_fingerprint('a', index).into(),
        ),
        ("encapsulationPublicKey", "".into()),
        (
            "encapsulationKeyFingerprint",
            retired_fingerprint('b', index).into(),
        ),
        ("addedAt", "2026-01-01T00:00:00.000Z".into()),
        ("addedVersion", 1_u32.into()),
        ("removedVersion", 1_u32.into()),
    ])
}

fn added_draft<'t>(device: AddedDevice) -> Draft<'t> {
    Draft::object([
        ("deviceId", device.device_id.into()),
        ("signingPublicKey", device.signing_public_key.into()),
        (
            "signingKeyFingerprint",
            device.signing_key_fingerprint.into(),
        ),
        (
            "encapsulationPublicKey",
            device.encapsulation_public_key.into(),
        ),
        (
            "encapsulationKeyFingerprint",
            device.encapsulation_key_fingerprint.into(),
        ),
        ("addedAt", device.added_at.into()),
        ("addedVersion", device.added_version.into()),
        ("removedVersion", device.removed_version.into()),
    ])
}

/// A device the chain held, removed at `version` if the run removed it.
fn held_draft(device: JsValue<'_>, removed_version: Option<f64>) -> Draft<'_> {
    let Some(version) = removed_version else {
        return Draft::Value(device);
    };
    let fields = device.as_record().expect("a device must be an object");
    Draft::Object(
        fields
            .entries()
            .map(|(key, value)| {
                let value = if key == "removedVersion" {
                    version.into()
                } else {
                    Draft::Value(value)
                };
                (key.into(), value)
            })
            .collect(),
    )
}

/// The progress `@tearleads/crypto` answers with: `progress` extended by
/// `advance`, with `retired` removed devices ahead of its own.
pub(super) fn progress_draft(
    progress: JsValue<'_>,
    retired: usize,
    advance: ChainAdvance,
) -> Draft<'_> {
    let Some(head) = advance.head else {
        return Draft::Value(progress);
    };
    let before = progress.as_record();
    let listed = |key: &str| before.map_or_else(Vec::new, |record| items(record, key));
    let removed_version = |position: usize| {
        advance
            .removals
            .iter()
            .find(|(removed, _)| *removed == position)
            .map(|(_, version)| *version)
    };
    let devices = (0..retired)
        .map(retired_draft)
        .chain(
            listed("devices")
                .into_iter()
                .enumerate()
                .map(|(position, device)| held_draft(device, removed_version(retired + position))),
        )
        .chain(advance.added_devices.into_iter().map(added_draft));
    let key_epochs = listed("keyEpochs").into_iter().map(Draft::Value).chain(
        advance.opened_key_epochs.into_iter().map(|epoch| {
            Draft::object([
                ("keyEpoch", epoch.key_epoch.into()),
                (
                    "userEncryptionPublicKey",
                    epoch.user_encryption_public_key.into(),
                ),
                (
                    "userEncryptionKeyFingerprint",
                    epoch.user_encryption_key_fingerprint.into(),
                ),
                ("openedVersion", epoch.opened_version.into()),
            ])
        }),
    );
    let state_hashes = listed("stateHashes").into_iter().map(Draft::Value).chain(
        advance
            .state_hashes
            .iter()
            .map(|hash| encode_lower_hex(hash).into()),
    );
    Draft::object([
        ("userId", head.user_id.clone().into()),
        (
            "rootSigningKeyFingerprint",
            head.root_signing_key_fingerprint.clone().into(),
        ),
        (
            "rootRecoveryKeyFingerprint",
            head.root_recovery_key_fingerprint.clone().into(),
        ),
        ("head", head.draft()),
        ("stateHashes", Draft::Array(state_hashes.collect())),
        ("devices", Draft::Array(devices.collect())),
        ("keyEpochs", Draft::Array(key_epochs.collect())),
    ])
}
