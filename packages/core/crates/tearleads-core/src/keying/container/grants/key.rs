//! The key a container's children and documents are wrapped under:
//! `normalizeContainerKekWrappingPublicKey` and
//! `normalizeContainerAccessKeyState` of `@tearleads/crypto`.

use crate::canonical::KeyingHashDomain;
use crate::keying::base64::decode_canonical_base64_of_length;
use crate::keying::limits::ML_KEM1024_PUBLIC_KEY_BYTES;
use crate::keying::reader::{Field, assert_exact_keys, nullable_string_value};
use crate::keying::{
    Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse,
};
use crate::pqc::ml_kem1024_is_valid_public_key;

pub(super) const KEY_STATE: &str = "container access key state";
const NOT_BASE64: &str = "Container KEK public key must be base64";
/// What a key state that names an epoch without a key, or a key without an
/// epoch, is refused with.
pub(super) const EPOCH_AND_KEY: &str =
    "Container KEK epoch and public key must both be present or both be null";

fn is_ascii_whitespace(byte: u8) -> bool {
    matches!(byte, b'\t' | b'\n' | 0x0c | b'\r' | b' ')
}

/// Whether `atob` throws for `text`: the forgiving base64 decode of the HTML
/// standard, which drops ASCII whitespace and allows the padding to be left
/// off.
fn atob_refuses(text: &str) -> bool {
    let significant = || text.bytes().filter(|byte| !is_ascii_whitespace(*byte));
    let length = significant().count();
    let mut tail = significant().rev();
    let padding = match (length % 4, tail.next(), tail.next()) {
        (0, Some(b'='), Some(b'=')) => 2,
        (0, Some(b'='), _) => 1,
        _ => 0,
    };
    let data_length = length - padding;
    data_length % 4 == 1
        || !significant()
            .take(data_length)
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
}

/// `normalizeContainerKekWrappingPublicKey` for text in hand: an ML-KEM-1024
/// public key in canonical base64.
///
/// # Errors
///
/// `invalid_shape` for text that is no base64, for text that does not spell
/// exactly one key's bytes in canonical base64, and for a key whose
/// coefficients are out of range.
pub fn container_kek_wrapping_public_key(text: &str) -> KeyingResult<&str> {
    match decode_canonical_base64_of_length(text, ML_KEM1024_PUBLIC_KEY_BYTES) {
        Some(bytes) if ml_kem1024_is_valid_public_key(&bytes) => Ok(text),
        Some(_) => refuse(
            KeyingVerificationCode::InvalidShape,
            "Container KEK public key has invalid ML-KEM coefficients",
        ),
        None if atob_refuses(text) => refuse(KeyingVerificationCode::InvalidShape, NOT_BASE64),
        None => refuse(
            KeyingVerificationCode::InvalidShape,
            "Container KEK public key must be canonical ML-KEM-1024",
        ),
    }
}

/// `normalizeContainerKekWrappingPublicKey`: an ML-KEM-1024 public key in
/// canonical base64, or `None` for `null`.
///
/// # Errors
///
/// `invalid_shape` for a value that is no base64 text, then as
/// [`container_kek_wrapping_public_key`].
pub fn normalize_container_kek_wrapping_public_key(
    value: JsValue<'_>,
) -> KeyingResult<Option<&str>> {
    if value.is_null() {
        return Ok(None);
    }
    // A string with a lone surrogate is no base64 text: `atob` throws for it.
    let Some(text) = value.well_formed_str() else {
        return refuse(KeyingVerificationCode::InvalidShape, NOT_BASE64);
    };
    container_kek_wrapping_public_key(text).map(Some)
}

/// The key epoch a container is at, and that epoch's public key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContainerAccessKeyState<'t> {
    /// The key epoch, or `None` for a container that has no key yet.
    pub container_key_epoch_id: Option<JsString<'t>>,
    /// The epoch's ML-KEM-1024 public key in base64, present exactly when the
    /// epoch is.
    pub container_key_public_key: Option<&'t str>,
}

impl<'t> ContainerAccessKeyState<'t> {
    /// `normalizeContainerAccessKeyState` for the two values in hand.
    ///
    /// # Errors
    ///
    /// The refusal of the epoch, then of the key, then `invalid_shape` if
    /// only one of them is present.
    pub fn of(epoch_id: JsValue<'t>, public_key: JsValue<'t>) -> KeyingResult<Self> {
        let field = Field {
            label: KEY_STATE,
            key: "containerKeyEpochId",
        };
        let container_key_epoch_id = nullable_string_value(epoch_id, field)?;
        let container_key_public_key = normalize_container_kek_wrapping_public_key(public_key)?;
        if container_key_epoch_id.is_none() != container_key_public_key.is_none() {
            return refuse(KeyingVerificationCode::InvalidShape, EPOCH_AND_KEY);
        }
        Ok(Self {
            container_key_epoch_id,
            container_key_public_key,
        })
    }

    /// `normalizeContainerAccessKeyState`: the key state `value` holds.
    ///
    /// # Errors
    ///
    /// `invalid_shape` for a value that is not an object of exactly the two
    /// fields, then as [`Self::of`].
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &["containerKeyEpochId", "containerKeyPublicKey"],
            KEY_STATE,
        )?;
        Self::of(
            record.get("containerKeyEpochId"),
            record.get("containerKeyPublicKey"),
        )
    }

    /// The key state as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("containerKeyEpochId", self.container_key_epoch_id.into()),
            (
                "containerKeyPublicKey",
                self.container_key_public_key.into(),
            ),
        ])
    }

    /// `computeContainerAccessKeyTargetHash`: the hash a container access
    /// manifest commits to as its `keyTargetHash`.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of an epoch that is not well-formed Unicode.
    pub fn target_hash(&self) -> KeyingResult<[u8; 32]> {
        domain_hash(KeyingHashDomain::ContainerAccessKeyTarget, self.draft())
    }
}

#[cfg(test)]
mod tests {
    use super::atob_refuses;

    #[test]
    fn atob_refuses_what_the_forgiving_base64_decode_refuses() {
        for accepted in [
            "",
            "QQ==",
            "QQ",
            "QUI=",
            "QUI",
            "QUJD",
            " Q Q\n=\t=\r",
            "QQ==\x0c",
        ] {
            assert!(!atob_refuses(accepted), "{accepted:?}");
        }
        for refused in [
            "Q", "QUJDR", "QQ=", "Q===", "QQ==QQ==", "=QQ=", "QQ-_", "QQ\u{b}", "é",
        ] {
            assert!(atob_refuses(refused), "{refused:?}");
        }
    }
}
