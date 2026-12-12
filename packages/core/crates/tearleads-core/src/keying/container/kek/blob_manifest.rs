//! A blob's access manifest: `blobAccessManifest.ts` of `@tearleads/crypto`.
//!
//! The manifest names what decides who may read a blob: its organization,
//! the bindings that attach it to documents, the manifests of those
//! documents, the manifests and key epochs of the containers they are
//! linked to, and the hash of the blob's content-key targets.

use crate::canonical::KeyingHashDomain;
use crate::encode_lower_hex;
use crate::keying::reader::{
    Field, SortKey, assert_exact_keys, hash_value, is_sha256_hex, normalize_unique_sorted_strings,
    read_version, string_value,
};
use crate::keying::{
    Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse,
};

const MANIFEST: &str = "blob access manifest";

/// A blob's access manifest as its normalizer returns it, each list in
/// canonical order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobAccessManifest<'t> {
    /// The blob.
    pub blob_id: JsString<'t>,
    /// The organization every document the blob is bound to is of.
    pub organization_id: JsString<'t>,
    /// The bindings that attach the blob to a document.
    pub active_binding_ids: Vec<JsString<'t>>,
    /// The link-set manifests of those documents.
    pub document_manifest_hashes: Vec<JsString<'t>>,
    /// The manifests of the containers the documents are linked to.
    pub linked_container_manifest_hashes: Vec<JsString<'t>>,
    /// The key epochs of those containers.
    pub linked_container_key_epoch_ids: Vec<JsString<'t>>,
    /// The hash of the blob's content-key targets, in hex.
    pub blob_key_target_hash: String,
}

/// A list of strings a manifest is made of.
#[derive(Debug)]
pub(super) enum Texts<'t> {
    /// The property of a manifest that holds the list.
    Property(JsValue<'t>),
    /// The items in hand; `None` is an item that is no string.
    Held(Vec<Option<JsString<'t>>>),
}

impl<'t> Texts<'t> {
    /// `uniqueSortedStrings`: `texts` once each, in canonical order.
    pub(super) fn held_set(texts: Vec<Option<JsString<'t>>>) -> Self {
        // An item that is no string is refused where the list is read.
        let Some(strings) = texts.iter().copied().collect::<Option<Vec<_>>>() else {
            return Self::Held(texts);
        };
        let mut order: Vec<(SortKey, usize)> = strings
            .iter()
            .map(|text| SortKey::from(*text))
            .zip(0..)
            .collect();
        crate::canonical::sort_stable(&mut order);
        order.dedup_by(|later, earlier| later.0 == earlier.0);
        Self::Held(
            order
                .into_iter()
                .map(|(_, index)| strings.get(index).copied())
                .collect(),
        )
    }
}

/// The hash of a blob's content-key targets, as a manifest is made with it.
#[derive(Debug)]
pub(super) enum TargetHash<'t> {
    /// The property of a manifest that holds the hash.
    Property(JsValue<'t>),
    /// The hash, taken here.
    Computed([u8; 32]),
}

/// What a manifest is made of, each value read as the manifest's property.
#[derive(Debug)]
pub(super) struct ManifestParts<'t> {
    pub(super) blob_id: JsValue<'t>,
    pub(super) organization_id: JsValue<'t>,
    pub(super) active_binding_ids: Texts<'t>,
    pub(super) document_manifest_hashes: Texts<'t>,
    pub(super) linked_container_manifest_hashes: Texts<'t>,
    pub(super) linked_container_key_epoch_ids: Texts<'t>,
    pub(super) blob_key_target_hash: TargetHash<'t>,
}

fn field(key: &str) -> Field<'_> {
    Field {
        label: MANIFEST,
        key,
    }
}

/// `normalizeUniqueSortedStrings(readStringArray(..))`: the strings of the
/// list `key`, none empty, in canonical order.
fn strings<'t>(texts: Texts<'t>, key: &str) -> KeyingResult<Vec<JsString<'t>>> {
    let field = field(key);
    let items = match texts {
        Texts::Held(items) => items,
        Texts::Property(value) => match value.as_array() {
            Some(items) => items.iter().map(JsValue::as_string).collect(),
            None => {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    format!("{field} must be an array"),
                );
            }
        },
    };
    let items = items
        .into_iter()
        .enumerate()
        .map(|(index, item)| match item {
            Some(text) if !text.is_empty() => Ok(text),
            _ => refuse(
                KeyingVerificationCode::InvalidShape,
                format!("{field}[{index}] must be a string"),
            ),
        })
        .collect::<KeyingResult<Vec<_>>>()?;
    normalize_unique_sorted_strings(items, &format!("{field}"))
}

/// `normalizeHashStringArray`: as [`strings`], each then held to be a hash.
fn hashes<'t>(texts: Texts<'t>, key: &str) -> KeyingResult<Vec<JsString<'t>>> {
    let values = strings(texts, key)?;
    let bad = values
        .iter()
        .position(|value| !value.well_formed().is_some_and(is_sha256_hex));
    match bad {
        None => Ok(values),
        Some(index) => refuse(
            KeyingVerificationCode::HashMismatch,
            format!(
                "{}[{index}] must be a 64-character lowercase hex hash",
                field(key)
            ),
        ),
    }
}

fn list<'t>(texts: &[JsString<'t>]) -> Draft<'t> {
    Draft::Array(texts.iter().map(|text| (*text).into()).collect())
}

impl<'t> BlobAccessManifest<'t> {
    /// The manifest `parts` make, each read in the order the TypeScript
    /// reads a manifest's properties after its version.
    pub(super) fn of(parts: ManifestParts<'t>) -> KeyingResult<Self> {
        Ok(Self {
            blob_id: string_value(parts.blob_id, field("blobId"))?,
            organization_id: string_value(parts.organization_id, field("organizationId"))?,
            active_binding_ids: strings(parts.active_binding_ids, "activeBindingIds")?,
            document_manifest_hashes: hashes(
                parts.document_manifest_hashes,
                "documentManifestHashes",
            )?,
            linked_container_manifest_hashes: hashes(
                parts.linked_container_manifest_hashes,
                "linkedContainerManifestHashes",
            )?,
            linked_container_key_epoch_ids: strings(
                parts.linked_container_key_epoch_ids,
                "linkedContainerKeyEpochIds",
            )?,
            blob_key_target_hash: match parts.blob_key_target_hash {
                TargetHash::Computed(digest) => encode_lower_hex(&digest),
                TargetHash::Property(value) => {
                    hash_value(value, field("blobKeyTargetHash"))?.to_owned()
                }
            },
        })
    }

    /// `normalizeBlobAccessManifest`: the manifest `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first property that is not what a manifest
    /// requires, in the order the TypeScript reads them: `invalid_domain`
    /// for another version, `invalid_shape` for a value of the wrong type,
    /// `duplicate_entry` for a list that holds one string twice, and
    /// `hash_mismatch` for a hash that is none.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "activeBindingIds",
                "blobId",
                "blobKeyTargetHash",
                "documentManifestHashes",
                "linkedContainerKeyEpochIds",
                "linkedContainerManifestHashes",
                "organizationId",
                "version",
            ],
            MANIFEST,
        )?;
        read_version(record, MANIFEST)?;
        let texts = |key| Texts::Property(record.get(key));
        Self::of(ManifestParts {
            blob_id: record.get("blobId"),
            organization_id: record.get("organizationId"),
            active_binding_ids: texts("activeBindingIds"),
            document_manifest_hashes: texts("documentManifestHashes"),
            linked_container_manifest_hashes: texts("linkedContainerManifestHashes"),
            linked_container_key_epoch_ids: texts("linkedContainerKeyEpochIds"),
            blob_key_target_hash: TargetHash::Property(record.get("blobKeyTargetHash")),
        })
    }

    /// The manifest as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("version", 1_u32.into()),
            ("blobId", self.blob_id.into()),
            ("organizationId", self.organization_id.into()),
            ("activeBindingIds", list(&self.active_binding_ids)),
            (
                "documentManifestHashes",
                list(&self.document_manifest_hashes),
            ),
            (
                "linkedContainerManifestHashes",
                list(&self.linked_container_manifest_hashes),
            ),
            (
                "linkedContainerKeyEpochIds",
                list(&self.linked_container_key_epoch_ids),
            ),
            (
                "blobKeyTargetHash",
                self.blob_key_target_hash.clone().into(),
            ),
        ])
    }

    /// The hash of the manifest, framed under
    /// `tearleads.keying.blob-access-manifest`.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of an id that is not well-formed Unicode.
    pub fn hash(&self) -> KeyingResult<[u8; 32]> {
        domain_hash(KeyingHashDomain::BlobAccessManifest, self.draft())
    }
}

/// `computeBlobAccessManifestHash`: the hash a blob's write header and its
/// content-key wraps name the blob's access manifest by.
///
/// # Errors
///
/// As [`BlobAccessManifest::normalize`], then as
/// [`BlobAccessManifest::hash`].
pub fn blob_access_manifest_hash(manifest: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    BlobAccessManifest::normalize(manifest)?.hash()
}
