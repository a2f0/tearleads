//! Document keying: write headers, document content-key bundles, and document
//! link sets. `DocumentKeyingService` answers from here.

pub mod access;
mod content_key_bridge;
mod content_key_bundle;
mod content_key_bundle_verification;
mod content_key_keyring;
pub mod header;
mod js;
pub mod peer_claim;
pub mod peer_spans;

pub use self::content_key_bridge::{
    BridgeBinding, DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
    DocumentContentKeyPredecessorBridge, check_bridge_binding,
    document_content_key_predecessor_bridge_hash,
};
pub use self::content_key_bundle::{DocumentContentKeyBundle, document_content_key_bundle_hash};
pub use self::content_key_bundle_verification::{
    DocumentContentKeyBundleInput, VerifiedDocumentContentKeyBundle, sealed_keyring_hash_mismatch,
    verify_document_content_key_bundle,
};
pub use self::content_key_keyring::{
    DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE, DocumentContentKeyKeyring,
    MAX_SEALED_KEYRING_PART_BYTES, SealedText, assert_sealed_keyring_length,
    check_keyring_entry_commitment, document_content_key_keyring_hash,
    expected_sealed_keyring_bytes, sealed_keyring_part_bytes,
};
pub use self::js::{Held, ValueSet};
pub use self::peer_claim::{
    DOCUMENT_PEER_CLAIM_VERSION, DOCUMENT_PEER_ID_HKDF_SALT, DocumentPeerClaimPayload,
    PEER_CLAIM_METADATA_KEY_PREFIX, SignedDocumentPeerClaim, classify_peer_claim_authority,
    derive_peer_claim_peer_id, encode_document_peer_claim_signing_frame,
    encode_signed_document_peer_claim, is_peer_claim_metadata_key,
    parse_signed_document_peer_claim, peer_claim_metadata_key, sign_document_peer_claim,
    verify_document_peer_claim,
};
pub use self::peer_spans::{
    CommittedDocumentPeer, DocumentPeerCounter, DocumentPeerFrontier, DocumentPeerOwner,
    DocumentPeerVerdict, DocumentPeerVerdictOutcome, DocumentUpdatePeers,
    ROOT_PEER_OWNER_DEVICE_ID, USER_RECOVERY_PEER_OWNER_DEVICE_ID, canonical_peer_owner_device_id,
    judge_document_peer_spans,
};
use super::enums::{
    ContentObjectKind, normalize_content_object_kind, normalize_content_record_encryption_suite,
};
use super::reader::{
    assert_exact_keys, read_content_record_id, read_positive_integer, read_string, read_version,
};
use super::{Draft, JsString, JsValue, KeyingResult, domain_hash};
use crate::canonical::KeyingHashDomain;

const NONCE_DOMAIN: &str = "content record nonce domain";

/// What one content record's key and nonce are derived for.
#[derive(Debug, Clone, PartialEq)]
pub struct ContentRecordNonceDomain<'t> {
    /// The organization the object belongs to.
    pub organization_id: JsString<'t>,
    /// Whether the object is a document or a blob.
    pub object_kind: ContentObjectKind,
    /// The object the record is written to.
    pub object_id: JsString<'t>,
    /// The content key epoch the record is encrypted under.
    pub content_key_epoch: f64,
    /// The suite the record is encrypted with.
    pub encryption_suite: &'static str,
    /// The record's id: a version 4 UUID in lowercase.
    pub content_record_id: String,
}

impl<'t> ContentRecordNonceDomain<'t> {
    /// `normalizeContentRecordNonceDomain`: the domain `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what the domain requires,
    /// in the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "contentKeyEpoch",
                "contentRecordId",
                "encryptionSuite",
                "objectId",
                "objectKind",
                "organizationId",
                "version",
            ],
            NONCE_DOMAIN,
        )?;
        read_version(record, NONCE_DOMAIN)?;
        Ok(Self {
            organization_id: read_string(record, "organizationId", NONCE_DOMAIN)?,
            object_kind: normalize_content_object_kind(record.get("objectKind"), NONCE_DOMAIN)?,
            object_id: read_string(record, "objectId", NONCE_DOMAIN)?,
            content_key_epoch: read_positive_integer(record, "contentKeyEpoch", NONCE_DOMAIN)?,
            encryption_suite: normalize_content_record_encryption_suite(
                record.get("encryptionSuite"),
                NONCE_DOMAIN,
            )?,
            content_record_id: read_content_record_id(record, "contentRecordId", NONCE_DOMAIN)?,
        })
    }

    /// The domain as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'_> {
        Draft::object([
            ("version", 1_u32.into()),
            ("organizationId", self.organization_id.into()),
            ("objectKind", self.object_kind.as_str().into()),
            ("objectId", self.object_id.into()),
            ("contentKeyEpoch", self.content_key_epoch.into()),
            ("encryptionSuite", self.encryption_suite.into()),
            ("contentRecordId", self.content_record_id.as_str().into()),
        ])
    }
}

/// `computeContentRecordNonceDomainHash`: the hash a write header commits to
/// as its `nonceDomainHash`.
///
/// # Errors
///
/// As [`ContentRecordNonceDomain::normalize`], then the serializer's refusal
/// of an id that is not well-formed Unicode.
pub fn content_record_nonce_domain_hash(domain: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    domain_hash(
        KeyingHashDomain::ContentRecordNonceDomain,
        ContentRecordNonceDomain::normalize(domain)?.draft(),
    )
}

#[cfg(test)]
mod content_key_tests;
#[cfg(test)]
mod peer_spans_tests;
#[cfg(test)]
mod tests;
