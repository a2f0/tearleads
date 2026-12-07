//! Sealed document content-key keyrings: the content keys of a document's
//! earlier epochs, sealed under its current one.
//!
//! These are the normalizer, the hash, and the length checks of
//! `keying/documentContentKey/documentContentKeyKeyring.ts` in
//! `@tearleads/crypto`. A keyring is read and never opened here: opening one
//! takes the content key, which stays in `@tearleads/crypto`.

use super::js::{integer_within, labeled, same_number, strictly_equal};
use crate::canonical::KeyingHashDomain;
use crate::keying::base64::decode_canonical_base64;
use crate::keying::limits::{
    MAX_DOCUMENT_CONTENT_KEY_EPOCH, SEALED_DOCUMENT_CONTENT_KEY_KEYRING_AEAD_OVERHEAD_BYTES,
    SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES,
    SEALED_DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES,
};
use crate::keying::reader::{
    assert_exact_keys, read_hash_string, read_positive_integer, read_string,
};
use crate::keying::{
    Draft, JsString, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, domain_hash,
    refuse,
};

const KEYRING: &str = "document content-key keyring";

/// `DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE`: the one suite a keyring is
/// sealed under.
pub const DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE: &str =
    "tearleads.document.content-key-keyring.aes-256-gcm-current-dek";

/// The length of an AES-GCM nonce.
pub(super) const AES_GCM_IV_BYTES: usize = 12;

/// The longest part of a sealed text one request measures, in bytes: 64 KiB
/// of UTF-16 code units, whatever they are. A keyring sealed at the last
/// epoch spells 4 MiB in base64, more than a keying request carries, so
/// `@tearleads/crypto` sends a long sealed text in parts no longer than this.
pub const MAX_SEALED_KEYRING_PART_BYTES: usize = 196_608;

/// How a keyring's `sealed` text reached the core.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealedText {
    /// In the keyring, as its `sealed` property.
    Whole,
    /// In parts, each measured by [`sealed_keyring_part_bytes`]: the keyring
    /// holds a stand-in, and this is what the parts came to.
    InParts {
        /// Whether every part was canonical base64 and none but the last
        /// was padded, so that the text is canonical base64.
        canonical: bool,
        /// The bytes the parts spell together.
        decoded_bytes: u64,
    },
    /// In parts that are not measured yet. Nothing is asked of the text, so
    /// an answer reached with it is no acceptance: it says only what is
    /// refused whatever the text is, and which signatures to check before
    /// the text is worth measuring.
    Unmeasured,
}

/// A sealed document content-key keyring as its normalizer returns it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentContentKeyKeyring<'t> {
    /// The document whose earlier content keys are sealed.
    pub document_id: JsString<'t>,
    /// The epoch whose content key seals them: 2 to
    /// `MAX_DOCUMENT_CONTENT_KEY_EPOCH`.
    pub content_key_epoch: u32,
    /// The commitment to that epoch's content key.
    pub content_key_commitment: &'t str,
    /// The nonce, in canonical base64.
    pub iv: &'t str,
    /// The sealed keys, in canonical base64. `None` when the text crossed
    /// in parts.
    pub sealed: Option<&'t str>,
}

fn invalid_shape<T>(message: String) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::InvalidShape, message)
}

fn sealed_length_mismatch() -> KeyingRefusal {
    KeyingRefusal::verification(
        KeyingVerificationCode::InvalidShape,
        labeled(KEYRING, " sealed length does not match its contentKeyEpoch"),
    )
}

fn sealed_not_canonical() -> KeyingRefusal {
    KeyingRefusal::verification(
        KeyingVerificationCode::InvalidShape,
        labeled(KEYRING, ".sealed must use canonical base64"),
    )
}

/// The bytes `text` spells, if it is a string in canonical base64.
pub(super) fn canonical_base64_bytes(text: JsString<'_>) -> Option<Vec<u8>> {
    text.well_formed().and_then(decode_canonical_base64)
}

/// `assertKeyringEpoch`: `content_key_epoch` as an epoch a keyring may be
/// sealed at.
fn keyring_epoch(content_key_epoch: f64) -> KeyingResult<u32> {
    match integer_within(content_key_epoch, MAX_DOCUMENT_CONTENT_KEY_EPOCH) {
        Some(epoch) if epoch >= 2 => Ok(epoch),
        _ => invalid_shape(labeled(
            KEYRING,
            " contentKeyEpoch must be an integer in [2, MAX_DOCUMENT_CONTENT_KEY_EPOCH]",
        )),
    }
}

/// `expectedSealedDocumentContentKeyKeyringBytes`: the length of a keyring
/// sealed at `content_key_epoch`, which holds one entry for each epoch before.
///
/// # Errors
///
/// `invalid_shape` unless the epoch is an integer from 2 to
/// `MAX_DOCUMENT_CONTENT_KEY_EPOCH`.
pub fn expected_sealed_keyring_bytes(content_key_epoch: f64) -> KeyingResult<usize> {
    let epoch = keyring_epoch(content_key_epoch)?;
    let entries = usize::try_from(epoch - 1).unwrap_or(usize::MAX);
    Ok(SEALED_DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES
        .saturating_add(entries.saturating_mul(SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES))
        .saturating_add(SEALED_DOCUMENT_CONTENT_KEY_KEYRING_AEAD_OVERHEAD_BYTES))
}

/// The bytes a sealed text spells, however it crossed, or `None` for one
/// that is not measured yet. `Err` is the refusal of a text that is not
/// canonical base64.
fn sealed_bytes(sealed: JsValue<'_>, text: SealedText) -> KeyingResult<Option<u64>> {
    let decoded = match text {
        SealedText::Whole => sealed
            .well_formed_str()
            .and_then(decode_canonical_base64)
            .and_then(|bytes| u64::try_from(bytes.len()).ok()),
        SealedText::InParts {
            canonical,
            decoded_bytes,
        } => canonical.then_some(decoded_bytes),
        SealedText::Unmeasured => return Ok(None),
    };
    decoded.map(Some).ok_or_else(sealed_not_canonical)
}

/// Whether a sealed text of `decoded_bytes` has the expected length. One
/// that is not measured yet is not held to any.
fn has_length(decoded_bytes: Option<u64>, expected_bytes: usize) -> bool {
    decoded_bytes.is_none_or(|decoded| {
        u64::try_from(expected_bytes).is_ok_and(|expected| expected == decoded)
    })
}

/// The bytes one part of a sealed text spells: `text` is a part cut at a
/// multiple of four characters, and `last` says no part follows it. `None`
/// unless the part is canonical base64 and, when another follows, unpadded.
/// A text is canonical base64 exactly when each of its parts answers here,
/// and spells the sum of what they answer.
#[must_use]
pub fn sealed_keyring_part_bytes(text: &str, last: bool) -> Option<u32> {
    let bytes = decode_canonical_base64(text)?;
    // Unpadded, four characters spell three bytes.
    if !last && bytes.len().checked_mul(4) != text.len().checked_mul(3) {
        return None;
    }
    u32::try_from(bytes.len()).ok()
}

impl<'t> DocumentContentKeyKeyring<'t> {
    /// `normalizeDocumentContentKeyKeyring`: the keyring `value` holds.
    /// `text` says how its `sealed` text crossed.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a keyring requires, in
    /// the order the TypeScript checks them.
    pub fn normalize(value: JsValue<'t>, text: SealedText) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "contentKeyCommitment",
                "contentKeyEpoch",
                "documentId",
                "iv",
                "sealed",
                "sealingSuite",
                "version",
            ],
            KEYRING,
        )?;
        let version = read_positive_integer(record, "version", KEYRING)?;
        if !same_number(version, 1.0) {
            return invalid_shape(labeled(KEYRING, " version is unsupported"));
        }
        let sealing_suite = read_string(record, "sealingSuite", KEYRING)?;
        if sealing_suite != DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE {
            return invalid_shape(labeled(KEYRING, " sealing suite is unsupported"));
        }
        let document_id = read_string(record, "documentId", KEYRING)?;
        let content_key_epoch = read_positive_integer(record, "contentKeyEpoch", KEYRING)?;
        let content_key_commitment = read_hash_string(record, "contentKeyCommitment", KEYRING)?;
        let iv = read_string(record, "iv", KEYRING)?;
        read_string(record, "sealed", KEYRING)?;
        let epoch = keyring_epoch(content_key_epoch)?;
        let Some(iv_bytes) = canonical_base64_bytes(iv) else {
            return invalid_shape(labeled(KEYRING, ".iv must use canonical base64"));
        };
        if iv_bytes.len() != AES_GCM_IV_BYTES {
            return invalid_shape(labeled(KEYRING, " IV must be 12 bytes"));
        }
        let decoded_bytes = sealed_bytes(record.get("sealed"), text)?;
        if !has_length(
            decoded_bytes,
            expected_sealed_keyring_bytes(content_key_epoch)?,
        ) {
            return Err(sealed_length_mismatch());
        }
        Ok(Self {
            document_id,
            content_key_epoch: epoch,
            content_key_commitment,
            iv: iv.as_str(),
            sealed: match text {
                SealedText::Whole => record.get("sealed").well_formed_str(),
                SealedText::InParts { .. } | SealedText::Unmeasured => None,
            },
        })
    }

    fn draft_with(&self, sealed: &'t str) -> Draft<'t> {
        Draft::object([
            ("version", 1_u32.into()),
            (
                "sealingSuite",
                DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE.into(),
            ),
            ("documentId", self.document_id.into()),
            ("contentKeyEpoch", self.content_key_epoch.into()),
            ("contentKeyCommitment", self.content_key_commitment.into()),
            ("iv", self.iv.into()),
            ("sealed", sealed.into()),
        ])
    }

    /// The keyring as the TypeScript hands it to the serializer, or `None`
    /// when its sealed text crossed in parts and is not here to write.
    #[must_use]
    pub fn draft(&self) -> Option<Draft<'t>> {
        self.sealed.map(|sealed| self.draft_with(sealed))
    }

    /// Refuses a keyring the serializer refuses, whether or not its sealed
    /// text is here: one whose id is not well-formed Unicode.
    ///
    /// # Errors
    ///
    /// The serializer's refusal.
    pub fn guard(&self) -> KeyingResult<()> {
        self.draft_with(self.sealed.unwrap_or_default())
            .guard("payload")
            .map(|_| ())
    }

    /// The hash of the keyring, framed under
    /// `tearleads.keying.document-content-key-keyring`, or `None` when its
    /// sealed text crossed in parts: its holder hashes it in pieces.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of an id that is not well-formed Unicode.
    pub fn hash(&self) -> KeyingResult<Option<[u8; 32]>> {
        self.draft()
            .map(|draft| domain_hash(KeyingHashDomain::DocumentContentKeyKeyring, draft))
            .transpose()
    }
}

/// `computeDocumentContentKeyKeyringHash`: the hash of the keyring `keyring`
/// holds whole.
///
/// # Errors
///
/// As [`DocumentContentKeyKeyring::normalize`], then the serializer's refusal
/// of an id that is not well-formed Unicode.
pub fn document_content_key_keyring_hash(keyring: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    let keyring = DocumentContentKeyKeyring::normalize(keyring, SealedText::Whole)?;
    match keyring.draft() {
        Some(draft) => domain_hash(KeyingHashDomain::DocumentContentKeyKeyring, draft),
        // A keyring read whole has its sealed text.
        None => Err(sealed_not_canonical()),
    }
}

/// `assertSealedDocumentContentKeyKeyringLength`: `keyring`, an object with
/// a keyring's `sealed` and `contentKeyEpoch`, is sealed at
/// `content_key_epoch` and is as long as that epoch says.
///
/// # Errors
///
/// `invalid_shape` for a sealed text that is not canonical base64, an epoch
/// that is not the keyring's, an epoch no keyring is sealed at, or a sealed
/// text of another length, in that order.
pub fn assert_sealed_keyring_length(
    keyring: JsValue<'_>,
    content_key_epoch: f64,
    text: SealedText,
) -> KeyingResult<()> {
    // A value that is no object has no sealed text to read.
    let Some(record) = keyring.as_record() else {
        return Err(sealed_not_canonical());
    };
    let decoded_bytes = sealed_bytes(record.get("sealed"), text)?;
    let same_epoch = record
        .get("contentKeyEpoch")
        .as_number()
        .is_some_and(|epoch| same_number(epoch, content_key_epoch));
    if !same_epoch
        || !has_length(
            decoded_bytes,
            expected_sealed_keyring_bytes(content_key_epoch)?,
        )
    {
        return Err(sealed_length_mismatch());
    }
    Ok(())
}

/// The commitment check of `verifyDocumentContentKeyKeyringEntry`:
/// `content_key_commitment` is a recovered entry's commitment,
/// `expected_commitment` the one its epoch is held to, and `epoch_text` how
/// JavaScript prints the entry's epoch. That the entry's key matches the
/// commitment is checked where the key is, in `@tearleads/crypto`.
///
/// # Errors
///
/// `hash_mismatch` unless the two commitments are the same string.
pub fn check_keyring_entry_commitment(
    content_key_commitment: JsValue<'_>,
    expected_commitment: JsValue<'_>,
    epoch_text: JsValue<'_>,
) -> KeyingResult<()> {
    if !strictly_equal(content_key_commitment, expected_commitment) {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            [
                KEYRING,
                " entry for epoch ",
                epoch_text.as_string().map_or("", JsString::as_str),
                " does not match expected epoch commitment",
            ]
            .concat(),
        );
    }
    Ok(())
}
