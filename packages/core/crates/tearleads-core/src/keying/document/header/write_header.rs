//! A write header: what a writer signs beside each content record. This is
//! the normalizer, the hashes, and the signing bytes of `writeHeader.ts` of
//! `@tearleads/crypto`.

use crate::canonical::KeyingHashDomain;
use crate::encode_lower_hex;
use crate::keying::document::ContentRecordNonceDomain;
use crate::keying::enums::{
    ContentObjectKind, normalize_content_object_kind, normalize_content_record_encryption_suite,
};
use crate::keying::limits::MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS;
use crate::keying::reader::{
    assert_exact_keys, read_content_record_id, read_hash_array, read_hash_string,
    read_positive_integer, read_signed_at, read_string, read_version,
};
use crate::keying::signed_name::read_writer_device_id;
use crate::keying::{
    Draft, JsRecord, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_frame,
    domain_hash, refuse,
};

const LABEL: &str = "write header";

const SIGNED_KEYS: [&str; 18] = [
    "accessManifestHash",
    "dependencyManifestHashes",
    "ciphertextHash",
    "contentRecordId",
    "contentKeyEpoch",
    "encryptionSuite",
    "metadataHash",
    "nonceDomainHash",
    "objectId",
    "objectKind",
    "organizationId",
    "signedAt",
    "targetHash",
    "version",
    "writerDeviceId",
    "writerKeyFingerprint",
    "writerUserId",
    "signature",
];

/// `readWriteHeaderCitations`: the container manifests a header cites, sorted
/// and distinct.
///
/// A document write header cites the container manifests of its authorizing
/// paths, and a document's sync contract bounds those references. No valid
/// document header cites more, so one that does is refused before its hashes
/// are read: a header is stored and served with its update, and this is what
/// keeps its size bounded before authorization is checked. A blob header's
/// citations are bounded by its own request.
fn read_citations(value: JsValue<'_>, object_kind: ContentObjectKind) -> KeyingResult<Vec<&str>> {
    let most = usize::try_from(MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS).unwrap_or(usize::MAX);
    if object_kind == ContentObjectKind::Document
        && value.as_array().is_some_and(|cited| cited.len() > most)
    {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!(
                "write header dependencyManifestHashes may cite at most \
                 {MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS} container manifests"
            ),
        );
    }
    let hashes = read_hash_array(value, "write header dependencyManifestHashes")?;
    if hashes
        .windows(2)
        .any(|pair| matches!(pair, [left, right] if left >= right))
    {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "write header dependency hashes must be sorted and unique",
        );
    }
    Ok(hashes)
}

/// A write header as its normalizer returns it.
#[derive(Debug, Clone, PartialEq)]
pub struct WriteHeader<'t> {
    /// The container manifests the header cites: those of its authorizing
    /// paths, sorted.
    pub dependency_manifest_hashes: Vec<&'t str>,
    /// The organization the object belongs to.
    pub organization_id: JsString<'t>,
    /// Whether the object is a document or a blob.
    pub object_kind: ContentObjectKind,
    /// The object the record is written to.
    pub object_id: JsString<'t>,
    /// The access manifest the writer wrote under.
    pub access_manifest_hash: &'t str,
    /// The content key epoch the record is encrypted under.
    pub content_key_epoch: f64,
    /// The hash of the key targets that epoch was wrapped for.
    pub target_hash: &'t str,
    /// The suite the record is encrypted with.
    pub encryption_suite: &'static str,
    /// The record's id: a version 4 UUID in lowercase.
    pub content_record_id: String,
    /// The hash of the record's nonce domain.
    pub nonce_domain_hash: &'t str,
    /// The hash of the record's metadata.
    pub metadata_hash: &'t str,
    /// The hash of the record's ciphertext.
    pub ciphertext_hash: &'t str,
    /// The user who wrote the record.
    pub writer_user_id: JsString<'t>,
    /// The device that signed the header.
    pub writer_device_id: &'t str,
    /// The fingerprint of the key the header is signed under.
    pub writer_key_fingerprint: &'t str,
    /// When the header was signed.
    pub signed_at: &'t str,
    /// The text the header spells its signature in; `None` for a header that
    /// is not signed.
    pub signature: Option<JsString<'t>>,
}

impl<'t> WriteHeader<'t> {
    fn read(record: JsRecord<'t>) -> KeyingResult<Self> {
        let object_kind = normalize_content_object_kind(record.get("objectKind"), LABEL)?;
        read_version(record, LABEL)?;
        Ok(Self {
            dependency_manifest_hashes: read_citations(
                record.get("dependencyManifestHashes"),
                object_kind,
            )?,
            organization_id: read_string(record, "organizationId", LABEL)?,
            object_kind,
            object_id: read_string(record, "objectId", LABEL)?,
            access_manifest_hash: read_hash_string(record, "accessManifestHash", LABEL)?,
            content_key_epoch: read_positive_integer(record, "contentKeyEpoch", LABEL)?,
            target_hash: read_hash_string(record, "targetHash", LABEL)?,
            encryption_suite: normalize_content_record_encryption_suite(
                record.get("encryptionSuite"),
                LABEL,
            )?,
            content_record_id: read_content_record_id(record, "contentRecordId", LABEL)?,
            nonce_domain_hash: read_hash_string(record, "nonceDomainHash", LABEL)?,
            metadata_hash: read_hash_string(record, "metadataHash", LABEL)?,
            ciphertext_hash: read_hash_string(record, "ciphertextHash", LABEL)?,
            writer_user_id: read_string(record, "writerUserId", LABEL)?,
            writer_device_id: read_writer_device_id(record)?,
            writer_key_fingerprint: read_hash_string(record, "writerKeyFingerprint", LABEL)?,
            signed_at: read_signed_at(record, "signedAt", LABEL)?,
            signature: None,
        })
    }

    /// `normalizeUnsignedWriteHeader`: the header `value` holds, which is not
    /// signed.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a header requires, in
    /// the order the TypeScript reads them.
    pub fn normalize_unsigned(value: JsValue<'t>) -> KeyingResult<Self> {
        let unsigned = SIGNED_KEYS.split_last().map_or(&[][..], |(_, keys)| keys);
        Self::read(assert_exact_keys(value, unsigned, LABEL)?)
    }

    /// `normalizeWriteHeader`: the signed header `value` holds.
    ///
    /// # Errors
    ///
    /// As [`Self::normalize_unsigned`], then for a signature that is no
    /// string.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(value, &SIGNED_KEYS, LABEL)?;
        let mut header = Self::read(record)?;
        header.signature = Some(read_string(record, "signature", LABEL)?);
        Ok(header)
    }

    /// The header as the TypeScript hands it to the serializer, with its
    /// signature if `signed`.
    fn draft_of(&self, signed: bool) -> Draft<'t> {
        let mut entries: Vec<(&'static str, Draft<'t>)> = vec![
            ("version", 1_u32.into()),
            (
                "dependencyManifestHashes",
                self.dependency_manifest_hashes.clone().into(),
            ),
            ("organizationId", self.organization_id.into()),
            ("objectKind", self.object_kind.as_str().into()),
            ("objectId", self.object_id.into()),
            ("accessManifestHash", self.access_manifest_hash.into()),
            ("contentKeyEpoch", self.content_key_epoch.into()),
            ("targetHash", self.target_hash.into()),
            ("encryptionSuite", self.encryption_suite.into()),
            ("contentRecordId", self.content_record_id.clone().into()),
            ("nonceDomainHash", self.nonce_domain_hash.into()),
            ("metadataHash", self.metadata_hash.into()),
            ("ciphertextHash", self.ciphertext_hash.into()),
            ("writerUserId", self.writer_user_id.into()),
            ("writerDeviceId", self.writer_device_id.into()),
            ("writerKeyFingerprint", self.writer_key_fingerprint.into()),
            ("signedAt", self.signed_at.into()),
        ];
        if let (true, Some(signature)) = (signed, self.signature) {
            entries.push(("signature", signature.into()));
        }
        Draft::Object(
            entries
                .into_iter()
                .map(|(key, value)| (key.into(), value))
                .collect(),
        )
    }

    /// The header as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        self.draft_of(true)
    }

    /// The header without its signature, as the TypeScript hands it to the
    /// serializer.
    #[must_use]
    pub fn unsigned_draft(&self) -> Draft<'t> {
        self.draft_of(false)
    }

    /// `contentRecordNonceDomainFromHeader`: what the record's key and nonce
    /// are derived for.
    #[must_use]
    pub fn nonce_domain(&self) -> ContentRecordNonceDomain<'t> {
        ContentRecordNonceDomain {
            organization_id: self.organization_id,
            object_kind: self.object_kind,
            object_id: self.object_id,
            content_key_epoch: self.content_key_epoch,
            encryption_suite: self.encryption_suite,
            content_record_id: self.content_record_id.clone(),
        }
    }

    /// `assertWriteHeaderNonceDomainHash`: the header commits to the nonce
    /// domain its own fields name.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of an id that is not well-formed Unicode,
    /// then `hash_mismatch` for a header of another domain.
    pub fn assert_nonce_domain_hash(&self) -> KeyingResult<()> {
        let hash = domain_hash(
            KeyingHashDomain::ContentRecordNonceDomain,
            self.nonce_domain().draft(),
        )?;
        if encode_lower_hex(&hash) != self.nonce_domain_hash {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "write header nonce domain hash does not match derived content record domain",
            );
        }
        Ok(())
    }

    /// `writeHeaderSigningBytes`: the bytes a header's signature covers,
    /// which leave its signature out.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of an id that is not well-formed Unicode.
    pub fn signing_bytes(&self) -> KeyingResult<Vec<u8>> {
        domain_frame(KeyingHashDomain::WriteHeaderSigning, self.draft_of(false))
    }

    /// `computeWriteHeaderHash`: the hash of a signed header.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of a string that is not well-formed Unicode.
    pub fn hash(&self) -> KeyingResult<[u8; 32]> {
        domain_hash(KeyingHashDomain::WriteHeader, self.draft())
    }
}
