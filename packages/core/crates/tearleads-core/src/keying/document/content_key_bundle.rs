//! Document content-key bundles: what a signer says of one content-key epoch
//! of a document, and the bytes its signature covers.
//!
//! These are the normalizers and hashes of
//! `keying/documentContentKey/documentContentKeyBundle.ts` in
//! `@tearleads/crypto`.

use super::js::{integer_within, labeled};
use crate::canonical::KeyingHashDomain;
use crate::keying::limits::{
    MAX_DOCUMENT_CONTENT_KEY_EPOCH, MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
    MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
};
use crate::keying::reader::{
    assert_exact_keys, read_hash_array, read_hash_string, read_nullable_hash_string,
    read_positive_integer, read_signed_at, read_string, read_version,
};
use crate::keying::signed_name::read_bundle_signer_device_id;
use crate::keying::{
    Draft, JsRecord, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_frame,
    domain_hash, refuse,
};

pub(super) const BUNDLE: &str = "document content-key bundle";

const UNSIGNED_KEYS: [&str; 14] = [
    "authorizingManifestHashes",
    "contentKeyCommitment",
    "contentKeyEpoch",
    "documentId",
    "linkSetManifestHash",
    "openingContainerManifestHashes",
    "organizationId",
    "predecessorBridgeHash",
    "sealedKeyringHash",
    "signedAt",
    "signerDeviceId",
    "signerKeyFingerprint",
    "signerUserId",
    "version",
];

const SIGNED_KEYS: [&str; 15] = [
    "authorizingManifestHashes",
    "contentKeyCommitment",
    "contentKeyEpoch",
    "documentId",
    "linkSetManifestHash",
    "openingContainerManifestHashes",
    "organizationId",
    "predecessorBridgeHash",
    "sealedKeyringHash",
    "signature",
    "signedAt",
    "signerDeviceId",
    "signerKeyFingerprint",
    "signerUserId",
    "version",
];

/// A document content-key bundle as its normalizer returns it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentContentKeyBundle<'t> {
    /// The document whose content key the bundle is about.
    pub document_id: JsString<'t>,
    /// The organization the document belongs to.
    pub organization_id: JsString<'t>,
    /// The link-set manifest the bundle was signed under.
    pub link_set_manifest_hash: &'t str,
    /// The container manifests whose keys open the content key, in canonical
    /// order.
    pub opening_container_manifest_hashes: Vec<&'t str>,
    /// The container manifests that authorize the signer, in canonical order.
    pub authorizing_manifest_hashes: Vec<&'t str>,
    /// The content-key epoch: 1 to `MAX_DOCUMENT_CONTENT_KEY_EPOCH`.
    pub content_key_epoch: u32,
    /// The commitment to the epoch's content key.
    pub content_key_commitment: &'t str,
    /// The hash of the bridge from the epoch before, past epoch 1.
    pub predecessor_bridge_hash: Option<&'t str>,
    /// The hash of the keyring of earlier epochs, past epoch 1.
    pub sealed_keyring_hash: Option<&'t str>,
    /// The user who signed.
    pub signer_user_id: JsString<'t>,
    /// The device that signed.
    pub signer_device_id: &'t str,
    /// The fingerprint of the key that signed.
    pub signer_key_fingerprint: &'t str,
    /// When the bundle was signed.
    pub signed_at: &'t str,
    /// The text a signed bundle spells its signature in, which a normalizer
    /// does not decode. `None` for an unsigned bundle.
    pub signature: Option<JsString<'t>>,
}

/// `readCanonicalManifestHashList`: hashes that are distinct and in canonical
/// order, at least one and at most `max_length`. `label` names the list.
fn read_manifest_hash_list<'t>(
    value: JsValue<'t>,
    label: &str,
    max_length: u32,
    max_length_name: &str,
) -> KeyingResult<Vec<&'t str>> {
    let Some(items) = value.as_array() else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            [label, " must be an array"].concat(),
        );
    };
    if items.is_empty() {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            [label, " must include at least one manifest hash"].concat(),
        );
    }
    if u32::try_from(items.len()).map_or(true, |length| length > max_length) {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            [label, " exceeds ", max_length_name].concat(),
        );
    }
    let hashes = read_hash_array(value, label)?;
    // A hash is lowercase hexadecimal, which bytes order as UTF-16 does.
    let mut canonical = hashes.clone();
    crate::canonical::sort_stable(&mut canonical);
    canonical.dedup();
    if canonical.len() != hashes.len() {
        return refuse(
            KeyingVerificationCode::DuplicateEntry,
            [label, " contains a duplicate manifest hash"].concat(),
        );
    }
    if canonical != hashes {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            [label, " must be canonically sorted"].concat(),
        );
    }
    Ok(hashes)
}

/// `assertEpochArtifactBindings`: the epoch, which has a bridge and a keyring
/// exactly when it is past epoch 1.
fn read_epoch(
    content_key_epoch: f64,
    predecessor_bridge_hash: Option<&str>,
    sealed_keyring_hash: Option<&str>,
) -> KeyingResult<u32> {
    let Some(epoch) = integer_within(content_key_epoch, MAX_DOCUMENT_CONTENT_KEY_EPOCH) else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            labeled(
                BUNDLE,
                " contentKeyEpoch exceeds MAX_DOCUMENT_CONTENT_KEY_EPOCH",
            ),
        );
    };
    if epoch == 1 {
        if predecessor_bridge_hash.is_some() || sealed_keyring_hash.is_some() {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                labeled(
                    BUNDLE,
                    " at epoch 1 must not carry a predecessor bridge or sealed keyring",
                ),
            );
        }
    } else if predecessor_bridge_hash.is_none() || sealed_keyring_hash.is_none() {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            labeled(
                BUNDLE,
                " past epoch 1 requires both predecessorBridgeHash and sealedKeyringHash",
            ),
        );
    }
    Ok(epoch)
}

impl<'t> DocumentContentKeyBundle<'t> {
    /// The fields of an unsigned bundle, in the order the TypeScript reads
    /// them.
    fn read(record: JsRecord<'t>) -> KeyingResult<Self> {
        read_version(record, BUNDLE)?;
        let document_id = read_string(record, "documentId", BUNDLE)?;
        let organization_id = read_string(record, "organizationId", BUNDLE)?;
        let link_set_manifest_hash = read_hash_string(record, "linkSetManifestHash", BUNDLE)?;
        let opening_container_manifest_hashes = read_manifest_hash_list(
            record.get("openingContainerManifestHashes"),
            "document content-key bundle.openingContainerManifestHashes",
            MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
            "MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS",
        )?;
        let authorizing_manifest_hashes = read_manifest_hash_list(
            record.get("authorizingManifestHashes"),
            "document content-key bundle.authorizingManifestHashes",
            MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
            "MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS",
        )?;
        let content_key_epoch = read_positive_integer(record, "contentKeyEpoch", BUNDLE)?;
        let content_key_commitment = read_hash_string(record, "contentKeyCommitment", BUNDLE)?;
        let predecessor_bridge_hash =
            read_nullable_hash_string(record, "predecessorBridgeHash", BUNDLE)?;
        let sealed_keyring_hash = read_nullable_hash_string(record, "sealedKeyringHash", BUNDLE)?;
        let signer_user_id = read_string(record, "signerUserId", BUNDLE)?;
        let signer_device_id = read_bundle_signer_device_id(record)?;
        let signer_key_fingerprint = read_hash_string(record, "signerKeyFingerprint", BUNDLE)?;
        let signed_at = read_signed_at(record, "signedAt", BUNDLE)?;
        Ok(Self {
            document_id,
            organization_id,
            link_set_manifest_hash,
            opening_container_manifest_hashes,
            authorizing_manifest_hashes,
            content_key_epoch: read_epoch(
                content_key_epoch,
                predecessor_bridge_hash,
                sealed_keyring_hash,
            )?,
            content_key_commitment,
            predecessor_bridge_hash,
            sealed_keyring_hash,
            signer_user_id,
            signer_device_id,
            signer_key_fingerprint,
            signed_at,
            signature: None,
        })
    }

    /// `normalizeUnsignedDocumentContentKeyBundle`: the bundle `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a bundle requires, in
    /// the order the TypeScript reads them.
    pub fn normalize_unsigned(value: JsValue<'t>) -> KeyingResult<Self> {
        Self::read(assert_exact_keys(value, &UNSIGNED_KEYS, BUNDLE)?)
    }

    /// `normalizeSignedDocumentContentKeyBundle`: the bundle `value` holds,
    /// with the text of its signature.
    ///
    /// # Errors
    ///
    /// As [`normalize_unsigned`](Self::normalize_unsigned), then the refusal
    /// of a signature that is no string.
    pub fn normalize_signed(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(value, &SIGNED_KEYS, BUNDLE)?;
        let unsigned = Self::read(record)?;
        Ok(Self {
            signature: Some(read_string(record, "signature", BUNDLE)?),
            ..unsigned
        })
    }

    fn entries(&self) -> Vec<(&'static str, Draft<'t>)> {
        vec![
            ("version", 1_u32.into()),
            ("documentId", self.document_id.into()),
            ("organizationId", self.organization_id.into()),
            ("linkSetManifestHash", self.link_set_manifest_hash.into()),
            (
                "openingContainerManifestHashes",
                self.opening_container_manifest_hashes.clone().into(),
            ),
            (
                "authorizingManifestHashes",
                self.authorizing_manifest_hashes.clone().into(),
            ),
            ("contentKeyEpoch", self.content_key_epoch.into()),
            ("contentKeyCommitment", self.content_key_commitment.into()),
            ("predecessorBridgeHash", self.predecessor_bridge_hash.into()),
            ("sealedKeyringHash", self.sealed_keyring_hash.into()),
            ("signerUserId", self.signer_user_id.into()),
            ("signerDeviceId", self.signer_device_id.into()),
            ("signerKeyFingerprint", self.signer_key_fingerprint.into()),
            ("signedAt", self.signed_at.into()),
        ]
    }

    /// The bundle without its signature, as the TypeScript hands it to the
    /// serializer.
    #[must_use]
    pub fn unsigned_draft(&self) -> Draft<'t> {
        Draft::Object(
            self.entries()
                .into_iter()
                .map(|(key, value)| (key.into(), value))
                .collect(),
        )
    }

    /// The bundle as its normalizer returned it: with its signature if it has
    /// one.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        let signature = self
            .signature
            .map(|signature| ("signature", Draft::from(signature)));
        Draft::Object(
            self.entries()
                .into_iter()
                .chain(signature)
                .map(|(key, value)| (key.into(), value))
                .collect(),
        )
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

    /// The bytes the bundle's signature covers: the bundle without its
    /// signature, framed under
    /// `tearleads.keying.document-content-key-bundle-signing`.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of an id that is not well-formed Unicode.
    pub fn signing_bytes(&self) -> KeyingResult<Vec<u8>> {
        domain_frame(
            KeyingHashDomain::DocumentContentKeyBundleSigning,
            self.unsigned_draft(),
        )
    }

    /// The hash of a signed bundle, its signature included, framed under
    /// `tearleads.keying.document-content-key-bundle`.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of an id or a signature that is not
    /// well-formed Unicode.
    pub fn hash(&self) -> KeyingResult<[u8; 32]> {
        domain_hash(KeyingHashDomain::DocumentContentKeyBundle, self.draft())
    }
}

/// `computeDocumentContentKeyBundleHash`: the hash of the signed bundle
/// `bundle` holds.
///
/// # Errors
///
/// As [`DocumentContentKeyBundle::normalize_signed`], then as
/// [`DocumentContentKeyBundle::hash`].
pub fn document_content_key_bundle_hash(bundle: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    DocumentContentKeyBundle::normalize_signed(bundle)?.hash()
}
