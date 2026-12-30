//! Verified attachment blob hydration (`hydrate.ts` parity, enforcing
//! `AttachmentContentIdentity.tla` and `AttachmentKeyReachability.tla`).

use std::collections::VecDeque;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::blobs::BlobStorePort;

use super::super::document_sync_wire::DocumentWriteAuthorizationEvidence;
use super::super::http::SyncHttpClient;
use super::super::{SyncError, hex_lower};
use super::envelope::decrypt_blob_v2_bytes;
use super::keys::unwrap_blob_content_key_from_targets;
use super::local_files::{HeldSlots, missing_blob_binding_key, store_downloaded_file};
use super::verify::{AttachmentBindingVerifyInput, verify_attachment_binding_and_write_header};
use super::wire_http::{download_encrypted_blob_bytes, list_document_attachments};
use super::wire_types::BlobAttachmentSummaryWire;

/// Slot metadata from the document's Loro content used during hydration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentAttachmentSlotIntent {
    /// Attachment slot ID.
    pub slot_id: String,
    /// Optional MIME type.
    pub mime_type: Option<String>,
    /// Expected plaintext SHA-256 recorded in the document's Loro state.
    pub content_sha256: String,
    /// Optional max encrypted size bound for bounded download protection.
    pub max_encrypted_bytes: Option<u64>,
}

/// One verified hydrated attachment persisted into `BlobStorePort` & SQLite projection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HydratedAttachmentResult {
    /// Attachment slot ID.
    pub slot_id: String,
    /// Server blob ID.
    pub blob_id: String,
    /// Local `BlobStorePort` storage key (`blob-<blobId>`).
    pub storage_key: String,
    /// Plaintext byte length.
    pub byte_length: u64,
    /// Plaintext SHA-256 digest.
    pub content_sha256: String,
    /// `true` iff served bytes were validly signed but differed from `intent.content_sha256`
    /// on an empty slot (`AttachmentContentIdentity.tla`: never replaces a held copy).
    pub intent_mismatch: bool,
}

/// Parameters for [`hydrate_document_attachments`].
pub struct HydrateAttachmentsInput<'a> {
    /// Local document ID.
    pub local_id: &'a str,
    /// Server document ID.
    pub document_id: &'a str,
    /// Owning organization ID.
    pub organization_id: &'a str,
    /// Attachment slots currently referenced by the document's Loro content.
    pub slots: &'a [DocumentAttachmentSlotIntent],
    /// Local storage keys already held by slot (`slot_id -> (storage_key, Option<blob_id>)`).
    pub held_slots: &'a tearleads_core::canonical::StringMap<(String, Option<String>)>,
    /// Verified document write authorization evidence (containers + link-set manifest).
    pub document_authorization: &'a DocumentWriteAuthorizationEvidence,
    /// Trusted ML-DSA-87 public keys for verifying binding events & write headers.
    pub signer_public_keys: &'a super::super::WriterKeyMap,
    /// Unwrapped container KEKs keyed by `containerKeyEpochId`.
    pub container_keks_by_epoch_id: &'a tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    /// Set of rejected `"{slot_id}\0{binding_id}\0{content_sha256}"` keys protecting a held copy.
    pub rejected_served_bindings: &'a mut StringSet,
    /// Current ISO-8601 timestamp.
    pub now_iso: &'a str,
}

impl std::fmt::Debug for HydrateAttachmentsInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HydrateAttachmentsInput")
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .field("organization_id", &self.organization_id)
            .field("slot_count", &self.slots.len())
            .field("held_slot_count", &self.held_slots.len())
            .field("kek_count", &self.container_keks_by_epoch_id.len())
            .field("container_keks_by_epoch_id", &"[REDACTED]")
            .field("now_iso", &self.now_iso)
            .finish_non_exhaustive()
    }
}

/// Downloads, cryptographically verifies (binding event, anchored `WriteHeader`,
/// `ciphertextHash`, wrap targets), decrypts, checks content intent, and persists
/// missing or updated attachment blobs for a document.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, verification refusal, AEAD failure, or I/O error.
pub fn hydrate_document_attachments<S, H, K, B, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    blob_store: &mut B,
    crypto: &C,
    input: HydrateAttachmentsInput<'_>,
) -> Result<Vec<HydratedAttachmentResult>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let doc_auth = input.document_authorization.clone();
    hydrate_document_attachments_with_authorizations(
        storage,
        client,
        blob_store,
        crypto,
        input,
        |_manifest_hash| Ok(doc_auth.clone()),
    )
}

/// Variant of [`hydrate_document_attachments`] that resolves a per-binding
/// [`DocumentWriteAuthorizationEvidence`] from each binding's cited
/// `document_manifest_hash` (supporting attachments bound before subsequent
/// document link-set epochs).
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, authorization lookup failure,
/// verification refusal, AEAD failure, or I/O error.
pub fn hydrate_document_attachments_with_authorizations<S, H, K, B, C, F>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    blob_store: &mut B,
    crypto: &C,
    input: HydrateAttachmentsInput<'_>,
    mut resolve_authorization: F,
) -> Result<Vec<HydratedAttachmentResult>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    F: FnMut(&str) -> Result<DocumentWriteAuthorizationEvidence, SyncError>,
{
    let mut input = input;
    let bindings = list_document_attachments(storage, client, input.document_id)?;
    let mut results = Vec::new();
    for slot in input.slots {
        let Some(binding) = bindings.iter().find(|b| b.slot_id == slot.slot_id) else {
            continue;
        };
        if !should_hydrate_slot(
            slot,
            binding,
            input.held_slots,
            input.rejected_served_bindings,
        ) {
            continue;
        }
        let binding_auth = resolve_authorization(&binding.document_manifest_hash)?;
        if let Some(hydrated) = hydrate_one_slot(
            storage,
            client,
            blob_store,
            crypto,
            slot,
            binding,
            &binding_auth,
            &mut input,
        )? {
            results.push(hydrated);
        }
    }
    Ok(results)
}

#[allow(clippy::too_many_arguments)]
fn hydrate_one_slot<S, H, K, B, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    blob_store: &mut B,
    crypto: &C,
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    document_authorization: &DocumentWriteAuthorizationEvidence,
    input: &mut HydrateAttachmentsInput<'_>,
) -> Result<Option<HydratedAttachmentResult>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let _verified_write_targets =
        verify_attachment_binding_and_write_header(&AttachmentBindingVerifyInput {
            binding_id: &binding.binding_id,
            blob_id: &binding.blob_id,
            document_id: input.document_id,
            slot_id: &slot.slot_id,
            previous_binding_id: binding.previous_binding_id.as_deref(),
            document_manifest_hash: &binding.document_manifest_hash,
            organization_id: input.organization_id,
            binding_event_bundle: &binding.binding_event,
            write_header: &binding.write_header,
            content_key_epoch: binding.content_key_epoch,
            blob_kek_targets: &binding.blob_kek_targets,
            write_authorization: &binding.write_authorization,
            document_authorization,
            signer_public_keys: input.signer_public_keys,
        })?;
    let (_desc, encrypted_bytes) =
        download_encrypted_blob_bytes(client, &binding.blob_id, slot.max_encrypted_bytes)?;
    let actual_ct_sha = hex_lower(&sha256_bytes(&encrypted_bytes));
    if binding
        .write_header
        .get("ciphertextHash")
        .and_then(Value::as_str)
        != Some(actual_ct_sha.as_str())
    {
        return Err(SyncError::crypto(
            "attachment writeHeader ciphertextHash does not match downloaded blob",
        ));
    }
    let plaintext = decrypt_verified_binding_bytes(crypto, binding, input, &encrypted_bytes)?;
    let content_sha256 = hex_lower(&sha256_bytes(&plaintext));
    let intent_mismatch = content_sha256 != slot.content_sha256;
    if intent_mismatch && input.held_slots.contains_key(&slot.slot_id) {
        input.rejected_served_bindings.insert(rejected_binding_key(
            &slot.slot_id,
            &binding.binding_id,
            &slot.content_sha256,
        ));
        return Ok(None);
    }
    let storage_key = format!("blob-{}", binding.blob_id);
    let held_key = input.held_slots.get(&slot.slot_id).map(|(k, _)| k.as_str());
    store_downloaded_file(
        storage,
        blob_store,
        held_key,
        &AttachmentBlobProjectionRecord {
            local_id: input.local_id.to_owned(),
            slot_id: slot.slot_id.clone(),
            blob_id: Some(binding.blob_id.clone()),
            storage_key: storage_key.clone(),
            mime_type: slot.mime_type.clone(),
            byte_length: i64::try_from(plaintext.len()).unwrap_or(i64::MAX),
            content_sha256: content_sha256.clone(),
            updated_at: input.now_iso.to_owned(),
            detached_at: None,
        },
        &plaintext,
    )?;
    crate::sync::provenance::blob_records::record_verified_wire_binding(
        storage,
        binding,
        input.document_id,
        Some(input.local_id),
    )?;
    Ok(Some(HydratedAttachmentResult {
        slot_id: slot.slot_id.clone(),
        blob_id: binding.blob_id.clone(),
        storage_key,
        byte_length: u64::try_from(plaintext.len()).unwrap_or(u64::MAX),
        content_sha256,
        intent_mismatch,
    }))
}

pub(crate) fn decrypt_verified_binding_bytes<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    binding: &BlobAttachmentSummaryWire,
    input: &HydrateAttachmentsInput<'_>,
    encrypted_bytes: &[u8],
) -> Result<Zeroizing<Vec<u8>>, SyncError> {
    if binding
        .content_key_bundle
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        != Some(u64::from(binding.content_key_epoch))
    {
        return Err(SyncError::Crypto(
            "attachment contentKeyBundle targetHash or epoch disagreed with verified targets"
                .to_owned(),
        ));
    }
    let claimed_target_hash = binding
        .content_key_bundle
        .get("targetHash")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::crypto("contentKeyBundle missing targetHash"))?;
    let targets_arr = binding
        .content_key_bundle
        .get("targets")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::crypto("contentKeyBundle missing targets"))?;
    let mut target_refs = Vec::with_capacity(targets_arr.len());
    for entry in targets_arr {
        let obj = entry
            .as_object()
            .ok_or_else(|| SyncError::crypto("contentKeyBundle target must be object"))?;
        let req_str = |k: &str| {
            obj.get(k)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| SyncError::Crypto(format!("contentKeyBundle target missing {k}")))
        };
        let ep_u64 = obj
            .get("containerKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| {
                SyncError::crypto("contentKeyBundle target invalid containerKeyEpoch")
            })?;
        target_refs.push(super::keys::BlobContentKeyTargetRef {
            binding_id: req_str("bindingId")?.to_owned(),
            document_id: req_str("documentId")?.to_owned(),
            container_id: req_str("containerId")?.to_owned(),
            container_manifest_hash: req_str("containerManifestHash")?.to_owned(),
            container_key_epoch_id: req_str("containerKeyEpochId")?.to_owned(),
            container_key_epoch: u32::try_from(ep_u64)
                .map_err(|_| SyncError::crypto("containerKeyEpoch exceeds u32"))?,
        });
    }
    if super::keys::compute_blob_target_hash(&target_refs)? != claimed_target_hash {
        return Err(SyncError::Crypto(
            "attachment contentKeyBundle targetHash or epoch disagreed with verified targets"
                .to_owned(),
        ));
    }
    let blob_dek = unwrap_blob_content_key_from_targets(
        &binding.blob_id,
        binding.content_key_epoch,
        &binding.binding_id,
        input.document_id,
        targets_arr,
        input.container_keks_by_epoch_id,
    )?;
    decrypt_blob_v2_bytes(
        crypto,
        &blob_dek,
        input.organization_id,
        &binding.blob_id,
        binding.content_key_epoch,
        encrypted_bytes,
    )
}

pub(crate) fn rejected_binding_key(
    slot_id: &str,
    binding_id: &str,
    content_sha256: &str,
) -> String {
    format!("{slot_id}\0{binding_id}\0{content_sha256}")
}

/// Pairs every slot that needs a download with the binding the server lists. A
/// binding recorded as `409 blob_bytes_missing` is skipped until its
/// `binding_id` or `content_sha256` changes (even across `retry_lost_files`);
/// other lost files eligible for retry in `held.lost` are tried once, and
/// otherwise `should_hydrate_slot` enforces `rejected_served_bindings`.
pub(crate) fn slots_to_hydrate(
    slots: &[DocumentAttachmentSlotIntent],
    bindings: &[BlobAttachmentSummaryWire],
    held: &HeldSlots,
    rejected: &StringSet,
) -> VecDeque<(DocumentAttachmentSlotIntent, BlobAttachmentSummaryWire)> {
    slots
        .iter()
        .filter_map(|slot| {
            let binding = bindings.iter().find(|b| b.slot_id == slot.slot_id)?;
            if rejected.contains(&missing_blob_binding_key(
                &slot.slot_id,
                &binding.binding_id,
                &slot.content_sha256,
            )) {
                return None;
            }
            let should_fetch = held.lost.contains_key(&slot.slot_id)
                || should_hydrate_slot(slot, binding, &held.by_slot_id, rejected);
            should_fetch.then(|| (slot.clone(), binding.clone()))
        })
        .collect()
}

pub(crate) fn should_hydrate_slot(
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    held_slots: &tearleads_core::canonical::StringMap<(String, Option<String>)>,
    rejected: &StringSet,
) -> bool {
    if rejected.contains(&rejected_binding_key(
        &slot.slot_id,
        &binding.binding_id,
        &slot.content_sha256,
    )) {
        return false;
    }
    let Some((_, held_blob_id)) = held_slots.get(&slot.slot_id) else {
        return true;
    };
    match held_blob_id {
        None => false,
        Some(local_bid) => local_bid != &binding.blob_id,
    }
}
