//! The key envelopes a user device state commits to: `userKeyEnvelopes.ts` of
//! `@tearleads/crypto`. Each wraps the key epoch's secret to one active device
//! or to the recovery key; whether one opens is known only to its recipient.

use core::cmp::Ordering;

use super::fields::{read_base64_of_length, read_uuid};
use super::state::UserDeviceState;
use crate::canonical::{KeyingHashDomain, compare_canonical_strings};
use crate::keying::limits::{MAX_USER_DEVICES, USER_KEY_EPOCH_SECRET_BYTES};
use crate::keying::reader::{
    SortKey, assert_exact_keys, normalize_sorted_unique_array, read_hash_string,
};
use crate::keying::{Draft, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse};

const LABEL: &str = "user key envelope";
/// The length of an ML-KEM-1024 ciphertext.
const ML_KEM1024_CIPHERTEXT_BYTES: usize = 1568;
/// The AES-GCM tag a wrapped key epoch secret ends with.
const WRAP_TAG_BYTES: usize = 16;

/// The key epoch's secret wrapped to one active device or to the recovery key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserKeyEnvelope {
    /// The receiving device; `None` exactly for the recovery envelope.
    pub device_id: Option<String>,
    /// The fingerprint of the key the secret is wrapped to.
    pub recipient_key_fingerprint: String,
    /// The ML-KEM-1024 ciphertext, in canonical base64.
    pub kem_cipher_text: String,
    /// The wrapped secret, in canonical base64.
    pub wrapped_key: String,
}

impl UserKeyEnvelope {
    /// `recovery` for the recovery envelope and `device` for any other.
    #[must_use]
    pub const fn recipient_kind(&self) -> &'static str {
        if self.device_id.is_some() {
            "device"
        } else {
            "recovery"
        }
    }

    fn normalize(value: JsValue<'_>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "deviceId",
                "kemCipherText",
                "recipientKeyFingerprint",
                "recipientKind",
                "wrappedKey",
            ],
            LABEL,
        )?;
        let recovery = match record.get("recipientKind").well_formed_str() {
            Some("device") => false,
            Some("recovery") => true,
            _ => {
                return refuse(
                    KeyingVerificationCode::InvalidDomain,
                    format!("{LABEL}.recipientKind is unsupported"),
                );
            }
        };
        if recovery != record.get("deviceId").is_null() {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                format!("{LABEL}.deviceId must be null exactly for the recovery envelope"),
            );
        }
        Ok(Self {
            device_id: if recovery {
                None
            } else {
                Some(read_uuid(record, "deviceId", LABEL)?.to_owned())
            },
            recipient_key_fingerprint: read_hash_string(record, "recipientKeyFingerprint", LABEL)?
                .to_owned(),
            kem_cipher_text: read_base64_of_length(
                record,
                "kemCipherText",
                LABEL,
                ML_KEM1024_CIPHERTEXT_BYTES,
            )?
            .to_owned(),
            wrapped_key: read_base64_of_length(
                record,
                "wrappedKey",
                LABEL,
                USER_KEY_EPOCH_SECRET_BYTES + WRAP_TAG_BYTES,
            )?
            .to_owned(),
        })
    }

    /// Device envelopes by device id, then the one recovery envelope.
    fn order_key(&self) -> SortKey {
        match &self.device_id {
            Some(device_id) => SortKey::from("device:").then(device_id.as_str()),
            None => SortKey::from("recovery"),
        }
    }

    pub(super) fn draft(&self) -> Draft<'_> {
        Draft::object([
            ("recipientKind", self.recipient_kind().into()),
            ("deviceId", self.device_id.as_deref().into()),
            (
                "recipientKeyFingerprint",
                self.recipient_key_fingerprint.as_str().into(),
            ),
            ("kemCipherText", self.kem_cipher_text.as_str().into()),
            ("wrappedKey", self.wrapped_key.as_str().into()),
        ])
    }
}

/// `normalizeUserKeyEnvelopes`: an envelope set in canonical form, its device
/// envelopes ordered by device id and its recovery envelope last.
///
/// # Errors
///
/// `invalid_shape` unless `value` is an array of at most one envelope per
/// device and one more; the refusal of the first envelope that is not one;
/// `duplicate_entry` for two envelopes to one recipient; and
/// `missing_dependency` for a set without the recovery envelope.
pub fn normalize_user_key_envelopes(value: JsValue<'_>) -> KeyingResult<Vec<UserKeyEnvelope>> {
    let listed = value
        .as_array()
        .filter(|listed| listed.len() <= MAX_USER_DEVICES as usize + 1);
    let Some(listed) = listed else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!(
                "user key envelopes must be an array of at most {MAX_USER_DEVICES} device envelopes and the recovery envelope"
            ),
        );
    };
    let envelopes = normalize_sorted_unique_array(
        listed.iter(),
        UserKeyEnvelope::normalize,
        UserKeyEnvelope::order_key,
        "user key envelopes",
    )?;
    if envelopes.last().is_none_or(|last| last.device_id.is_some()) {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "user key envelopes must include the recovery envelope",
        );
    }
    Ok(envelopes)
}

/// `computeUserKeyEnvelopesHash`: the hash a state commits to as its
/// `keyEnvelopesHash`.
///
/// # Errors
///
/// None for envelopes [`normalize_user_key_envelopes`] returned.
pub fn user_key_envelopes_hash(envelopes: &[UserKeyEnvelope]) -> KeyingResult<[u8; 32]> {
    domain_hash(
        KeyingHashDomain::UserKeyEnvelopes,
        Draft::Array(envelopes.iter().map(UserKeyEnvelope::draft).collect()),
    )
}

/// `assertUserKeyEnvelopesMatchState`: the envelope set `state` commits to
/// must wrap its key epoch to exactly its active devices and the recovery
/// key: no device left out, none kept in.
///
/// # Errors
///
/// As [`normalize_user_key_envelopes`]; then `hash_mismatch` for a set the
/// state does not sign, and `object_mismatch` for one that does not cover
/// exactly the state's devices and the recovery key.
pub fn user_key_envelopes_matching_state(
    state: &UserDeviceState,
    value: JsValue<'_>,
) -> KeyingResult<Vec<UserKeyEnvelope>> {
    let envelopes = normalize_user_key_envelopes(value)?;
    if crate::encode_lower_hex(&user_key_envelopes_hash(&envelopes)?) != state.key_envelopes_hash {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "user key envelopes do not match the hash their state signs",
        );
    }
    let mut devices: Vec<_> = state.devices.iter().collect();
    crate::canonical::sort_stable_by(&mut devices, |left, right| {
        compare_canonical_strings(&left.device_id, &right.device_id)
    });
    let expected = devices
        .into_iter()
        .map(|device| {
            (
                Some(device.device_id.as_str()),
                device.encapsulation_key_fingerprint.as_str(),
            )
        })
        .chain([(None, state.root_recovery_key_fingerprint.as_str())]);
    let held = envelopes.iter().map(|envelope| {
        (
            envelope.device_id.as_deref(),
            envelope.recipient_key_fingerprint.as_str(),
        )
    });
    if expected.cmp(held) != Ordering::Equal {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "user key envelopes do not cover exactly the active devices and the recovery key",
        );
    }
    Ok(envelopes)
}
