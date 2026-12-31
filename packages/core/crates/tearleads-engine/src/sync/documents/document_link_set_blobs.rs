//! Attachment blob content-key rewrapping helper for document link-set mutations.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::ML_KEM1024_PUBLIC_KEY_BYTES;
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::attachments::{
    BlobContentKeyTargetRef, parse_blob_wrapped_key_targets, unwrap_blob_content_key_from_targets,
    wrap_blob_content_key_targets,
};
use crate::sync::documents::document_link_set::attachments::{BoundAttachment, ProvenKeys};
use crate::sync::documents::document_stale_heal_support::VerifiedDocWrapTarget;
use crate::sync::ids::{BlobId, DocumentId};
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::transport::http::SyncHttpClient;

#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn wrap_missing_blob_targets<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    caller_keys: &CallerUnwrapKeys,
    doc_proj: &Value,
    document_id: &str,
    organization_id: &str,
    attachment: &BoundAttachment,
    proven: &mut ProvenKeys,
    missing_targets: &[&VerifiedDocWrapTarget],
    retained_key: Option<&Zeroizing<[u8; 32]>>,
    collected_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    hydrated_history: &mut bool,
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
        DocumentId::new(document_id),
        &wrapped_targets,
        collected_keks,
    ) {
        Ok(dek) => dek,
        Err(_) if !*hydrated_history => {
            *hydrated_history = true;
            if let Some(auth_paths) = doc_proj
                .get("authorizingContainerPaths")
                .and_then(Value::as_array)
            {
                for auth_path in auth_paths {
                    let _ = crate::sync::runner::executor_keys::unwrap_and_cache_container_keks(
                        storage,
                        client,
                        crypto,
                        auth_path,
                        caller_keys,
                        collected_keks,
                        true,
                    );
                }
            }
            unwrap_blob_content_key_from_targets(
                BlobId::new(&binding.blob_id),
                binding.content_key_epoch,
                &binding.binding_id,
                DocumentId::new(document_id),
                &wrapped_targets,
                collected_keks,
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
    proven.check(client, crypto, organization_id, attachment, &blob_dek)?;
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
            document_id: document_id.to_owned(),
            container_id: t.id.clone(),
            container_manifest_hash: t.manifest_hash.clone(),
            container_key_epoch_id: t.key_epoch_id.clone(),
            container_key_epoch: t.key_epoch,
        });
    }
    wrap_blob_content_key_targets(
        rng,
        &binding.blob_id,
        binding.content_key_epoch,
        &blob_dek,
        &target_refs,
        &pk_map,
    )
}

#[cfg(test)]
#[path = "document_link_set_blobs_tests.rs"]
mod tests;
