//! Document content-key predecessor bridges: an epoch's content key wrapped
//! under the next epoch's.
//!
//! These are the normalizer, the hash, and the epoch and commitment checks of
//! `keying/documentContentKey/documentContentKeyPredecessor.ts` in
//! `@tearleads/crypto`. A bridge is read and never unwrapped here.

use super::content_key_keyring::{AES_GCM_IV_BYTES, canonical_base64_bytes};
use super::js::{integer_within, labeled, number_or_nan, same_number, strictly_equal};
use crate::canonical::KeyingHashDomain;
use crate::keying::limits::MAX_DOCUMENT_CONTENT_KEY_EPOCH;
use crate::keying::reader::{
    assert_exact_keys, read_hash_string, read_positive_integer, read_string,
};
use crate::keying::{
    Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse,
};

const BRIDGE: &str = "document content-key predecessor bridge";

/// `DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE`: the one suite a bridge
/// wraps under.
pub const DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE: &str =
    "tearleads.document.content-key-wrap.aes-256-gcm-predecessor-dek";

/// A wrapped AES-256 key: the key and its AES-GCM tag.
const WRAPPED_KEY_BYTES: usize = 48;

/// A document content-key predecessor bridge as its normalizer returns it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentContentKeyPredecessorBridge<'t> {
    /// The document whose content keys the bridge connects.
    pub document_id: JsString<'t>,
    /// The epoch whose key is wrapped: one before the successor.
    pub predecessor_epoch: u32,
    /// The commitment to the wrapped key.
    pub predecessor_commitment: &'t str,
    /// The epoch whose key wraps: 2 to `MAX_DOCUMENT_CONTENT_KEY_EPOCH`.
    pub successor_epoch: u32,
    /// The commitment to the wrapping key.
    pub successor_commitment: &'t str,
    /// The nonce, in canonical base64.
    pub iv: &'t str,
    /// The wrapped key, in canonical base64.
    pub wrapped_key: &'t str,
}

fn invalid_shape<T>(message: String) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::InvalidShape, message)
}

/// `assertBridgeEpochsAndCommitments`: the successor epoch, of a bridge that
/// connects consecutive epochs of one document under distinct commitments.
fn bridge_successor_epoch(
    document_id_is_empty: bool,
    predecessor_epoch: f64,
    successor_epoch: f64,
    same_commitment: bool,
) -> KeyingResult<u32> {
    if document_id_is_empty {
        return invalid_shape(labeled(BRIDGE, " documentId must not be empty"));
    }
    // An epoch that is no integer is compared as the number it is: the
    // TypeScript asks only that the two be one apart and within the range.
    let within = successor_epoch >= 2.0
        && successor_epoch <= f64::from(MAX_DOCUMENT_CONTENT_KEY_EPOCH)
        && same_number(predecessor_epoch, successor_epoch - 1.0);
    if !within {
        return invalid_shape(labeled(
            BRIDGE,
            " must connect consecutive epochs within [1, MAX_DOCUMENT_CONTENT_KEY_EPOCH]",
        ));
    }
    if same_commitment {
        return refuse(
            KeyingVerificationCode::KeyEpochReuse,
            labeled(BRIDGE, " must connect distinct epoch commitments"),
        );
    }
    // A fraction of an epoch is within the range and is no epoch a bridge
    // has: a normalizer has read an integer before it asks.
    Ok(integer_within(successor_epoch, MAX_DOCUMENT_CONTENT_KEY_EPOCH).unwrap_or_default())
}

/// What a bridge about to be created binds, as its creator gave it.
#[derive(Debug, Clone, Copy)]
pub struct BridgeBinding<'t> {
    /// The document, as a string.
    pub document_id: JsValue<'t>,
    /// The epoch whose key is wrapped, as a number.
    pub predecessor_epoch: JsValue<'t>,
    /// The commitment to the wrapped key.
    pub predecessor_commitment: JsValue<'t>,
    /// The epoch whose key wraps, as a number.
    pub successor_epoch: JsValue<'t>,
    /// The commitment to the wrapping key.
    pub successor_commitment: JsValue<'t>,
}

/// The epoch and commitment checks of
/// `createDocumentContentKeyPredecessorBridge`. That each key matches its
/// commitment is checked where the keys are, in `@tearleads/crypto`.
///
/// # Errors
///
/// `invalid_shape` for an empty document id or epochs that are not
/// consecutive and within range, then `key_epoch_reuse` for one commitment
/// given twice.
pub fn check_bridge_binding(binding: &BridgeBinding<'_>) -> KeyingResult<()> {
    bridge_successor_epoch(
        binding.document_id.well_formed_str() == Some(""),
        number_or_nan(binding.predecessor_epoch),
        number_or_nan(binding.successor_epoch),
        strictly_equal(binding.predecessor_commitment, binding.successor_commitment),
    )?;
    Ok(())
}

impl<'t> DocumentContentKeyPredecessorBridge<'t> {
    /// `normalizeDocumentContentKeyPredecessorBridge`: the bridge `value`
    /// holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a bridge requires, in
    /// the order the TypeScript checks them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "documentId",
                "iv",
                "predecessorCommitment",
                "predecessorEpoch",
                "successorCommitment",
                "successorEpoch",
                "version",
                "wrappedKey",
                "wrappingSuite",
            ],
            BRIDGE,
        )?;
        let version = read_positive_integer(record, "version", BRIDGE)?;
        if !same_number(version, 1.0) {
            return invalid_shape(labeled(BRIDGE, " version is unsupported"));
        }
        let wrapping_suite = read_string(record, "wrappingSuite", BRIDGE)?;
        if wrapping_suite != DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE {
            return invalid_shape(labeled(BRIDGE, " wrapping suite is unsupported"));
        }
        let document_id = read_string(record, "documentId", BRIDGE)?;
        let predecessor_epoch = read_positive_integer(record, "predecessorEpoch", BRIDGE)?;
        let predecessor_commitment = read_hash_string(record, "predecessorCommitment", BRIDGE)?;
        let successor_epoch = read_positive_integer(record, "successorEpoch", BRIDGE)?;
        let successor_commitment = read_hash_string(record, "successorCommitment", BRIDGE)?;
        let iv = read_string(record, "iv", BRIDGE)?;
        let wrapped_key = read_string(record, "wrappedKey", BRIDGE)?;
        let successor_epoch = bridge_successor_epoch(
            document_id.is_empty(),
            predecessor_epoch,
            successor_epoch,
            predecessor_commitment == successor_commitment,
        )?;
        let Some(iv_bytes) = canonical_base64_bytes(iv) else {
            return invalid_shape(labeled(BRIDGE, ".iv must use canonical base64"));
        };
        if iv_bytes.len() != AES_GCM_IV_BYTES {
            return invalid_shape(labeled(BRIDGE, " IV must be 12 bytes"));
        }
        let Some(wrapped_key_bytes) = canonical_base64_bytes(wrapped_key) else {
            return invalid_shape(labeled(BRIDGE, ".wrappedKey must use canonical base64"));
        };
        if wrapped_key_bytes.len() != WRAPPED_KEY_BYTES {
            return invalid_shape(labeled(BRIDGE, " ciphertext must be 48 bytes"));
        }
        Ok(Self {
            document_id,
            predecessor_epoch: successor_epoch.saturating_sub(1),
            predecessor_commitment,
            successor_epoch,
            successor_commitment,
            iv: iv.as_str(),
            wrapped_key: wrapped_key.as_str(),
        })
    }

    /// The bridge as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("version", 1_u32.into()),
            (
                "wrappingSuite",
                DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE.into(),
            ),
            ("documentId", self.document_id.into()),
            ("predecessorEpoch", self.predecessor_epoch.into()),
            ("predecessorCommitment", self.predecessor_commitment.into()),
            ("successorEpoch", self.successor_epoch.into()),
            ("successorCommitment", self.successor_commitment.into()),
            ("iv", self.iv.into()),
            ("wrappedKey", self.wrapped_key.into()),
        ])
    }

    /// Refuses a value the serializer refuses: one with an id that is not
    /// well-formed Unicode.
    ///
    /// # Errors
    ///
    /// The serializer's refusal.
    pub fn guard(&self) -> KeyingResult<()> {
        self.draft().guard("payload").map(|_| ())
    }

    /// The hash of the bridge, framed under
    /// `tearleads.keying.document-content-key-predecessor-bridge`.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of an id that is not well-formed Unicode.
    pub fn hash(&self) -> KeyingResult<[u8; 32]> {
        domain_hash(
            KeyingHashDomain::DocumentContentKeyPredecessorBridge,
            self.draft(),
        )
    }
}

/// `computeDocumentContentKeyPredecessorBridgeHash`: the hash of the bridge
/// `bridge` holds.
///
/// # Errors
///
/// As [`DocumentContentKeyPredecessorBridge::normalize`], then as
/// [`DocumentContentKeyPredecessorBridge::hash`].
pub fn document_content_key_predecessor_bridge_hash(bridge: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    DocumentContentKeyPredecessorBridge::normalize(bridge)?.hash()
}
