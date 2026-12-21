//! ML-DSA-87 signing for `attachment.bind`, `attachment.detach`, and blob
//! `WriteHeader`s matching `packages/client-sdk/src/data/blobs/attachments/events.ts`.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::parse_canonical_json;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::container::access::{
    AccessEvent, UnsignedAccessEvent, access_event_body_hash, access_event_hash,
    access_event_signing_bytes,
};
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use super::super::document_write::{SignedWriteHeader, WriteHeaderSignInput, sign_write_header};
use super::super::{SyncError, artifact_from_json, hex_lower};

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

impl std::fmt::Debug for AttachmentEventSigner<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AttachmentEventSigner")
            .field("signer_user_id", &self.signer_user_id)
            .field("signer_device_id", &self.signer_device_id)
            .field("signer_secret_key", &"[REDACTED]")
            .finish()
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

fn sign_attachment_event_with_body<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &AttachmentEventSigner<'_>,
    input: &AttachmentEventSignInput<'_>,
    event_type: &str,
    body_json: Value,
) -> Result<SignedAttachmentAccessEvent, SyncError> {
    let body_raw = serde_json::to_string(&body_json)
        .map_err(|e| SyncError::Protocol(format!("failed to serialize attachment body: {e}")))?;
    let body_canonical = parse_canonical_json(&body_raw)
        .map_err(|e| SyncError::Crypto(format!("invalid canonical attachment body: {e}")))?;
    let body_hash = hex_lower(&access_event_body_hash(&body_canonical));
    let mut deps: Vec<String> =
        Vec::with_capacity(input.authorizing_container_manifest_hashes.len() + 1);
    deps.push(input.document_manifest_hash.to_owned());
    deps.extend(input.authorizing_container_manifest_hashes.iter().cloned());
    tearleads_core::canonical::sort_stable(&mut deps);
    deps.dedup();
    let signer_fp = hex_lower(&sha256_bytes(signer.signer_public_key));
    let unsigned_json = crate::json_obj! {
            "version": 1,
            "eventId": input.event_id,
            "eventType": event_type,
            "objectKind": "blob",
            "objectId": input.blob_id,
            "organizationId": input.organization_id,
            "previousManifestHash": Value::Null,
            "dependencyManifestHashes": deps,
            "bodyHash": body_hash,
            "signerUserId": signer.signer_user_id,
            "signerDeviceId": signer.signer_device_id,
            "signerKeyFingerprint": signer_fp,
            "signedAt": input.signed_at,
    };
    let unsigned_art = artifact_from_json(&unsigned_json)?;
    let signing_bytes = read_artifact(Some(&unsigned_art), "unsignedAccessEvent", |val| {
        let unsigned = UnsignedAccessEvent::normalize(val)?;
        access_event_signing_bytes(&unsigned)
    })??;
    let mut sign_rng = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *sign_rng)?;
    let sig_bytes = ml_dsa87_sign(
        &signing_bytes,
        signer.signer_secret_key,
        &*sign_rng,
        &[],
        false,
    )?;
    let mut signed_obj = unsigned_json
        .as_object()
        .cloned()
        .ok_or_else(|| SyncError::protocol("unsigned access event must be object"))?;
    signed_obj.insert(
        "signature".to_owned(),
        Value::String(encode_canonical_base64(&sig_bytes)),
    );
    let event_json = Value::Object(signed_obj);
    let event_art = artifact_from_json(&event_json)?;
    let event_hash = read_artifact(Some(&event_art), "signedAccessEvent", |val| {
        let normalized = AccessEvent::normalize(val)?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&access_event_hash(&normalized)?))
    })??;
    Ok(SignedAttachmentAccessEvent {
        event_json,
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
