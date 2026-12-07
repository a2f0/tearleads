//! The parts of a user device state: who signed it, and each device it holds.

use super::fields::{read_sealed_device_field, read_uuid};
use crate::keying::limits::{MAX_USER_DEVICE_DESCRIPTOR_BYTES, MAX_USER_DEVICE_LABEL_BYTES};
use crate::keying::reader::{assert_exact_keys, read_hash_string, read_signed_at};
use crate::keying::{Draft, JsValue, KeyingResult};

const DEVICE_LABEL: &str = "user device state.devices[]";

/// Who signed a state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignerKind {
    /// One of the user's devices.
    Device,
    /// The root identity.
    Root,
}

impl SignerKind {
    /// The kind as a state spells it.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Device => "device",
            Self::Root => "root",
        }
    }

    /// The kind a state spells as `text`.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "device" => Some(Self::Device),
            "root" => Some(Self::Root),
            _ => None,
        }
    }
}

/// One active device of a state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserDeviceEntry {
    /// The device's id.
    pub device_id: String,
    /// The fingerprint of its ML-DSA-87 signing key.
    pub signing_key_fingerprint: String,
    /// The fingerprint of its ML-KEM-1024 encapsulation key.
    pub encapsulation_key_fingerprint: String,
    /// The `signedAt` of the state that added the device.
    pub added_at: String,
    /// A label sealed under the current key epoch.
    pub encrypted_label: Option<String>,
    /// A platform and operating system sealed under the current key epoch.
    pub encrypted_descriptor: Option<String>,
}

impl UserDeviceEntry {
    pub(super) fn normalize(value: JsValue<'_>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "addedAt",
                "deviceId",
                "encapsulationKeyFingerprint",
                "encryptedDescriptor",
                "encryptedLabel",
                "signingKeyFingerprint",
            ],
            DEVICE_LABEL,
        )?;
        let sealed = |key: &str, max: usize| -> KeyingResult<Option<String>> {
            let field = record.get(key);
            if field.is_null() {
                return Ok(None);
            }
            read_sealed_device_field(field, &format!("{DEVICE_LABEL}.{key}"), max)
                .map(|text| Some(text.to_owned()))
        };
        Ok(Self {
            device_id: read_uuid(record, "deviceId", DEVICE_LABEL)?.to_owned(),
            signing_key_fingerprint: read_hash_string(
                record,
                "signingKeyFingerprint",
                DEVICE_LABEL,
            )?
            .to_owned(),
            encapsulation_key_fingerprint: read_hash_string(
                record,
                "encapsulationKeyFingerprint",
                DEVICE_LABEL,
            )?
            .to_owned(),
            added_at: read_signed_at(record, "addedAt", DEVICE_LABEL)?.to_owned(),
            encrypted_label: sealed("encryptedLabel", MAX_USER_DEVICE_LABEL_BYTES)?,
            encrypted_descriptor: sealed("encryptedDescriptor", MAX_USER_DEVICE_DESCRIPTOR_BYTES)?,
        })
    }

    pub(super) fn draft<'t>(&self) -> Draft<'t> {
        Draft::object([
            ("deviceId", self.device_id.clone().into()),
            (
                "signingKeyFingerprint",
                self.signing_key_fingerprint.clone().into(),
            ),
            (
                "encapsulationKeyFingerprint",
                self.encapsulation_key_fingerprint.clone().into(),
            ),
            ("addedAt", self.added_at.clone().into()),
            ("encryptedLabel", self.encrypted_label.clone().into()),
            (
                "encryptedDescriptor",
                self.encrypted_descriptor.clone().into(),
            ),
        ])
    }
}
