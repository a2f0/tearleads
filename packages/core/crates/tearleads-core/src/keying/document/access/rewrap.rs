//! The attachment key updates a link-set event carries:
//! `documentBlobRewraps.ts` of `@tearleads/crypto`. The complete encrypted
//! attachment key update is covered by the link signature.

use crate::canonical::CanonicalJson;
use crate::keying::document::js::{Held, ValueSet, is_string};
use crate::keying::reader::{
    assert_exact_keys, read_hash_string, read_positive_integer, read_string,
};
use crate::keying::{
    Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, normalize_canonical_json_value,
    refuse,
};

const TARGET: &str = "document blob rewrap target";
const REWRAP: &str = "document blob rewrap";

/// One container an attachment's content key is wrapped for again.
#[derive(Debug, Clone, PartialEq)]
pub struct BlobRewrapTarget<'t> {
    /// The attachment binding the key is wrapped under.
    pub binding_id: JsString<'t>,
    /// The document the attachment is bound to.
    pub document_id: JsString<'t>,
    /// The container.
    pub container_id: JsString<'t>,
    /// The container's manifest.
    pub container_manifest_hash: &'t str,
    /// The container key epoch the key is wrapped under.
    pub container_key_epoch_id: JsString<'t>,
    /// That epoch's number.
    pub container_key_epoch: f64,
    /// The wrapped key.
    pub wrapped_key: JsString<'t>,
    /// What the wrapping says of itself.
    pub wrapping_metadata: CanonicalJson<'t>,
}

impl<'t> BlobRewrapTarget<'t> {
    fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let target = assert_exact_keys(
            value,
            &[
                "bindingId",
                "documentId",
                "containerId",
                "containerManifestHash",
                "containerKeyEpochId",
                "containerKeyEpoch",
                "wrappedKey",
                "wrappingMetadata",
            ],
            TARGET,
        )?;
        let metadata = target.get("wrappingMetadata");
        if metadata.as_record().is_none() {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "document blob rewrap target metadata must be an object",
            );
        }
        Ok(Self {
            binding_id: read_string(target, "bindingId", TARGET)?,
            document_id: read_string(target, "documentId", TARGET)?,
            container_id: read_string(target, "containerId", TARGET)?,
            container_manifest_hash: read_hash_string(target, "containerManifestHash", TARGET)?,
            container_key_epoch_id: read_string(target, "containerKeyEpochId", TARGET)?,
            container_key_epoch: read_positive_integer(target, "containerKeyEpoch", TARGET)?,
            wrapped_key: read_string(target, "wrappedKey", TARGET)?,
            wrapping_metadata: normalize_canonical_json_value(
                metadata,
                "document blob rewrap target metadata",
            )?,
        })
    }

    fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("bindingId", self.binding_id.into()),
            ("documentId", self.document_id.into()),
            ("containerId", self.container_id.into()),
            ("containerManifestHash", self.container_manifest_hash.into()),
            ("containerKeyEpochId", self.container_key_epoch_id.into()),
            ("containerKeyEpoch", self.container_key_epoch.into()),
            ("wrappedKey", self.wrapped_key.into()),
            ("wrappingMetadata", self.wrapping_metadata.clone().into()),
        ])
    }

    /// What two targets of one rewrap may not share.
    fn identity(&self) -> [JsString<'t>; 3] {
        [self.binding_id, self.document_id, self.container_id]
    }
}

/// Three strings two values may not share. A value with fewer is padded
/// with the empty string, which no reader returns: one comparison then
/// serves the targets of a rewrap, the blobs of a body, and the containers
/// a binding covers.
type Distinct<'t> = [JsString<'t>; 3];

fn distinct_order(left: &Distinct<'_>, right: &Distinct<'_>) -> core::cmp::Ordering {
    left.iter()
        .zip(right)
        .map(|(left, right)| left.canonical_cmp(*right))
        .find(|order| order.is_ne())
        .unwrap_or(core::cmp::Ordering::Equal)
}

/// Adds `item` to the distinct values `seen` holds in order; false if `seen`
/// held it.
fn insert_distinct<'t>(seen: &mut Vec<Distinct<'t>>, item: Distinct<'t>) -> bool {
    match seen.binary_search_by(|held| distinct_order(held, &item)) {
        Ok(_) => false,
        Err(index) => {
            seen.insert(index, item);
            true
        }
    }
}

/// One attachment whose content key a link-set event wraps again.
#[derive(Debug, Clone, PartialEq)]
pub struct DocumentBlobRewrap<'t> {
    /// The attachment.
    pub blob_id: JsString<'t>,
    /// The content key epoch that is wrapped.
    pub content_key_epoch: f64,
    /// The containers it is wrapped for.
    pub targets: Vec<BlobRewrapTarget<'t>>,
}

impl<'t> DocumentBlobRewrap<'t> {
    fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(value, &["blobId", "contentKeyEpoch", "targets"], REWRAP)?;
        let Some(items) = record.get("targets").as_array() else {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "document blob rewrap targets must be an array",
            );
        };
        let mut targets = Vec::with_capacity(items.len());
        let mut identities = Vec::with_capacity(items.len());
        for item in items.iter() {
            let target = BlobRewrapTarget::normalize(item)?;
            // The first target that repeats one before it is refused, before
            // any target after it is read.
            if !insert_distinct(&mut identities, target.identity()) {
                return refuse(
                    KeyingVerificationCode::DuplicateEntry,
                    "document blob rewrap repeats a target",
                );
            }
            targets.push(target);
        }
        Ok(Self {
            blob_id: read_string(record, "blobId", REWRAP)?,
            content_key_epoch: read_positive_integer(record, "contentKeyEpoch", REWRAP)?,
            targets,
        })
    }

    fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("blobId", self.blob_id.into()),
            ("contentKeyEpoch", self.content_key_epoch.into()),
            (
                "targets",
                Draft::Array(self.targets.iter().map(BlobRewrapTarget::draft).collect()),
            ),
        ])
    }
}

/// `normalizeDocumentBlobRewraps`: the rewraps `value` holds.
///
/// # Errors
///
/// `invalid_shape` unless `value` is an array; then, for each rewrap in
/// order, its first refusal, or `duplicate_entry` if it repeats a blob.
pub fn normalize_document_blob_rewraps(
    value: JsValue<'_>,
) -> KeyingResult<Vec<DocumentBlobRewrap<'_>>> {
    let Some(items) = value.as_array() else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "document blob rewraps must be an array",
        );
    };
    let mut rewraps = Vec::with_capacity(items.len());
    let mut blobs = Vec::with_capacity(items.len());
    for item in items.iter() {
        let rewrap = DocumentBlobRewrap::normalize(item)?;
        if !insert_distinct(&mut blobs, [rewrap.blob_id, "".into(), "".into()]) {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "document blob rewrap repeats a blob",
            );
        }
        rewraps.push(rewrap);
    }
    Ok(rewraps)
}

/// The rewraps as the TypeScript hands them to the serializer.
#[must_use]
pub fn blob_rewraps_draft<'t>(rewraps: &[DocumentBlobRewrap<'t>]) -> Draft<'t> {
    Draft::Array(rewraps.iter().map(DocumentBlobRewrap::draft).collect())
}

/// `assertDocumentBlobRewrapScope`: every target of every rewrap is of
/// `document_id` and a container in `linked_container_ids`, and each
/// attachment binding a rewrap names has a target for every one of the
/// `linked_count` linked containers.
///
/// # Errors
///
/// `object_mismatch` for a target outside the document's scope, and
/// `missing_dependency` for a rewrap with no target or a binding that
/// misses a linked container, for the first rewrap that has either.
pub fn assert_document_blob_rewrap_scope<'t>(
    rewraps: &[DocumentBlobRewrap<'t>],
    document_id: Held<'t>,
    linked_container_ids: &ValueSet<'t>,
    linked_count: usize,
) -> KeyingResult<()> {
    for rewrap in rewraps {
        let mut covered = Vec::with_capacity(rewrap.targets.len());
        for target in &rewrap.targets {
            let of_document = match document_id {
                Held::Text(document_id) => document_id == target.document_id,
                Held::Value(document_id) => is_string(document_id, target.document_id),
            };
            if !of_document || !linked_container_ids.has_text(target.container_id) {
                return refuse(
                    KeyingVerificationCode::ObjectMismatch,
                    "Document blob rewrap leaves the signed document scope",
                );
            }
            insert_distinct(
                &mut covered,
                [target.binding_id, target.container_id, "".into()],
            );
        }
        // In order, the containers of one binding sit together.
        let misses = covered
            .chunk_by(|left, right| left[0] == right[0])
            .any(|binding| binding.len() != linked_count);
        if covered.is_empty() || misses {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "Document blob rewrap lacks a linked-container target",
            );
        }
    }
    Ok(())
}
