//! Wire DTOs and structured refusal classifiers for multipart blob staging,
//! attachment binding/detach, listing, and download endpoints.

use serde_json::Value;

use tearleads_core::canonical::StringSet;

use super::super::document_sync_wire::DocumentWriteAuthorizationEvidence;
use super::super::{SyncError, WriterKeyMap};
use super::keys::BlobContentKeyTargetRef;
use super::verify::{
    AttachmentBindingVerifyInput, VerifiedBlobKekProjection,
    verify_attachment_binding_and_write_header,
};

/// Parsed wire representation of a `blobKekTargets` or `writeAuthorization`
/// JSON projection before cryptographic hash and membership verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct BlobKekTargetsWire {
    /// Claimed blob ID.
    pub blob_id: String,
    /// Claimed owning organization ID.
    pub organization_id: String,
    /// Claimed active binding IDs.
    pub active_binding_ids: Vec<String>,
    /// Claimed document manifest hashes.
    pub document_manifest_hashes: Vec<String>,
    /// Claimed linked container manifest hashes.
    pub linked_container_manifest_hashes: Vec<String>,
    /// Claimed linked container key epoch IDs.
    pub linked_container_key_epoch_ids: Vec<String>,
    /// Claimed `blobKeyTargetHash`.
    pub claimed_target_hash: String,
    /// Claimed `blobAccessManifestHash`.
    pub claimed_manifest_hash: String,
    /// Parsed target reference tuples.
    pub targets: Vec<BlobContentKeyTargetRef>,
}

/// Parsed wire entry from `contentKeyBundle.targets` for ML-KEM-1024 blob DEK
/// unwrapping. Optional envelope fields preserve partial-entry skipping when
/// another accessible container target unwraps cleanly.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BlobWrappedKeyTarget {
    /// Binding identifier.
    pub binding_id: String,
    /// Document identifier.
    pub document_id: String,
    /// Target container identifier, if present.
    pub container_id: Option<String>,
    /// Target container key epoch ID, if present.
    pub container_key_epoch_id: Option<String>,
    /// Canonical base64 wrapped DEK, if present.
    pub wrapped_key: Option<String>,
    /// Wrapping suite string, if present.
    pub suite: Option<String>,
    /// Canonical base64 ML-KEM-1024 ciphertext, if present.
    pub kem_ciphertext: Option<String>,
}

/// Borrowed wire JSON payload for an optional carried `documentSync` object
/// attached to `POST /blobs/{blobId}/attachment-bindings`.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(super) struct CarriedDocumentSyncRef<'a>(&'a Value);

impl<'a> CarriedDocumentSyncRef<'a> {
    /// Wraps a borrowed wire `documentSync` JSON payload.
    #[must_use]
    pub(super) const fn from_ref(value: &'a Value) -> Self {
        Self(value)
    }

    /// Clones the underlying wire JSON payload for request-body insertion.
    #[must_use]
    pub(super) fn to_owned_value(self) -> Value {
        self.0.clone()
    }
}

/// Verified document-manifest anchor fields extracted from
/// [`DocumentWriteAuthorizationEvidence::document_manifest`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct DocumentManifestAnchor {
    pub(super) manifest_hash: Option<String>,
    pub(super) linked_container_ids: StringSet,
}

/// Maximum `firstParts` descriptors carried on `POST /blobs/stages/multipart`.
pub const MAX_MULTIPART_FIRST_PARTS: usize = 4;

/// One already-uploaded part reported by the server for a multipart stage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MultipartUploadedPartWire {
    /// 1-based part number.
    pub part_number: u32,
    /// Exact part byte length.
    pub byte_length: usize,
    /// Object-store `ETag` string.
    pub etag: String,
}

/// Signed direct-upload URL issued for a single multipart part.
#[derive(Clone, PartialEq, Eq)]
pub struct MultipartPartUploadGrantWire {
    /// 1-based part number.
    pub part_number: u32,
    /// Exact part byte length.
    pub byte_length: usize,
    /// Base64 RFC 1321 MD5 (`Content-MD5`).
    pub content_md5: String,
    /// Signed object-store PUT URL (must NOT receive Bearer token!).
    pub signed_url: String,
    /// ISO-8601 expiration timestamp.
    pub expires_at: String,
}

impl std::fmt::Debug for MultipartPartUploadGrantWire {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MultipartPartUploadGrantWire")
            .field("part_number", &self.part_number)
            .field("byte_length", &self.byte_length)
            .field("content_md5", &self.content_md5)
            .field("signed_url", &"[REDACTED]")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// Server state of a multipart upload stage (`POST /blobs/stages/multipart` or `GET .../stages/multipart/{stageId}`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MultipartStageStatusWire {
    /// Server stage identifier.
    pub stage_id: String,
    /// Server/object-store upload identifier.
    pub upload_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Total encrypted envelope byte length.
    pub byte_length: u64,
    /// Expected hex SHA-256 of the full encrypted envelope.
    pub sha256: String,
    /// Whether all parts are already staged/completed.
    pub completed: bool,
    /// ISO-8601 expiration timestamp.
    pub expires_at: String,
    /// Already uploaded parts.
    pub uploaded_parts: Vec<MultipartUploadedPartWire>,
    /// Pre-issued upload grants returned on initial stage creation.
    pub initial_part_grants: Vec<MultipartPartUploadGrantWire>,
}

/// Descriptor for one part in `firstParts` of `POST /blobs/stages/multipart`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MultipartFirstPartRequest {
    /// 1-based part number.
    pub part_number: u32,
    /// Part byte length (`1..=32 MiB`).
    pub byte_length: usize,
    /// Canonical base64 MD5 (`Content-MD5`).
    pub content_md5: String,
}

/// Validated hash-only acknowledgement returned by `POST /blobs/{blobId}/attachment-bindings`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobAttachmentBindAck {
    /// Committed binding ID.
    pub binding_id: String,
    /// Committed blob ID.
    pub blob_id: String,
    /// Target document ID.
    pub document_id: String,
    /// Target slot ID.
    pub slot_id: String,
    /// Previous binding ID replaced, or `None`.
    pub previous_binding_id: Option<String>,
    /// Committed document manifest hash.
    pub document_manifest_hash: String,
    /// Committed blob access manifest hash.
    pub blob_access_manifest_hash: String,
    /// Committed blob key target hash.
    pub blob_key_target_hash: String,
    /// Committed content-key epoch.
    pub content_key_epoch: u32,
    /// Signed binding event hash.
    pub event_hash: String,
    /// Signed write header hash.
    pub write_header_hash: String,
    /// Optional carried `documentSync` response payload (unverified raw wire JSON;
    /// callers must run full document-sync verification before applying it).
    pub document_sync: Option<Value>,
}

/// Validated acknowledgement returned by `POST /blobs/{blobId}/attachment-bindings/{bindingId}/detach`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobAttachmentDetachAck {
    /// Detached binding ID.
    pub binding_id: String,
    /// Detached blob ID.
    pub blob_id: String,
    /// Target document ID.
    pub document_id: String,
    /// Target slot ID.
    pub slot_id: String,
}

/// One active attachment binding summary returned by `GET /documents/{documentId}/attachments`.
#[derive(Debug, Clone)]
pub struct BlobAttachmentSummaryWire {
    /// Binding ID.
    pub binding_id: String,
    /// Blob ID.
    pub blob_id: String,
    /// Document slot ID.
    pub slot_id: String,
    /// Previous binding ID, if any.
    pub previous_binding_id: Option<String>,
    /// Document link-set manifest hash cited by the binding.
    pub document_manifest_hash: String,
    /// Signed binding event bundle (`{ event, body, eventHash }`).
    pub binding_event: Value,
    /// Signed blob `WriteHeader`.
    pub write_header: Value,
    /// Current `blobKekTargets` projection.
    pub blob_kek_targets: Value,
    /// Write-time `writeAuthorization` projection (refilled when `targets` was omitted).
    pub write_authorization: Value,
    /// `contentKeyBundle` (`{ blobId, contentKeyEpoch, targetHash, targets }`).
    pub content_key_bundle: Value,
    /// Positive content-key epoch from `contentKeyBundle`.
    pub content_key_epoch: u32,
    /// True when the API has verified this bound blob's object-store bytes are
    /// absent and authorized holders should upload and bind a replacement.
    pub bytes_missing: bool,
}

impl BlobAttachmentSummaryWire {
    /// Verifies this binding's signed `attachment.bind` event, anchored KEK targets,
    /// and signed `WriteHeader` against `document_authorization` and `signer_public_keys`.
    ///
    /// # Errors
    /// Those of [`verify_attachment_binding_and_write_header`].
    pub fn verify_binding_and_write_header(
        &self,
        document_id: &str,
        slot_id: &str,
        organization_id: &str,
        document_authorization: &DocumentWriteAuthorizationEvidence,
        signer_public_keys: &WriterKeyMap,
    ) -> Result<VerifiedBlobKekProjection, SyncError> {
        verify_attachment_binding_and_write_header(&AttachmentBindingVerifyInput {
            binding_id: &self.binding_id,
            blob_id: &self.blob_id,
            document_id,
            slot_id,
            previous_binding_id: self.previous_binding_id.as_deref(),
            document_manifest_hash: &self.document_manifest_hash,
            organization_id,
            binding_event_bundle: &self.binding_event,
            write_header: &self.write_header,
            content_key_epoch: self.content_key_epoch,
            blob_kek_targets: &self.blob_kek_targets,
            write_authorization: &self.write_authorization,
            document_authorization,
            signer_public_keys,
        })
    }
}

/// One detached attachment binding summary returned by
/// `GET /documents/{documentId}/attachments/recoverable`.
#[derive(Debug, Clone)]
pub struct RecoverableBlobAttachmentSummaryWire {
    /// Core binding summary (binding event, write header, KEK targets, content key bundle).
    pub summary: BlobAttachmentSummaryWire,
    /// ISO-8601 UTC timestamp (`detachedAt`) used for descending cursor pagination.
    pub detached_at: String,
}

/// Download source returned by `GET /blobs/{blobId}/download`.
#[derive(Clone, PartialEq, Eq)]
pub enum BlobDownloadSourceWire {
    /// Direct signed object-store URL (must be fetched WITHOUT Bearer token).
    SignedUrl {
        /// Presigned HTTPS URL.
        url: String,
        /// Expiration timestamp.
        expires_at: String,
    },
    /// Stream directly from authenticated `GET /blobs/{blobId}/bytes`.
    Api,
}

impl std::fmt::Debug for BlobDownloadSourceWire {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SignedUrl { expires_at, .. } => f
                .debug_struct("SignedUrl")
                .field("url", &"[REDACTED]")
                .field("expires_at", expires_at)
                .finish(),
            Self::Api => f.write_str("Api"),
        }
    }
}

/// Download descriptor returned by `GET /blobs/{blobId}/download`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobDownloadDescriptorWire {
    /// Blob ID.
    pub blob_id: String,
    /// Expected encrypted byte length.
    pub byte_length: u64,
    /// Expected hex SHA-256 of encrypted bytes.
    pub sha256: String,
    /// Selected transfer source.
    pub source: BlobDownloadSourceWire,
}

/// Returns `true` ONLY for `404 multipart_blob_stage_not_found` or
/// `409 multipart_blob_stage_expired` (`multipartStageFailures.ts`).
#[must_use]
pub fn is_multipart_stage_replaceable(err: &SyncError) -> bool {
    err.is_not_found_with_code("multipart_blob_stage_not_found")
        || err.is_conflict_with_code("multipart_blob_stage_expired")
}

/// Returns `true` for `409 attachment_access_state_stale`.
#[must_use]
pub fn is_attachment_access_state_stale(err: &SyncError) -> bool {
    err.is_conflict_with_code("attachment_access_state_stale")
}

/// Returns `true` for `409 attachment_document_changed`.
#[must_use]
pub fn is_attachment_document_changed(err: &SyncError) -> bool {
    err.is_conflict_with_code("attachment_document_changed")
}

/// Returns `true` when a carried bind refusal is a client-side `400`/`403`/`404`/`409`
/// other than `access_state_stale` or `document_changed` (retry once without `documentSync`).
#[must_use]
pub fn is_refused_carried_bind(err: &SyncError) -> bool {
    !is_attachment_access_state_stale(err)
        && !is_attachment_document_changed(err)
        && matches!(
            err,
            SyncError::HttpStatus(http) if matches!(http.status, 400 | 403 | 404 | 409)
        )
}
