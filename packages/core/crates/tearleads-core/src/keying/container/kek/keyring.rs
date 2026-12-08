//! Sealed container KEK keyrings: the keys of a container's earlier key
//! epochs, sealed under its current one. `containerKekKeyring.ts` of
//! `@tearleads/crypto`.
//!
//! These are the normalizer, the hash, and the length checks. A keyring is
//! read and never opened here: opening one takes the container's key, which
//! stays in `@tearleads/crypto`.

use super::epoch::is_container_kek_material_id;
use super::sealed::{SealedMeasure, SealedText};
use crate::canonical::KeyingHashDomain;
use crate::keying::limits::{
    MAX_CONTAINER_KEY_EPOCH, SEALED_CONTAINER_KEK_KEYRING_AEAD_OVERHEAD_BYTES,
    SEALED_CONTAINER_KEK_KEYRING_ENTRY_BYTES, SEALED_CONTAINER_KEK_KEYRING_HEADER_BYTES,
};
use crate::keying::reader::{assert_exact_keys, read_positive_integer, read_string};
use crate::keying::{
    Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse,
    refuse_error,
};

const KEYRING: &str = "container KEK keyring";

/// `CONTAINER_KEK_KEYRING_SEAL_SUITE`: the one suite a keyring is sealed
/// under.
pub const CONTAINER_KEK_KEYRING_SEAL_SUITE: &str =
    "tearleads.container-kek-keyring.aes-256-gcm-current-kek";

/// The length of an AES-GCM nonce.
pub(super) const AES_GCM_IV_BYTES: u32 = 12;

pub(super) fn invalid_shape<T>(label: &str, rest: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::InvalidShape, [label, rest].concat())
}

/// `canonicalBase64`: how many bytes the text a field named `field` holds
/// spells.
///
/// # Errors
///
/// `invalid_shape` for text that is no base64, then for base64 that is not
/// the canonical spelling of its bytes.
pub(super) fn canonical_base64(measure: SealedMeasure, field: &str) -> KeyingResult<u32> {
    if measure.decoded_bytes().is_none() {
        return invalid_shape(field, " must be base64");
    }
    measure
        .canonical_bytes()
        .map_or_else(|| invalid_shape(field, " must use canonical base64"), Ok)
}

/// `canonicalBase64` of a field that crossed whole, and that a reader held
/// to be a string.
pub(super) fn canonical_base64_text(text: JsString<'_>, field: &str) -> KeyingResult<u32> {
    canonical_base64(SealedMeasure::of(text), field)
}

/// `size` as the count it is, for a size no keyring's is past.
fn as_count(size: usize) -> u32 {
    u32::try_from(size).unwrap_or(u32::MAX)
}

/// `sealedContainerKekKeyringBytes`: the length of a keyring that holds
/// `entries` earlier keys.
fn keyring_bytes(entries: u32) -> u32 {
    as_count(SEALED_CONTAINER_KEK_KEYRING_HEADER_BYTES)
        .saturating_add(entries.saturating_mul(as_count(SEALED_CONTAINER_KEK_KEYRING_ENTRY_BYTES)))
        .saturating_add(as_count(SEALED_CONTAINER_KEK_KEYRING_AEAD_OVERHEAD_BYTES))
}

/// `expectedSealedContainerKekKeyringBytes`: the length of a keyring sealed
/// at `key_epoch`, which holds one entry for each key epoch before.
///
/// # Errors
///
/// `invalid_shape` unless the epoch is an integer from 2 to
/// `MAX_CONTAINER_KEY_EPOCH`.
pub fn expected_sealed_container_kek_keyring_bytes(key_epoch: f64) -> KeyingResult<u32> {
    // The epoch the number is, if it is one: no number is cast to find it.
    let (mut low, mut high) = (2_u32, MAX_CONTAINER_KEY_EPOCH);
    while low < high {
        let middle = low + (high - low) / 2;
        if f64::from(middle) < key_epoch {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    if f64::from(low).partial_cmp(&key_epoch) != Some(core::cmp::Ordering::Equal) {
        return invalid_shape(
            KEYRING,
            " key epoch must be an integer in [2, MAX_CONTAINER_KEY_EPOCH]",
        );
    }
    Ok(keyring_bytes(low - 1))
}

/// A sealed container KEK keyring as its normalizer returns it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContainerKekKeyring<'t> {
    /// The container whose earlier keys are sealed.
    pub container_id: JsString<'t>,
    /// The id of the key epoch whose key seals them.
    pub container_key_epoch_id: &'t str,
    /// The nonce, in canonical base64.
    pub iv: &'t str,
    /// The sealed keys, in canonical base64, or the stand-in of a text that
    /// crossed in parts.
    pub sealed: &'t str,
    /// How many bytes the sealed text spells.
    pub sealed_bytes: u32,
}

impl<'t> ContainerKekKeyring<'t> {
    /// `normalizeContainerKekKeyring`: the keyring `value` holds. `text`
    /// says how its `sealed` text crossed.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a keyring requires,
    /// in the order the TypeScript checks them. A nonce of another length
    /// is a plain error, as the TypeScript's is.
    pub fn normalize(value: JsValue<'t>, text: SealedText) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "containerId",
                "containerKeyEpochId",
                "iv",
                "sealed",
                "sealingSuite",
                "version",
            ],
            KEYRING,
        )?;
        if read_positive_integer(record, "version", KEYRING)?.partial_cmp(&1.0)
            != Some(core::cmp::Ordering::Equal)
        {
            return invalid_shape(KEYRING, " version is unsupported");
        }
        if read_string(record, "sealingSuite", KEYRING)? != CONTAINER_KEK_KEYRING_SEAL_SUITE {
            return invalid_shape(KEYRING, " sealing suite is unsupported");
        }
        let container_id = read_string(record, "containerId", KEYRING)?;
        let key_epoch_id = read_string(record, "containerKeyEpochId", KEYRING)?;
        let iv = read_string(record, "iv", KEYRING)?;
        let sealed = read_string(record, "sealed", KEYRING)?;
        let Some(container_key_epoch_id) = key_epoch_id
            .well_formed()
            .filter(|id| is_container_kek_material_id(id))
        else {
            return invalid_shape(KEYRING, " sealing epoch id must commit to key material");
        };
        if canonical_base64_text(iv, "container KEK keyring.iv")? != AES_GCM_IV_BYTES {
            return refuse_error("Container KEK keyring IV must be 12 bytes");
        }
        let measure = match text {
            SealedText::Whole => SealedMeasure::of(sealed),
            SealedText::InParts(measure) => measure,
        };
        let sealed_bytes = canonical_base64(measure, "container KEK keyring.sealed")?;
        // A keyring holds at least one earlier key and at most one for each
        // key epoch before the last.
        let entry = as_count(SEALED_CONTAINER_KEK_KEYRING_ENTRY_BYTES);
        let whole_entries = sealed_bytes
            .checked_sub(keyring_bytes(0))
            .is_some_and(|body| {
                body >= entry
                    && body.is_multiple_of(entry)
                    && body / entry < MAX_CONTAINER_KEY_EPOCH
            });
        if !whole_entries {
            return invalid_shape(KEYRING, " sealed length is not a whole entry count");
        }
        Ok(Self {
            container_id,
            container_key_epoch_id,
            iv: iv.as_str(),
            sealed: sealed.as_str(),
            sealed_bytes,
        })
    }

    /// The keyring as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("version", 1_u32.into()),
            ("sealingSuite", CONTAINER_KEK_KEYRING_SEAL_SUITE.into()),
            ("containerId", self.container_id.into()),
            ("containerKeyEpochId", self.container_key_epoch_id.into()),
            ("iv", self.iv.into()),
            ("sealed", self.sealed.into()),
        ])
    }

    /// Refuses a keyring the serializer refuses: one of a container whose
    /// id is not well-formed Unicode.
    ///
    /// # Errors
    ///
    /// The serializer's refusal.
    pub fn guard(&self) -> KeyingResult<()> {
        self.draft().guard("payload").map(|_| ())
    }
}

/// `computeContainerKekKeyringHash`: the hash of the keyring `keyring`
/// holds whole, framed under `tearleads.keying.container-kek-keyring`.
///
/// # Errors
///
/// As [`ContainerKekKeyring::normalize`], then the serializer's refusal of
/// an id that is not well-formed Unicode.
pub fn container_kek_keyring_hash(keyring: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    let keyring = ContainerKekKeyring::normalize(keyring, SealedText::Whole)?;
    domain_hash(KeyingHashDomain::ContainerKekKeyring, keyring.draft())
}

/// `assertSealedContainerKekKeyringLength`: the sealed text `sealed` holds,
/// or the one `text` measures, is as long as a keyring sealed at
/// `key_epoch` is. `None` is the `sealed` of a keyring that is no object. The text is measured in any spelling `atob` decodes, as
/// the TypeScript measures it: a caller normalizes a keyring before it
/// trusts one.
///
/// # Errors
///
/// A plain error for text that is no base64, with the message the
/// TypeScript's `atob` throws; then `invalid_shape` for an epoch no keyring
/// is sealed at, and for a sealed text of another length.
pub fn assert_sealed_container_kek_keyring_length(
    sealed: Option<JsValue<'_>>,
    key_epoch: f64,
    text: SealedText,
) -> KeyingResult<u32> {
    let Some(decoded) = sealed
        .and_then(|sealed| text.measure(sealed))
        .and_then(SealedMeasure::decoded_bytes)
    else {
        return refuse_error("The string contains invalid characters.");
    };
    let expected = expected_sealed_container_kek_keyring_bytes(key_epoch)?;
    if decoded != expected {
        return invalid_shape(KEYRING, " sealed length does not match its key epoch");
    }
    Ok(expected)
}
