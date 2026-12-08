//! Attachment events: `attachmentAccessEvent.ts` of `@tearleads/crypto`.
//! An attachment is bound to a document, and detached from it, by a signed
//! event on the attachment's blob, which a writer of one of the document's
//! containers may sign.

use super::evidence::{AuthorizingPaths, LinkSetEvidence, property};
use super::scope::{
    CitationScope, PathReader, assert_document_citation_scope,
    require_any_document_linked_container_write_access, require_event_dependency,
};
use crate::keying::container::access::{
    AccessEventBody, VerifiedAccessEvent, verify_signed_access_event,
};
use crate::keying::document::js::{Held, ValueSet, is_nullable_string, is_str, is_string};
use crate::keying::enums::{AccessEventType, AccessObjectKind};
use crate::keying::reader::{
    assert_exact_keys, read_hash_string, read_nullable_string, read_string,
};
use crate::keying::{
    Draft, JsString, JsType, JsValue, KeyingResult, KeyingVerificationCode, Obligations, refuse,
};

/// The body of an `attachment.bind` or `attachment.detach` event.
#[derive(Debug, Clone, PartialEq)]
pub struct AttachmentAccessEventBody<'t> {
    /// `attachment.bind` or `attachment.detach`.
    pub event_type: AccessEventType,
    /// The binding the event makes or ends.
    pub binding_id: JsString<'t>,
    /// The attachment's blob.
    pub blob_id: JsString<'t>,
    /// The document the attachment is bound to.
    pub document_id: JsString<'t>,
    /// The slot of the document the attachment fills.
    pub slot_id: JsString<'t>,
    /// For a bind, the binding the slot held before, or `None` for a slot
    /// that held none. A detach has no such field.
    pub expected_binding_id: Option<Option<JsString<'t>>>,
    /// The document's link-set manifest the event was signed against.
    pub document_manifest_hash: &'t str,
}

impl<'t> AttachmentAccessEventBody<'t> {
    /// `normalizeAttachmentAccessEventBody`: the body `value` holds.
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
                "attachment access event body must be a plain object",
            );
        };
        let named = read_string(record, "eventType", "attachment access body")?;
        let binds = named == "attachment.bind";
        if !binds && named != "attachment.detach" {
            return refuse(
                KeyingVerificationCode::InvalidDomain,
                "attachment access event body eventType is unsupported",
            );
        }
        let (label, record) = if binds {
            let label = "attachment.bind event body";
            let keys = [
                "bindingId",
                "blobId",
                "documentId",
                "documentManifestHash",
                "eventType",
                "expectedBindingId",
                "slotId",
            ];
            (label, assert_exact_keys(value, &keys, label)?)
        } else {
            let label = "attachment.detach event body";
            let keys = [
                "bindingId",
                "blobId",
                "documentId",
                "documentManifestHash",
                "eventType",
                "slotId",
            ];
            (label, assert_exact_keys(value, &keys, label)?)
        };
        Ok(Self {
            event_type: if binds {
                AccessEventType::AttachmentBind
            } else {
                AccessEventType::AttachmentDetach
            },
            binding_id: read_string(record, "bindingId", label)?,
            blob_id: read_string(record, "blobId", label)?,
            document_id: read_string(record, "documentId", label)?,
            slot_id: read_string(record, "slotId", label)?,
            expected_binding_id: binds
                .then(|| read_nullable_string(record, "expectedBindingId", label))
                .transpose()?,
            document_manifest_hash: read_hash_string(record, "documentManifestHash", label)?,
        })
    }

    /// The body as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        let mut entries = vec![
            ("eventType", self.event_type.as_str().into()),
            ("bindingId", self.binding_id.into()),
            ("blobId", self.blob_id.into()),
            ("documentId", self.document_id.into()),
            ("slotId", self.slot_id.into()),
        ];
        if let Some(expected) = self.expected_binding_id {
            entries.push(("expectedBindingId", expected.into()));
        }
        entries.push(("documentManifestHash", self.document_manifest_hash.into()));
        Draft::Object(
            entries
                .into_iter()
                .map(|(key, value)| (key.into(), value))
                .collect(),
        )
    }
}

/// A signed attachment event, its body, and what its verifier is handed.
#[derive(Debug, Clone, Copy)]
pub struct AttachmentEventInput<'a, 't> {
    /// The signed event.
    pub event: JsValue<'t>,
    /// The event's body.
    pub body: JsValue<'t>,
    /// The key the event names as its signer's.
    pub signer_public_key: &'a [u8],
    /// `{ kind, documentManifest, historical, expected }`: the event the
    /// verifier is for, the verified link set of the document, whether the
    /// paths to its containers are read as of the states they cite, and what
    /// the caller expects the body to say.
    pub evidence: JsValue<'t>,
    /// The paths to the document's containers, as
    /// [`AuthorizingPaths::read`] reads them.
    pub paths: JsValue<'t>,
    /// The hashes of those paths' manifests, where they cross apart;
    /// `undefined` otherwise.
    pub path_hashes: JsValue<'t>,
}

/// An attachment event that verified, once its signature holds.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedAttachmentEvent<'t> {
    /// The event.
    pub event: VerifiedAccessEvent<'t>,
    /// The event's body.
    pub body: AttachmentAccessEventBody<'t>,
}

fn mismatch<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::ObjectMismatch, message)
}

fn stale<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::StalePredecessor, message)
}

/// `assertExpectedAttachmentEventFields`, and for a bind the binding it
/// follows: what the caller expects the body to say. A value the caller did
/// not give is `undefined` and expects nothing.
fn assert_expected(
    body: &AttachmentAccessEventBody<'_>,
    expected: JsValue<'_>,
) -> KeyingResult<()> {
    let of = |key| property(expected, key);
    let differs = |expected: JsValue<'_>, held: JsString<'_>| {
        !expected.is_undefined() && !is_string(expected, held)
    };
    if differs(of("bindingId")?, body.binding_id) {
        return mismatch("attachment event binding id does not match expected binding id");
    }
    if differs(of("blobId")?, body.blob_id) {
        return mismatch("attachment event blob id does not match expected blob id");
    }
    if differs(of("documentId")?, body.document_id) {
        return mismatch("attachment event document id does not match expected document id");
    }
    if differs(
        of("documentManifestHash")?,
        body.document_manifest_hash.into(),
    ) {
        return stale("attachment event document manifest hash does not match expected manifest");
    }
    let previous = of("previousBindingId")?;
    if let Some(held) = body.expected_binding_id
        && !previous.is_undefined()
        && !is_nullable_string(previous, held)
    {
        return stale("attachment binding previous binding id does not match expected binding id");
    }
    Ok(())
}

/// `verifyAttachmentBindingEvent` and `verifyAttachmentDetachEvent`: reads
/// the body, verifies the signed event over it, and holds the two to the
/// document's link set and the paths that authorize the signer.
///
/// The event's signature is not checked here: it is recorded in
/// `obligations`, and everything after it is the answer only if it holds.
///
/// # Errors
///
/// The body's refusal, then the event's, before the signature. After it, in
/// the TypeScript's order: the event's standing against its body, the
/// verifier it was handed to, what the caller expects, the document's link
/// set, and the signer's access through one of the document's containers.
pub fn verify_attachment_event<'t>(
    input: &AttachmentEventInput<'_, 't>,
    obligations: &mut Obligations,
) -> KeyingResult<VerifiedAttachmentEvent<'t>> {
    let body = AttachmentAccessEventBody::normalize(input.body)?;
    let verified = verify_signed_access_event(
        AccessEventBody::Value(input.body),
        input.event,
        input.signer_public_key,
        obligations,
    )?;
    let event = &verified.event.unsigned;
    // The event as it was signed: its normalizer returned these as they are.
    let signed = |key| property(input.event, key);
    let dependency_manifest_hashes = signed("dependencyManifestHashes")?;
    if event.object_kind != AccessObjectKind::Blob {
        return mismatch("attachment access event must target a blob");
    }
    if event.object_id != body.blob_id {
        return mismatch("attachment access event blob id does not match body");
    }
    if event.event_type != body.event_type {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            "attachment access event body type does not match event type",
        );
    }
    require_event_dependency(
        dependency_manifest_hashes,
        body.document_manifest_hash,
        "attachment access event document link-set",
    )?;
    let of = |key| property(input.evidence, key);
    let for_bind = is_str(of("kind")?, AccessEventType::AttachmentBind.as_str());
    if for_bind != (body.event_type == AccessEventType::AttachmentBind) {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            if for_bind {
                "attachment binding verifier requires an attachment.bind event"
            } else {
                "attachment detach verifier requires an attachment.detach event"
            },
        );
    }
    assert_expected(&body, of("expected")?)?;
    let document = LinkSetEvidence::read(of("documentManifest")?)?;
    if !is_string(document.document_id, body.document_id)
        || !is_str(document.manifest_hash, body.document_manifest_hash)
    {
        return stale("attachment event document manifest does not match body");
    }
    if !is_string(document.organization_id, event.organization_id) {
        return mismatch("attachment event organization does not match document manifest");
    }
    let label = body.event_type.as_str();
    let linked = ValueSet::of_array(document.linked()?);
    let organization_id = Held::from(document.organization_id);
    let paths = AuthorizingPaths::read(input.paths, input.path_hashes)?;
    assert_document_citation_scope(&CitationScope {
        label,
        dependency_manifest_hashes: Some(dependency_manifest_hashes),
        additional_dependency_hash: Some(document.manifest_hash),
        linked_container_ids: &linked,
        leaf_manifest_hashes: None,
        organization_id,
        paths: &paths,
        target_path: &[],
    })?;
    require_any_document_linked_container_write_access(
        label,
        &linked,
        organization_id,
        &paths,
        dependency_manifest_hashes,
        PathReader {
            user_id: signed("signerUserId")?,
            historical: matches!(of("historical")?.classify(), JsType::Bool(true)),
        },
    )?;
    Ok(VerifiedAttachmentEvent {
        event: verified,
        body,
    })
}
