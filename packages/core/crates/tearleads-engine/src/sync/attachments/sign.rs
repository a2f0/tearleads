//! ML-DSA-87 signing for `attachment.bind`, `attachment.detach`, and blob
//! `WriteHeader`s matching `packages/client-sdk/src/data/blobs/attachments/events.ts`.

use serde_json::{Map, Value};
use tearleads_client::ports::{RngPort, RngRef};
use tearleads_core::hash::sha256_bytes;

use super::super::document_write::{
    SignedWriteHeader, WriteHeaderSignInput, random_uuid_v4, sign_write_header,
};
use super::super::{SyncError, hex_lower};
use super::upload::AttachmentAccessMaterial;
use super::wire_types::BlobAttachmentSummaryWire;
use crate::sync::mutations::author::{
    AccessEventSignInput, AccessEventSigner, ContainerMutationAuthor, SignedAccessEventResult,
    sign_access_event_as,
};

/// Author signing material for attachment bind/detach events and blob write headers.
#[derive(Clone)]
pub struct AttachmentEventSigner<'a> {
    /// Signer user ID.
    pub signer_user_id: &'a str,
    /// Signer device ID.
    pub signer_device_id: &'a str,
    /// Raw ML-DSA-87 public key (`2,592` bytes).
    pub signer_public_key: &'a [u8],
    /// Raw ML-DSA-87 secret key (`4,896` bytes).
    pub signer_secret_key: &'a [u8],
}

tearleads_core::debug_fields! { AttachmentEventSigner<'_> {
    signer_user_id, signer_device_id, signer_secret_key: "[REDACTED]"
} }

impl<'a> From<&'a ContainerMutationAuthor> for AttachmentEventSigner<'a> {
    fn from(author: &'a ContainerMutationAuthor) -> Self {
        Self {
            signer_user_id: &author.signer_user_id,
            signer_device_id: &author.signer_device_id,
            signer_public_key: &author.signer_public_key,
            signer_secret_key: &author.signer_secret_key,
        }
    }
}

/// Signed `attachment.bind` or `attachment.detach` event + body + canonical `eventHash`.
#[derive(Debug, Clone)]
pub struct SignedAttachmentAccessEvent {
    /// Signed `AccessEvent` wire JSON object.
    pub event_json: Value,
    /// Canonical body wire JSON object.
    pub body_json: Value,
    /// Canonical 64-hex `computeAccessEventHash`.
    pub event_hash: String,
}

impl SignedAttachmentAccessEvent {
    /// The part of a bind or detach request that carries this event, signed under `access`.
    pub(crate) fn into_request(self, access: &AttachmentAccessMaterial) -> Map<String, Value> {
        let paths = access.authorizing_container_path_refs.clone();
        Map::from_iter([
            ("event".to_owned(), self.event_json),
            ("body".to_owned(), self.body_json),
            ("authorizingContainerPathRefs".to_owned(), paths),
        ])
    }
}

/// Parameters for signing an `attachment.bind` or `attachment.detach` event.
#[derive(Debug, Clone, Copy)]
pub struct AttachmentEventSignInput<'a> {
    /// Event identifier (`UUIDv4`).
    pub event_id: &'a str,
    /// Owning organization ID.
    pub organization_id: &'a str,
    /// Binding identifier (`UUIDv4`).
    pub binding_id: &'a str,
    /// Blob identifier (`UUIDv4`).
    pub blob_id: &'a str,
    /// Document server ID.
    pub document_id: &'a str,
    /// Attachment slot ID inside the document.
    pub slot_id: &'a str,
    /// Verified document link-set manifest hash.
    pub document_manifest_hash: &'a str,
    /// Container manifest hashes of authorizing paths (sorted & deduped with `document_manifest_hash`).
    pub authorizing_container_manifest_hashes: &'a [String],
    /// ISO-8601 `signedAt` timestamp.
    pub signed_at: &'a str,
}

/// Signs an `attachment.bind` event matching `signBlobAttachmentEvent`.
///
/// # Errors
/// Returns [`SyncError`] on invalid fields or ML-DSA-87 signing failure.
pub fn sign_blob_attachment_bind_event<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &AttachmentEventSigner<'_>,
    input: &AttachmentEventSignInput<'_>,
    expected_binding_id: Option<&str>,
) -> Result<SignedAttachmentAccessEvent, SyncError> {
    let body_json = crate::json_obj! {
        "eventType": "attachment.bind",
        "bindingId": input.binding_id,
        "blobId": input.blob_id,
        "documentId": input.document_id,
        "slotId": input.slot_id,
        "expectedBindingId": expected_binding_id,
        "documentManifestHash": input.document_manifest_hash,
    };
    sign_attachment_event_with_body(rng, signer, input, "attachment.bind", body_json)
}

/// Signs an `attachment.detach` event matching `signBlobAttachmentDetachEvent`.
///
/// # Errors
/// Returns [`SyncError`] on invalid fields or ML-DSA-87 signing failure.
pub fn sign_blob_attachment_detach_event<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &AttachmentEventSigner<'_>,
    input: &AttachmentEventSignInput<'_>,
) -> Result<SignedAttachmentAccessEvent, SyncError> {
    let body_json = crate::json_obj! {
        "eventType": "attachment.detach",
        "bindingId": input.binding_id,
        "blobId": input.blob_id,
        "documentId": input.document_id,
        "slotId": input.slot_id,
        "documentManifestHash": input.document_manifest_hash,
    };
    sign_attachment_event_with_body(rng, signer, input, "attachment.detach", body_json)
}

/// Signs the detach of `binding` from `document_id`, under the verified `access`.
pub(crate) fn sign_detach<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &AttachmentEventSigner<'_>,
    access: &AttachmentAccessMaterial,
    document_id: &str,
    binding: &BlobAttachmentSummaryWire,
    signed_at: &str,
) -> Result<SignedAttachmentAccessEvent, SyncError> {
    let input = AttachmentEventSignInput {
        event_id: &random_uuid_v4(rng)?,
        organization_id: &access.organization_id,
        binding_id: &binding.binding_id,
        blob_id: &binding.blob_id,
        document_id,
        slot_id: &binding.slot_id,
        document_manifest_hash: &access.document_manifest_hash,
        authorizing_container_manifest_hashes: &access.authorizing_container_manifest_hashes,
        signed_at,
    };
    sign_blob_attachment_detach_event(rng, signer, &input)
}

fn sign_attachment_event_with_body<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &AttachmentEventSigner<'_>,
    input: &AttachmentEventSignInput<'_>,
    event_type: &str,
    body_json: Value,
) -> Result<SignedAttachmentAccessEvent, SyncError> {
    let mut cited = input.authorizing_container_manifest_hashes.to_vec();
    cited.push(input.document_manifest_hash.to_owned());
    let SignedAccessEventResult { event, event_hash } = sign_access_event_as(
        &mut RngRef(rng),
        &AccessEventSignInput {
            object_kind: "blob",
            object_id: input.blob_id,
            organization_id: input.organization_id,
            event_type,
            previous_manifest_hash: None,
            dependency_manifest_hashes: &cited,
            body: &body_json,
            event_id: input.event_id,
            signed_at: input.signed_at,
        },
        &AccessEventSigner {
            user_id: signer.signer_user_id,
            device_id: signer.signer_device_id,
            key_fingerprint: &hex_lower(&sha256_bytes(signer.signer_public_key)),
            secret_key: signer.signer_secret_key,
        },
    )?;
    Ok(SignedAttachmentAccessEvent {
        event_json: event,
        body_json,
        event_hash,
    })
}

/// Parameters for signing a blob attachment `WriteHeader`.
#[derive(Debug, Clone, Copy)]
pub struct BlobWriteHeaderSignInput<'a> {
    /// Owning organization ID.
    pub organization_id: &'a str,
    /// Blob ID (`objectId` and `contentRecordId`).
    pub blob_id: &'a str,
    /// Committed blob access manifest hash.
    pub blob_access_manifest_hash: &'a str,
    /// Positive content-key epoch.
    pub content_key_epoch: u32,
    /// Committed blob KEK target hash.
    pub target_hash: &'a str,
    /// Derived 64-hex `nonceDomainHash`.
    pub nonce_domain_hash: &'a str,
    /// Derived 64-hex `metadataHash`.
    pub metadata_hash: &'a str,
    /// Hex SHA-256 of the full encrypted v2 envelope (`ciphertextHash`).
    pub encrypted_sha256: &'a str,
    /// Container manifest hashes of authorizing container paths.
    pub authorizing_container_manifest_hashes: &'a [String],
    /// ISO-8601 `signedAt` timestamp.
    pub signed_at: &'a str,
}

/// Signs a blob attachment `WriteHeader` matching `signBlobAttachmentWriteHeader`.
///
/// # Errors
/// Returns [`SyncError`] on invalid fields or signing failure.
pub fn sign_blob_attachment_write_header<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &AttachmentEventSigner<'_>,
    input: &BlobWriteHeaderSignInput<'_>,
) -> Result<SignedWriteHeader, SyncError> {
    sign_write_header(
        rng,
        &WriteHeaderSignInput {
            organization_id: input.organization_id,
            object_kind: "blob",
            object_id: input.blob_id,
            access_manifest_hash: input.blob_access_manifest_hash,
            content_key_epoch: input.content_key_epoch,
            target_hash: input.target_hash,
            content_record_id: input.blob_id,
            nonce_domain_hash: input.nonce_domain_hash,
            metadata_hash: input.metadata_hash,
            ciphertext_hash: input.encrypted_sha256,
            dependency_manifest_hashes: input.authorizing_container_manifest_hashes,
            writer_user_id: signer.signer_user_id,
            writer_device_id: signer.signer_device_id,
            writer_public_key: signer.signer_public_key,
            signed_at: input.signed_at,
        },
        signer.signer_secret_key,
    )
}
