//! Attachment blob content-key rewrapping helper for document link-set mutations.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::ML_KEM1024_PUBLIC_KEY_BYTES;
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::attachments::{
    BlobAttachmentSummaryWire, BlobContentKeyTargetRef, parse_blob_wrapped_key_targets,
    unwrap_blob_content_key_from_targets, wrap_blob_content_key_targets,
};
use crate::sync::documents::document_link_set::attachments::{BoundAttachment, ProvenKeys};
use crate::sync::documents::document_link_set_load::VerifiedLinkSetDocument;
use crate::sync::documents::document_link_set_parse::doc_authorizing_paths;
use crate::sync::documents::document_stale_heal_support::VerifiedDocWrapTarget;
use crate::sync::ids::{BlobId, DocumentId, OrganizationId};
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;

/// Document and organization scope for attachment blob rewrapping during link-set changes.
#[derive(Clone, Copy)]
pub(in crate::sync) struct BlobRewrapTarget<'a> {
    pub(in crate::sync) document_id: DocumentId<'a>,
    pub(in crate::sync) organization_id: OrganizationId<'a>,
}

/// Mutable rewrap caches threaded across attachments in one link-set pass.
pub(in crate::sync) struct BlobRewrapState<'a> {
    pub(in crate::sync) proven: &'a mut ProvenKeys,
    pub(in crate::sync) collected_keks:
        &'a mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    pub(in crate::sync) hydrated_history: &'a mut bool,
}

pub(in crate::sync::documents) fn wrap_missing_blob_targets<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    target: BlobRewrapTarget<'_>,
    doc_proj: &VerifiedLinkSetDocument,
    attachment: &BoundAttachment,
    missing_targets: &[&VerifiedDocWrapTarget],
    retained_key: Option<&Zeroizing<[u8; 32]>>,
    state: &mut BlobRewrapState<'_>,
) -> Result<Vec<Value>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let binding = attachment.listed();
    let raw_targets = binding
        .content_key_bundle
        .get("targets")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let wrapped_targets = parse_blob_wrapped_key_targets(raw_targets);
    let blob_dek = match unwrap_blob_content_key_from_targets(
        BlobId::new(&binding.blob_id),
        binding.content_key_epoch,
        &binding.binding_id,
        target.document_id,
        &wrapped_targets,
        state.collected_keks,
    ) {
        Ok(dek) => dek,
        Err(_) if !*state.hydrated_history => {
            *state.hydrated_history = true;
            let caller_keys = ports.exec.caller_keys();
            for auth_path in doc_authorizing_paths(doc_proj.as_raw()) {
                let _ = crate::sync::runner::executor_keys::unwrap_and_cache_container_keks(
                    ports.storage,
                    ports.client,
                    ports.crypto,
                    crate::sync::executor::VerifiedContainerProjectionRef::from_verified(auth_path),
                    caller_keys,
                    state.collected_keks,
                    true,
                );
            }
            unwrap_blob_content_key_from_targets(
                BlobId::new(&binding.blob_id),
                binding.content_key_epoch,
                &binding.binding_id,
                target.document_id,
                &wrapped_targets,
                state.collected_keks,
            )?
        }
        Err(err) => return Err(err),
    };
    if let Some(expected) = retained_key
        && **expected != *blob_dek
    {
        return Err(SyncError::crypto(
            "blob content-key targets unwrap to conflicting keys",
        ));
    }
    state.proven.check(
        ports.client,
        ports.crypto,
        target.organization_id.as_str(),
        attachment,
        &blob_dek,
    )?;
    let mut target_refs = Vec::with_capacity(missing_targets.len());
    let mut pk_map = tearleads_core::canonical::StringMap::new();
    for t in missing_targets {
        let pk_bytes = decode_canonical_base64(t.public_key.for_wrapping()?)
            .filter(|b| b.len() == ML_KEM1024_PUBLIC_KEY_BYTES)
            .ok_or_else(|| {
                SyncError::Crypto(format!(
                    "invalid containerKeyPublicKey for blob rewrap target {}",
                    t.id
                ))
            })?;
        let _ = pk_map.insert(t.key_epoch_id.clone(), pk_bytes);
        target_refs.push(BlobContentKeyTargetRef {
            binding_id: binding.binding_id.clone(),
            document_id: target.document_id.as_str().to_owned(),
            container_id: t.id.clone(),
            container_manifest_hash: t.manifest_hash.clone(),
            container_key_epoch_id: t.key_epoch_id.clone(),
            container_key_epoch: t.key_epoch,
        });
    }
    wrap_blob_content_key_targets(
        ports.rng,
        &binding.blob_id,
        binding.content_key_epoch,
        &blob_dek,
        &target_refs,
        &pk_map,
    )
}

pub(in crate::sync) struct RetainedBlobTarget {
    pub(in crate::sync) envelope: Value,
    pub(in crate::sync) unwrapped: Option<Zeroizing<[u8; 32]>>,
}

pub(in crate::sync) fn find_retained_blob_target(
    binding: &BlobAttachmentSummaryWire,
    document_id: &str,
    target: &VerifiedDocWrapTarget,
    collected_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Option<RetainedBlobTarget>, SyncError> {
    let matches_target = |cand: &Value| {
        cand.get("bindingId").and_then(Value::as_str) == Some(binding.binding_id.as_str())
            && cand.get("documentId").and_then(Value::as_str) == Some(document_id)
            && cand.get("containerId").and_then(Value::as_str) == Some(target.id.as_str())
            && cand.get("containerKeyEpochId").and_then(Value::as_str)
                == Some(target.key_epoch_id.as_str())
    };
    // Only retain targets committed in the verified `blobKekTargets` projection.
    let anchored = binding
        .blob_kek_targets
        .get("targets")
        .and_then(Value::as_array)
        .is_some_and(|arr| arr.iter().any(matches_target));
    if !anchored {
        return Ok(None);
    }
    let Some(arr) = binding
        .content_key_bundle
        .get("targets")
        .and_then(Value::as_array)
    else {
        return Ok(None);
    };
    let mut matched: Option<&Value> = None;
    for cand in arr.iter().filter(|cand| matches_target(cand)) {
        if matched.is_some() {
            return Err(SyncError::crypto(
                "duplicate attachment content-key target envelope",
            ));
        }
        matched = Some(cand);
    }
    let Some(cand) = matched else {
        return Ok(None);
    };
    let unwrapped = if collected_keks.contains_key(&target.key_epoch_id) {
        let parsed = parse_blob_wrapped_key_targets(std::slice::from_ref(cand));
        Some(unwrap_blob_content_key_from_targets(
            BlobId::new(&binding.blob_id),
            binding.content_key_epoch,
            &binding.binding_id,
            DocumentId::new(document_id),
            &parsed,
            collected_keks,
        )?)
    } else {
        None
    };
    let mut cloned = cand.clone();
    if let Some(obj) = cloned.as_object_mut() {
        obj.insert(
            "containerManifestHash".to_owned(),
            Value::String(target.manifest_hash.clone()),
        );
        obj.insert(
            "containerKeyEpoch".to_owned(),
            Value::from(target.key_epoch),
        );
    }
    Ok(Some(RetainedBlobTarget {
        envelope: cloned,
        unwrapped,
    }))
}

#[cfg(test)]
#[path = "document_link_set_blobs_tests.rs"]
mod tests;
