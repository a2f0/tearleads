//! Resumable multipart attachment staging + atomic binding promotion
//! (`AttachmentBindAccessState.tla`, `AttachmentBindDocumentVersion.tla`).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, commit_bound_attachment_projection,
};
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::repos::documents::get_document;
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::blobs::{BlobStorePort, SliceBlobSource};

use super::super::document_write::random_uuid_v4;
use super::super::folder_key_currency::FolderPublicKey;
use super::super::http::SyncHttpClient;
use super::super::ids::DocumentId;
use super::super::{SyncError, hex_lower};
use super::envelope::{BlobEncryptionPlan, prepare_blob_encryption};
use super::keys::BlobContentKeyTargetRef;
use super::sign::AttachmentEventSigner;
use super::upload_bind::{
    AttachmentUploadPorts, BindEnvelopeInput, BindLoopOutcome, bind_with_document_version_retries,
    build_signed_bind_envelope,
};
use super::upload_stage::{
    StageAttempt, StagePorts, StageRequest, ensure_persisted_upload_identity, stage_multipart_plan,
};
use super::wire_types::{BlobAttachmentBindAck, CarriedDocumentSyncRef};

/// Maximum `409 attachment_access_state_stale` refreshes per upload or detach (`bindAtDocumentVersion.ts`).
pub const MAX_ACCESS_STATE_REFRESHES: u32 = 3;
/// Maximum `409 attachment_document_changed` refreshes per upload (`bindAtDocumentVersion.ts`).
pub const MAX_DOCUMENT_VERSION_REFRESHES: u32 = 3;

/// Verified document access material needed to wrap and sign a blob bind or detach.
#[derive(Clone)]
pub struct AttachmentAccessMaterial {
    /// Owning organization ID (must never change across projection refreshes).
    pub organization_id: String,
    /// Verified current document link-set manifest hash.
    pub document_manifest_hash: String,
    /// Authorizing container path references JSON (`authorizingContainerPathRefs`).
    pub authorizing_container_path_refs: Value,
    /// Authorizing container manifest hashes cited in `dependencyManifestHashes`.
    pub authorizing_container_manifest_hashes: Vec<String>,
    /// Verified container wrap targets for this document's linked containers.
    pub wrap_targets: Vec<BlobContentKeyTargetRef>,
    /// Verified ML-KEM-1024 container public keys keyed by `containerKeyEpochId`.
    pub container_public_keys_by_epoch_id: tearleads_core::canonical::StringMap<FolderPublicKey>,
}

impl std::fmt::Debug for AttachmentAccessMaterial {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AttachmentAccessMaterial")
            .field("organization_id", &self.organization_id)
            .field("document_manifest_hash", &self.document_manifest_hash)
            .field("target_count", &self.wrap_targets.len())
            .finish_non_exhaustive()
    }
}

/// Verified document version snapshot returned by the caller before each bind attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedDocumentBindVersion {
    /// Base64 Loro version vector at which the slot still requests these bytes.
    pub document_version_vector: String,
    /// Optional sendable `processedThroughUpdateId` covering voided updates.
    pub processed_through_update_id: Option<String>,
}

/// Parameters for [`upload_and_bind_document_attachment`].
pub struct AttachmentUploadInput<'a> {
    /// Pending attachment row (updated in SQLite as upload identity & stage resolve).
    pub pending: PendingAttachmentRecord,
    /// Server document ID.
    pub document_id: &'a str,
    /// Expected prior binding ID in `pending.slot_id` (`None` if slot was unbound).
    pub expected_binding_id: Option<&'a str>,
    /// Initial verified access material for wrapping and signing.
    pub initial_access: AttachmentAccessMaterial,
    /// Author ML-DSA-87 signer.
    pub signer: AttachmentEventSigner<'a>,
    /// Optional carried single-update `documentSync` payload (sent only on initial access pass).
    pub carried_document_sync: Option<Value>,
    /// Current ISO-8601 timestamp.
    pub now_iso: &'a str,
}

impl std::fmt::Debug for AttachmentUploadInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AttachmentUploadInput")
            .field("local_id", &self.pending.local_id)
            .field("slot_id", &self.pending.slot_id)
            .field("document_id", &self.document_id)
            .field("expected_binding_id", &self.expected_binding_id)
            .field("initial_access", &self.initial_access)
            .field("signer", &self.signer)
            .field(
                "has_carried_document_sync",
                &self.carried_document_sync.is_some(),
            )
            .field("now_iso", &self.now_iso)
            .finish_non_exhaustive()
    }
}

/// Outcome of [`upload_and_bind_document_attachment`].
#[derive(Debug, Clone)]
pub enum AttachmentUploadOutcome {
    /// Staged and atomically bound; pending row deleted and projection updated.
    Bound {
        /// Validated hash-only bind acknowledgement.
        ack: Box<BlobAttachmentBindAck>,
        /// Final stage ID that was promoted.
        stage_id: String,
        /// Number of `409 attachment_access_state_stale` replans (without re-upload!).
        access_state_refreshes: u32,
        /// Number of `409 attachment_document_changed` version refreshes.
        document_version_refreshes: u32,
        /// Total multipart part PUTs issued (`0` when resumed stage was already complete).
        parts_uploaded: usize,
    },
    /// Staged blob was already promoted by an earlier committed bind (e.g. crash
    /// before local SQLite promotion); projection written and pending row cleared.
    AlreadyBound {
        /// Server binding ID adopted from `GET /documents/{documentId}/attachments`.
        binding_id: String,
        /// Server blob ID adopted.
        blob_id: String,
    },
    /// Pending slot was concurrently replaced or deleted while staging/binding was
    /// in flight, so SQLite was not overwritten or resurrected.
    SupersededLocalSlot {
        /// Server binding ID if a bind already succeeded or was adopted, else `None`.
        binding_id: Option<String>,
        /// Server blob ID if already resolved, else `None`.
        blob_id: Option<String>,
    },
    /// Document version check returned `None` (slot no longer requests these bytes).
    Abandoned,
    /// Document kept advancing past `MAX_DOCUMENT_VERSION_REFRESHES`.
    DocumentChangedExhausted,
    /// Persisted stage disappeared without an active binding; fresh identity persisted for next pass.
    StageUnavailableRecovered,
}

/// Uploads a pending attachment via resumable multipart staging and promotes it
/// atomically via `POST /blobs/{blobId}/attachment-bindings`.
///
/// # Errors
/// Returns [`SyncError`] on missing local blob bytes, crypto/HTTP failure, or ack mismatch.
pub fn upload_and_bind_document_attachment<S, H, K, B, C, R, FAccess, FVer>(
    ports: AttachmentUploadPorts<'_, '_, S, H, K, B, C, R>,
    mut input: AttachmentUploadInput<'_>,
    mut refresh_access: FAccess,
    mut resolve_version: FVer,
) -> Result<AttachmentUploadOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    FAccess: FnMut(&mut SyncHttpClient<'_, H, K>) -> Result<AttachmentAccessMaterial, SyncError>,
    FVer: FnMut(
        &mut SyncHttpClient<'_, H, K>,
        bool,
    ) -> Result<Option<VerifiedDocumentBindVersion>, SyncError>,
{
    let AttachmentUploadPorts {
        storage,
        client,
        blob_store,
        crypto,
        rng,
    } = ports;
    let raw_plain = Zeroizing::new(
        blob_store
            .read_blob(&input.pending.storage_key)
            .map_err(|e| SyncError::Crypto(format!("failed to read local attachment blob: {e}")))?
            .ok_or_else(|| SyncError::protocol("local pending attachment blob missing"))?,
    );
    let plaintext_sha256 = hex_lower(&sha256_bytes(&raw_plain));
    let Some(identity) =
        ensure_persisted_upload_identity(storage, rng, &mut input.pending, &plaintext_sha256)?
    else {
        return Ok(AttachmentUploadOutcome::SupersededLocalSlot {
            binding_id: None,
            blob_id: None,
        });
    };
    let source = SliceBlobSource(&raw_plain);
    let plan = prepare_blob_encryption(
        crypto,
        &input.initial_access.organization_id,
        &identity.blob_id,
        identity.content_key_epoch,
        &identity.content_key,
        &identity.nonce_seed,
        &source,
    )?;
    let (stage_id, parts_uploaded) = match stage_multipart_plan(
        StagePorts {
            storage,
            client,
            crypto,
            rng,
        },
        StageRequest {
            pending: &mut input.pending,
            document_id: DocumentId::new(input.document_id),
            signer_public_key: input.signer.signer_public_key,
            plan: &plan,
            source: &source,
        },
    )? {
        StageAttempt::Staged {
            stage_id,
            parts_uploaded,
        } => (stage_id, parts_uploaded),
        StageAttempt::AlreadyBound { binding_id } => {
            let committed = persist_bound_attachment(
                storage,
                &input.pending,
                &plan.blob_id,
                plan.plaintext_byte_length,
                &plaintext_sha256,
                input.now_iso,
            )?;
            if !committed {
                return Ok(AttachmentUploadOutcome::SupersededLocalSlot {
                    binding_id: Some(binding_id),
                    blob_id: Some(plan.blob_id),
                });
            }
            return Ok(AttachmentUploadOutcome::AlreadyBound {
                binding_id,
                blob_id: plan.blob_id,
            });
        }
        StageAttempt::StageUnavailableRecovered => {
            return Ok(AttachmentUploadOutcome::StageUnavailableRecovered);
        }
        StageAttempt::SupersededLocalSlot => {
            return Ok(AttachmentUploadOutcome::SupersededLocalSlot {
                binding_id: None,
                blob_id: Some(plan.blob_id),
            });
        }
    };
    promote_staged_attachment(
        storage,
        client,
        rng,
        &input,
        StagedPromotion {
            plan: &plan,
            content_key: &identity.content_key,
            plaintext_sha256: &plaintext_sha256,
            stage_id,
            parts_uploaded,
        },
        &mut refresh_access,
        &mut resolve_version,
    )
}

struct StagedPromotion<'a> {
    plan: &'a BlobEncryptionPlan,
    content_key: &'a [u8; 32],
    plaintext_sha256: &'a str,
    stage_id: String,
    parts_uploaded: usize,
}

fn promote_staged_attachment<S, H, K, R, FAccess, FVer>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    input: &AttachmentUploadInput<'_>,
    staged: StagedPromotion<'_>,
    refresh_access: &mut FAccess,
    resolve_version: &mut FVer,
) -> Result<AttachmentUploadOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    FAccess: FnMut(&mut SyncHttpClient<'_, H, K>) -> Result<AttachmentAccessMaterial, SyncError>,
    FVer: FnMut(
        &mut SyncHttpClient<'_, H, K>,
        bool,
    ) -> Result<Option<VerifiedDocumentBindVersion>, SyncError>,
{
    let StagedPromotion {
        plan,
        content_key,
        plaintext_sha256,
        stage_id,
        parts_uploaded,
    } = staged;
    let staged_org_id = input.initial_access.organization_id.clone();
    let mut access = input.initial_access.clone();
    let binding_id = random_uuid_v4(rng)?;
    let mut total_doc_refreshes = 0_u32;

    for access_refreshes in 0..=MAX_ACCESS_STATE_REFRESHES {
        if access.organization_id != staged_org_id {
            return Err(SyncError::crypto(
                "attachment organization changed across projection refresh",
            ));
        }
        let event_id = random_uuid_v4(rng)?;
        let prepared_bind = build_signed_bind_envelope(
            rng,
            &BindEnvelopeInput {
                signer: &input.signer,
                access: &access,
                plan,
                content_key,
                binding_id: &binding_id,
                event_id: &event_id,
                document_id: DocumentId::new(input.document_id),
                slot_id: &input.pending.slot_id,
                expected_binding_id: input.expected_binding_id,
                stage_id: &stage_id,
                signed_at: input.now_iso,
            },
        )?;
        let carried = if access_refreshes == 0 {
            input
                .carried_document_sync
                .as_ref()
                .map(CarriedDocumentSyncRef::from_ref)
        } else {
            None
        };
        match bind_with_document_version_retries(
            storage,
            client,
            &plan.blob_id,
            &prepared_bind,
            carried,
            resolve_version,
        )? {
            BindLoopOutcome::Bound { ack, doc_refreshes } => {
                total_doc_refreshes += doc_refreshes;
                let committed = persist_bound_attachment(
                    storage,
                    &input.pending,
                    &plan.blob_id,
                    plan.plaintext_byte_length,
                    plaintext_sha256,
                    input.now_iso,
                )?;
                if !committed {
                    return Ok(AttachmentUploadOutcome::SupersededLocalSlot {
                        binding_id: Some(ack.binding_id),
                        blob_id: Some(plan.blob_id.clone()),
                    });
                }
                return Ok(AttachmentUploadOutcome::Bound {
                    ack,
                    stage_id,
                    access_state_refreshes: access_refreshes,
                    document_version_refreshes: total_doc_refreshes,
                    parts_uploaded,
                });
            }
            BindLoopOutcome::Abandoned => return Ok(AttachmentUploadOutcome::Abandoned),
            BindLoopOutcome::DocumentChangedExhausted => {
                return Ok(AttachmentUploadOutcome::DocumentChangedExhausted);
            }
            BindLoopOutcome::AccessStateStale => {
                if access_refreshes >= MAX_ACCESS_STATE_REFRESHES {
                    return Err(stale_access_exhausted());
                }
                access = refresh_access(client)?;
            }
        }
    }
    Err(SyncError::protocol("unreachable attachment bind loop end"))
}

/// The server went on refusing the bind because the container had changed.
pub(crate) fn stale_access_exhausted() -> SyncError {
    SyncError::http_status(
        409,
        Some("attachment_access_state_stale".to_owned()),
        "attachment access state stale retries exhausted".to_owned(),
        None,
        None,
    )
}

pub(crate) fn persist_bound_attachment<S: StoragePort + ?Sized>(
    storage: &mut S,
    pending: &PendingAttachmentRecord,
    blob_id: &str,
    plaintext_byte_length: u64,
    plaintext_sha256: &str,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let promoted = commit_bound_attachment_projection(
        storage,
        &AttachmentBlobProjectionRecord {
            local_id: pending.local_id.clone(),
            slot_id: pending.slot_id.clone(),
            blob_id: Some(blob_id.to_owned()),
            storage_key: pending.storage_key.clone(),
            mime_type: pending.mime_type.clone(),
            byte_length: i64::try_from(plaintext_byte_length).unwrap_or(i64::MAX),
            content_sha256: plaintext_sha256.to_owned(),
            updated_at: now_iso.to_owned(),
            detached_at: None,
        },
    )?;
    if promoted
        && let Some(doc) = get_document(
            storage,
            crate::editing::DOCUMENTS_APP_KIND,
            &pending.local_id,
        )?
        && let Some(doc_id) = doc.document_id.as_deref().filter(|id| !id.is_empty())
    {
        let _ = record_attachment_slots(
            storage,
            crate::editing::DOCUMENTS_APP_KIND,
            &pending.local_id,
            doc_id,
            std::slice::from_ref(&pending.slot_id),
            now_iso,
        )?;
    }
    Ok(promoted)
}
