//! What a link-set event says it does: `documentAccessBody.ts` of
//! `@tearleads/crypto`.

use super::rewrap::{DocumentBlobRewrap, blob_rewraps_draft, normalize_document_blob_rewraps};
use crate::keying::enums::AccessEventType;
use crate::keying::reader::{assert_exact_keys, read_hash_string, read_string};
use crate::keying::{Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, refuse};

/// The body of a `document.link` or `document.unlink` event.
#[derive(Debug, Clone, PartialEq)]
pub struct DocumentAccessEventBody<'t> {
    /// `document.link` or `document.unlink`.
    pub event_type: AccessEventType,
    /// The attachment keys the event wraps again.
    pub blob_rewraps: Vec<DocumentBlobRewrap<'t>>,
    /// The container the document is linked into or unlinked from.
    pub container_id: JsString<'t>,
    /// That container's manifest.
    pub container_manifest_hash: &'t str,
}

impl<'t> DocumentAccessEventBody<'t> {
    /// `normalizeDocumentAccessEventBody`: the body `value` holds.
    ///
    /// # Errors
    ///
    /// `invalid_shape` for a value that is no object or whose `eventType` is
    /// no string, `invalid_domain` for another event's body, then the first
    /// refusal of the body's fields in the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let Some(record) = value.as_record() else {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "document access event body must be a plain object",
            );
        };
        let named = read_string(record, "eventType", "document access body")?;
        let (event_type, label) = if named == "document.link" {
            (AccessEventType::DocumentLink, "document.link event body")
        } else if named == "document.unlink" {
            (
                AccessEventType::DocumentUnlink,
                "document.unlink event body",
            )
        } else {
            return refuse(
                KeyingVerificationCode::InvalidDomain,
                "document access event body eventType is unsupported",
            );
        };
        let record = assert_exact_keys(
            value,
            &[
                "blobRewraps",
                "containerId",
                "containerManifestHash",
                "eventType",
            ],
            label,
        )?;
        Ok(Self {
            event_type,
            blob_rewraps: normalize_document_blob_rewraps(record.get("blobRewraps"))?,
            container_id: read_string(record, "containerId", label)?,
            container_manifest_hash: read_hash_string(record, "containerManifestHash", label)?,
        })
    }

    /// The body as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("eventType", self.event_type.as_str().into()),
            ("blobRewraps", blob_rewraps_draft(&self.blob_rewraps)),
            ("containerId", self.container_id.into()),
            ("containerManifestHash", self.container_manifest_hash.into()),
        ])
    }
}
