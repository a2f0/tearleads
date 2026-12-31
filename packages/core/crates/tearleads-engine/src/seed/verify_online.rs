//! Online attachment binding and hydration verification (`verifySeedDownloads.ts` parity).

use tearleads_core::canonical::{StringMap, StringSet};

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_attachment_blob_projections,
};
use zeroize::Zeroizing;

use crate::blobs::BlobStorePort;
use crate::sync::SyncError;
use crate::sync::attachments::{
    BlobAttachmentSummaryWire, DocumentAttachmentSlotIntent, HydrateAttachmentsInput,
    hydrate_document_attachments_with_authorizations,
    list_document_attachments as list_remote_document_attachments,
};
use crate::sync::document_sync_wire::DocumentWriteAuthorizationEvidence;
use crate::sync::http::SyncHttpClient;

use super::SeedError;
use super::documents::{
    PreparedAttachment, SeedDocument, append_note_addition, pending_file_addition_with_row_ids,
};
use super::ordered_json::OrderedFields;
use super::spec::{SeedFileAddition, SeedNoteAddition};
use super::verify::verify_seed_bytes;

/// Checks that remote attachment bindings match expected slots and locally
/// persisted non-detached blob projections 1-to-1, returning `slot_id -> storage_key`
/// (`verifiedSeedStorageKeys`).
///
/// # Errors
/// Returns [`SeedError::VerificationFailed`] if any slot is missing, duplicated,
/// or mismatched.
pub fn verified_seed_storage_keys(
    label: &str,
    expected_slots: &[&str],
    bindings: &[BlobAttachmentSummaryWire],
    held: &[AttachmentBlobProjectionRecord],
) -> Result<StringMap<String>, SeedError> {
    let mut remaining =
        tearleads_core::canonical::StringSet::from_iter(expected_slots.iter().copied());
    let by_slot = tearleads_core::canonical::StringMap::from_pairs(
        held.iter()
            .filter(|row| row.detached_at.is_none())
            .map(|row| (row.slot_id.clone(), row)),
    );
    let mut storage_keys = StringMap::new();
    for binding in bindings {
        if !remaining.remove(binding.slot_id.as_str()) {
            return Err(SeedError::VerificationFailed(format!(
                "Attachment bindings differ: {label}"
            )));
        }
        let Some(&copy) = by_slot.get(binding.slot_id.as_str()) else {
            return Err(SeedError::VerificationFailed(format!(
                "Attachment bindings differ: {label}"
            )));
        };
        if copy.blob_id.as_deref() != Some(binding.blob_id.as_str()) {
            return Err(SeedError::VerificationFailed(format!(
                "Attachment bindings differ: {label}"
            )));
        }
        storage_keys.insert(binding.slot_id.clone(), copy.storage_key.clone());
    }
    if !remaining.is_empty() {
        return Err(SeedError::VerificationFailed(format!(
            "Attachment bindings differ: {label}"
        )));
    }
    Ok(storage_keys)
}

/// Document identity and expected attachments for online attachment verification.
pub struct OnlineAttachmentVerifyTarget<'a> {
    /// Local document ID in SQLite.
    pub local_id: &'a str,
    /// Server document ID.
    pub document_id: &'a str,
    /// Owning organization ID.
    pub organization_id: &'a str,
    /// Continuity fixture key used in error diagnostics.
    pub fixture_key: &'a str,
    /// Expected attachments prepared from the Continuity dataset.
    pub prepared: &'a [PreparedAttachment],
}

/// Verifies attachment bindings and downloads/hydrates every attachment for a
/// synced document via `sync::attachments::list_document_attachments` and
/// `hydrate_document_attachments`, checking SHA-256 and every plaintext byte.
///
/// # Errors
/// Returns [`SeedError`] on missing binding, signature/decryption refusal, or
/// byte mismatch.
pub fn verify_document_attachments_online<S, B, H, K, C>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    target: &OnlineAttachmentVerifyTarget<'_>,
    auth: OnlineAttachmentVerifyAuth<'_>,
) -> Result<u64, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    verify_document_attachments_online_with_resolver(
        storage,
        blob_store,
        sync_client,
        crypto,
        target,
        auth,
        |_manifest_hash| Ok(auth.document_authorization.clone()),
    )
}

impl std::fmt::Debug for OnlineAttachmentVerifyTarget<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OnlineAttachmentVerifyTarget")
            .field("document_id", &self.document_id)
            .field("fixture_key", &self.fixture_key)
            .finish_non_exhaustive()
    }
}

/// Authorization evidence, verification keys, and clock context for online
/// attachment verification.
#[derive(Clone, Copy)]
pub struct OnlineAttachmentVerifyAuth<'a> {
    /// Current document write authorization evidence.
    pub document_authorization: &'a DocumentWriteAuthorizationEvidence,
    /// Trusted writer signing public keys indexed by writer identity.
    pub signer_public_keys: &'a crate::sync::WriterKeyMap,
    /// Known container KEKs indexed by container key epoch ID.
    pub container_keks_by_epoch_id: &'a tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    /// Current UTC ISO-8601 timestamp for hydration metadata.
    pub now_iso: &'a str,
}

/// Variant of [`verify_document_attachments_online`] that resolves a
/// per-binding [`DocumentWriteAuthorizationEvidence`] by each binding's cited
/// `document_manifest_hash`, supporting documents whose attachments were bound
/// prior to subsequent link-set epochs (e.g. `linkedDocuments`).
///
/// # Errors
/// Returns [`SeedError`] on missing binding, authorization lookup failure,
/// signature/decryption refusal, or byte mismatch.
pub fn verify_document_attachments_online_with_resolver<S, B, H, K, C, F>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    target: &OnlineAttachmentVerifyTarget<'_>,
    auth: OnlineAttachmentVerifyAuth<'_>,
    resolve_authorization: F,
) -> Result<u64, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    F: FnMut(&str) -> Result<DocumentWriteAuthorizationEvidence, SyncError>,
{
    let slots: Vec<DocumentAttachmentSlotIntent> = target
        .prepared
        .iter()
        .map(|att| DocumentAttachmentSlotIntent {
            slot_id: att.intent.slot_id.clone(),
            mime_type: att.intent.mime_type.clone(),
            content_sha256: att.intent.content_sha256.clone(),
            max_encrypted_bytes: None,
        })
        .collect();
    let held_before = list_attachment_blob_projections(storage, target.local_id)?;
    let held_map = tearleads_core::canonical::StringMap::from_pairs(
        held_before
            .iter()
            .filter(|r| r.detached_at.is_none())
            .map(|r| {
                (
                    r.slot_id.clone(),
                    (r.storage_key.clone(), r.blob_id.clone()),
                )
            }),
    );
    let mut rejected = StringSet::new();
    let _ = hydrate_document_attachments_with_authorizations(
        storage,
        sync_client,
        blob_store,
        crypto,
        HydrateAttachmentsInput {
            local_id: target.local_id,
            document_id: target.document_id,
            organization_id: target.organization_id,
            slots: &slots,
            held_slots: &held_map,
            document_authorization: auth.document_authorization,
            signer_public_keys: auth.signer_public_keys,
            container_keks_by_epoch_id: auth.container_keks_by_epoch_id,
            rejected_served_bindings: &mut rejected,
            now_iso: auth.now_iso,
        },
        resolve_authorization,
    )?;

    let remote_bindings =
        list_remote_document_attachments(storage, sync_client, target.document_id)?;
    let held_after = list_attachment_blob_projections(storage, target.local_id)?;
    let expected_slot_ids: Vec<&str> = target
        .prepared
        .iter()
        .map(|p| p.intent.slot_id.as_str())
        .collect();
    let storage_keys = verified_seed_storage_keys(
        target.fixture_key,
        &expected_slot_ids,
        &remote_bindings,
        &held_after,
    )?;
    let mut total_bytes = 0_u64;
    for att in target.prepared {
        let label = format!("{} / {}", target.fixture_key, att.intent.name);
        let Some(storage_key) = storage_keys.get(&att.intent.slot_id) else {
            return Err(SeedError::VerificationFailed(format!(
                "Attachment storage key differs: {label}"
            )));
        };
        let Some(source) = blob_store.open_byte_source(storage_key)? else {
            return Err(SeedError::VerificationFailed(format!(
                "Missing attachment bytes: {label}"
            )));
        };
        verify_seed_bytes(&*source, &att.bytes, &label)?;
        total_bytes += att.intent.byte_length;
    }
    Ok(total_bytes)
}

pub(super) fn apply_expected_note_additions(
    base: &SeedDocument,
    additions: &[SeedNoteAddition],
) -> SeedDocument {
    let mut expected = base.clone();
    let mut text = expected.text.unwrap_or_default();
    for add in additions {
        if let Some(next) = append_note_addition(&text, &add.text) {
            text = next;
        }
    }
    expected.text = Some(text);
    expected
}

impl std::fmt::Debug for OnlineAttachmentVerifyAuth<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OnlineAttachmentVerifyAuth")
            .field("now_iso", &self.now_iso)
            .finish_non_exhaustive()
    }
}

pub(super) fn apply_expected_file_additions(
    base: &SeedDocument,
    additions: &[SeedFileAddition],
    relative_row_keys: &[String],
) -> SeedDocument {
    let mut expected = base.clone();
    let mut fields: StringMap<String> = expected
        .fields
        .take()
        .map(|f| StringMap::from_pairs(f.iter().map(|(k, v)| (k.to_owned(), v.to_owned()))))
        .unwrap_or_default();
    let mut rows: Vec<StringMap<String>> = expected
        .rows
        .take()
        .unwrap_or_default()
        .into_iter()
        .map(|r| StringMap::from_pairs(r.iter().map(|(k, v)| (k.to_owned(), v.to_owned()))))
        .collect();
    let empty_ids = StringSet::new();
    for (idx, add) in additions.iter().enumerate() {
        let later = additions.get(idx + 1..).unwrap_or(&[]);
        if let Some(pending) = pending_file_addition_with_row_ids(
            &fields,
            &rows,
            &empty_ids,
            &[],
            add,
            later,
            relative_row_keys,
        ) {
            for (k, v) in pending.fields.iter() {
                fields.insert(k.to_owned(), v.to_owned());
            }
            for r in pending.rows {
                rows.push(StringMap::from_pairs(
                    r.iter().map(|(k, v)| (k.to_owned(), v.to_owned())),
                ));
            }
        }
    }
    expected.fields = if fields.is_empty() {
        None
    } else {
        let mut out = OrderedFields::new();
        for (k, v) in fields {
            out.insert(k, v);
        }
        Some(out)
    };
    expected.rows = if rows.is_empty() {
        None
    } else {
        Some(
            rows.into_iter()
                .map(|r| {
                    let mut out = OrderedFields::new();
                    for (k, v) in r {
                        out.insert(k, v);
                    }
                    out
                })
                .collect(),
        )
    };
    expected
}
