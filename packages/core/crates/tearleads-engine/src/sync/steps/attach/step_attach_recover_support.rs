//! Pure metadata pre-filtering, bounded size calculation, URL query encoding,
//! local-blob probe, durable persistence, and security-incident recording
//! helpers for [`crate::sync::steps::attach::step_attach_recover::RecoverDetachedAttachmentsStepMachine`].

use serde_json::Value;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, list_attachment_blob_projections,
    upsert_attachment_blob_projection, upsert_pending_attachment,
};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::unused_files::acknowledge_orphan_blob_reclaim;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::KeyingRefusalKind;

use crate::blobs::envelope::MAX_BLOB_HEADER_BYTES;
use crate::crdt::document_shape::list_document_attachments;

use crate::sync::attachments::{
    BlobAttachmentSummaryWire, compute_blob_chunk_count, compute_blob_content_metadata_hash,
    compute_blob_encrypted_byte_length, delete_unnamed_local_file, intact_file_length,
};
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::keys::crypto_blobs::{BLOB_CHUNK_SIZE_BYTES, BLOB_ENVELOPE_V2_MAGIC};
use crate::sync::steps::attach::step_attach_recover::RecoverDetachedTargetSlot;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::{SyncError, hex_lower, validate_path_segment};

/// Maximum recoverable detached bindings requested per page (`MAX_RECOVERABLE_DOCUMENT_ATTACHMENTS_PAGE_SIZE`).
pub(in crate::sync) const MAX_RECOVERABLE_PAGE_SIZE: usize = 100;
/// Maximum pages scanned per target slot (`50 * 100 = 5,000` detached bindings).
pub(in crate::sync) const MAX_RECOVERY_PAGES_PER_SLOT: usize = 50;

const BLOB_ENVELOPE_PREFIX_BYTES: usize = BLOB_ENVELOPE_V2_MAGIC.len() + 4;

/// Descending pagination cursor matching `listRecoverableDocumentAttachments`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) struct RecoverablePageCursor {
    pub(in crate::sync) after_binding_id: String,
    pub(in crate::sync) before_detached_at: String,
}

fn percent_encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        let unreserved = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(char::from(byte));
        } else {
            use std::fmt::Write as _;
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

pub(in crate::sync) fn build_recoverable_page_path(
    document_id: &str,
    slot_id: &str,
    cursor: Option<&RecoverablePageCursor>,
) -> Result<String, SyncError> {
    validate_path_segment(document_id, "documentId")?;
    let mut path = format!(
        "/documents/{document_id}/attachments/recoverable?limit={MAX_RECOVERABLE_PAGE_SIZE}&slotId={}",
        percent_encode_query_component(slot_id),
    );
    if let Some(c) = cursor {
        path.push_str("&afterBindingId=");
        path.push_str(&percent_encode_query_component(&c.after_binding_id));
        path.push_str("&beforeDetachedAt=");
        path.push_str(&percent_encode_query_component(&c.before_detached_at));
    }
    Ok(path)
}

pub(in crate::sync) fn build_recoverable_blob_path(
    document_id: &str,
    blob_id: &str,
    suffix: &str,
) -> Result<String, SyncError> {
    validate_path_segment(document_id, "documentId")?;
    validate_path_segment(blob_id, "blobId")?;
    Ok(format!(
        "/documents/{document_id}/attachments/recoverable/{blob_id}/{suffix}"
    ))
}

pub(in crate::sync) fn expected_max_encrypted_bytes(
    plaintext_byte_length: u64,
) -> Result<u64, SyncError> {
    let chunk_count = compute_blob_chunk_count(plaintext_byte_length, BLOB_CHUNK_SIZE_BYTES)?;
    compute_blob_encrypted_byte_length(
        BLOB_ENVELOPE_PREFIX_BYTES + MAX_BLOB_HEADER_BYTES,
        plaintext_byte_length,
        chunk_count,
    )
}

pub(in crate::sync) fn candidate_matches_target_metadata(
    target: &RecoverDetachedTargetSlot,
    binding: &BlobAttachmentSummaryWire,
) -> bool {
    let Some(header_metadata_hash) = binding
        .write_header
        .get("metadataHash")
        .and_then(Value::as_str)
    else {
        return false;
    };
    let Ok(chunk_count) = compute_blob_chunk_count(target.byte_length, BLOB_CHUNK_SIZE_BYTES)
    else {
        return false;
    };
    let Ok(expected) = compute_blob_content_metadata_hash(
        &binding.blob_id,
        target.byte_length,
        chunk_count,
        BLOB_CHUNK_SIZE_BYTES,
        binding.content_key_epoch,
    ) else {
        return false;
    };
    header_metadata_hash == expected
}

/// Checks whether verified matching plaintext bytes already live in the local
/// `BlobStorePort` (either under the slot's existing projection key or under
/// `blob-local-<sha256>`).
pub(in crate::sync) fn try_read_verified_local_blob<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    target: &RecoverDetachedTargetSlot,
) -> Result<Option<Vec<u8>>, SyncError> {
    let projections = list_attachment_blob_projections(deps.storage, local_id)?;
    let mut candidate_keys = Vec::with_capacity(2);
    if let Some(proj) = projections.iter().find(|p| p.slot_id == target.slot_id)
        && !proj.storage_key.is_empty()
    {
        candidate_keys.push(proj.storage_key.clone());
    }
    let canonical_key = format!("blob-local-{}", target.content_sha256);
    if !candidate_keys.iter().any(|k| k == &canonical_key) {
        candidate_keys.push(canonical_key);
    }
    let Some(blob_store) = deps.blob_store.as_deref_mut() else {
        return Err(SyncError::protocol(
            "detached attachment recovery missing blob store",
        ));
    };
    for key in candidate_keys {
        if let Ok(Some(bytes)) = blob_store.read_blob(&key)
            && u64::try_from(bytes.len()).ok() == Some(target.byte_length)
            && hex_lower(&sha256_bytes(&bytes)) == target.content_sha256
        {
            return Ok(Some(bytes));
        }
    }
    Ok(None)
}

/// Writes recovered verified plaintext to `blob-local-<contentSha256>`, upserts
/// `document_attachment_blob_projection` (`blob_id: None`, `detached_at: None`),
/// and enqueues `document_pending_attachments` so the next `AttachmentSync`
/// re-encrypts with current post-revocation container KEKs and binds under a
/// fresh server `blobId`. If the document names another file in the slot, only
/// the file is stored: the restore that follows changes the entry and the rows. Until
/// then no row names the file, so it leaves the queue of unused files here. That comes
/// before the write, so that an interruption leaves a file too many and not one too few.
pub(in crate::sync) fn persist_recovered_attachment_slot<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    target: &RecoverDetachedTargetSlot,
    plaintext: &[u8],
) -> Result<String, SyncError> {
    let storage_key = format!("blob-local-{}", target.content_sha256);
    let is_replaced = names_another_file(deps, local_id, target)?;
    if is_replaced {
        let _ = acknowledge_orphan_blob_reclaim(deps.storage, &storage_key)?;
    }
    let blob_store = deps
        .blob_store
        .as_deref_mut()
        .ok_or_else(|| SyncError::protocol("detached attachment recovery missing blob store"))?;
    // A damaged file under the key is written again.
    let already_exists =
        intact_file_length(blob_store, &storage_key, &target.content_sha256).is_some();
    if !already_exists {
        blob_store
            .write_blob(&storage_key, plaintext)
            .map_err(|e| crate::sync::attachments::map_blob_persist_err("recovered", e))?;
    }
    if is_replaced {
        return Ok(storage_key);
    }
    let byte_length = i64::try_from(plaintext.len()).unwrap_or(i64::MAX);
    let now_iso = deps.env.now_iso.to_owned();
    let persist_res = run_in_savepoint(deps.storage, "recover_detached_attach", |tx| {
        upsert_attachment_blob_projection(
            tx,
            &AttachmentBlobProjectionRecord {
                local_id: local_id.to_owned(),
                slot_id: target.slot_id.clone(),
                blob_id: None,
                storage_key: storage_key.clone(),
                mime_type: target.mime_type.clone(),
                byte_length,
                content_sha256: target.content_sha256.clone(),
                updated_at: now_iso.clone(),
                detached_at: None,
            },
        )?;
        upsert_pending_attachment(
            tx,
            &PendingAttachmentRecord {
                local_id: local_id.to_owned(),
                slot_id: target.slot_id.clone(),
                name: target.name.clone(),
                mime_type: target.mime_type.clone(),
                storage_key: storage_key.clone(),
                byte_length,
                content_sha256: target.content_sha256.clone(),
                created_at: now_iso,
                requeued: false,
                upload: None,
            },
        )?;
        Ok(())
    });
    if let Err(err) = persist_res {
        if !already_exists {
            delete_unnamed_local_file(deps.storage, blob_store, &storage_key);
        }
        return Err(err.into());
    }
    Ok(storage_key)
}

fn names_another_file<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    target: &RecoverDetachedTargetSlot,
) -> Result<bool, SyncError> {
    let app_kind = deps.exec.default_app_kind().to_owned();
    let peer_id = deps
        .exec
        .peer_id_for_document(deps.storage, &app_kind, local_id)?;
    let recon = reconstruct_document_from_storage(deps.storage, &app_kind, local_id, peer_id)?;
    Ok(list_document_attachments(&recon.doc).iter().any(|entry| {
        entry.slot_id == target.slot_id && entry.content_sha256 != target.content_sha256
    }))
}

/// Returns `true` when `err` is a local SQLite or storage-full failure that
/// must abort recovery rather than being skipped as an untrusted candidate.
pub(in crate::sync) fn is_fatal_recovery_error(err: &SyncError) -> bool {
    matches!(err, SyncError::Repo(_)) || err.is_storage_full()
}

/// Records a local security incident when a recoverable candidate fails
/// cryptographic verification (tampered write header, binding event, or
/// ciphertext), matching `recoverDetached.ts`.
pub(in crate::sync) fn maybe_record_candidate_incident<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    organization_id: &str,
    blob_id: &str,
    err: &SyncError,
) {
    let code = match err {
        SyncError::Keying(refusal) => match refusal.kind {
            KeyingRefusalKind::Verification(c) => Some(c.as_str()),
            KeyingRefusalKind::PrincipalPolicyValidation(c) => Some(c.as_str()),
            KeyingRefusalKind::Error => Some("verification_failed"),
        },
        SyncError::Crypto(_) => Some("crypto_verification_failed"),
        _ => None,
    };
    let Some(code) = code else {
        return;
    };
    let _ = append_security_incident(
        deps.storage,
        &SecurityIncidentWrite {
            trust_domain: Some(deps.env.api_origin.to_owned()),
            code: code.to_owned(),
            operation: "recover_detached_attachment".to_owned(),
            object_kind: "blob".to_owned(),
            object_id: Some(blob_id.to_owned()),
            organization_id: Some(organization_id.to_owned()),
            evidence_hashes: tearleads_core::canonical::StringMap::new(),
            detected_at: deps.env.now_iso.to_owned(),
            last_detected_at: deps.env.now_iso.to_owned(),
            occurrence_count: 1,
        },
    );
}
