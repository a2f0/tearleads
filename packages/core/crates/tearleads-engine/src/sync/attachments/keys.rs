//! Blob content-key target/access-manifest hashing and ML-KEM-1024 container
//! public-key wrapping & unwrapping (`wrapBlobContentKey` / `unwrapBlobContentKey`).

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::CanonicalJson;
use tearleads_core::envelope::content_key::{unwrap_content_key, wrap_content_key};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::container::kek::{
    blob_access_manifest_hash, blob_content_key_target_hash,
};
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{ML_KEM1024_PUBLIC_KEY_BYTES, ml_kem1024_is_valid_public_key};
use zeroize::Zeroizing;

use super::super::crypto::{canonical_domain_bytes, canonical_obj, canonical_u64};
use super::super::crypto_kek::derive_container_kek_wrapping_key_pair;
use super::super::ids::{BlobId, ContainerId, DocumentId, OrganizationId};
use super::super::{SyncError, artifact_from_json, hex_lower};
use super::wire_types::BlobWrappedKeyTarget;

/// Wire suite for ML-KEM-1024 blob content-key wraps.
pub const BLOB_CONTENT_KEY_KEM_WRAP_SUITE: &str =
    "tearleads.blob.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek";

const CONTENT_KEY_KEM_WRAP_AAD_DOMAIN: &str = "tearleads.content-key-kem-wrap.aad";

/// One blob content-key target reference (`BlobContentKeyTarget`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobContentKeyTargetRef {
    /// Binding identifier.
    pub binding_id: String,
    /// Document identifier.
    pub document_id: String,
    /// Target container identifier.
    pub container_id: String,
    /// Target container manifest hash.
    pub container_manifest_hash: String,
    /// Target container key epoch ID.
    pub container_key_epoch_id: String,
    /// Positive container key epoch number.
    pub container_key_epoch: u32,
}

impl BlobContentKeyTargetRef {
    /// Serializes this target to canonical wire JSON.
    #[must_use]
    pub fn to_json(&self) -> Value {
        crate::json_obj! {
            "bindingId": &self.binding_id,
            "documentId": &self.document_id,
            "containerId": &self.container_id,
            "containerManifestHash": &self.container_manifest_hash,
            "containerKeyEpochId": &self.container_key_epoch_id,
            "containerKeyEpoch": self.container_key_epoch,
        }
    }
}

/// Computes `computeBlobContentKeyTargetHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if targets are invalid or duplicated.
pub fn compute_blob_target_hash(targets: &[BlobContentKeyTargetRef]) -> Result<String, SyncError> {
    let arr = Value::Array(
        targets
            .iter()
            .map(BlobContentKeyTargetRef::to_json)
            .collect(),
    );
    let art = artifact_from_json(&arr)?;
    let digest = read_artifact(Some(&art), "blobTargets", blob_content_key_target_hash)??;
    Ok(hex_lower(&digest))
}

/// Typed inputs for computing a v1 `blobAccessManifestHash` via `tearleads-core`.
#[derive(Debug, Clone, Copy)]
pub struct BlobAccessManifestInput<'a> {
    /// Target blob ID.
    pub blob_id: BlobId<'a>,
    /// Owning organization ID.
    pub organization_id: OrganizationId<'a>,
    /// Active binding IDs bound to this blob.
    pub active_binding_ids: &'a [String],
    /// Document link-set manifest hashes referencing this blob.
    pub document_manifest_hashes: &'a [String],
    /// Linked container manifest hashes.
    pub linked_container_manifest_hashes: &'a [String],
    /// Linked container key epoch IDs.
    pub linked_container_key_epoch_ids: &'a [String],
    /// Canonical `blobKeyTargetHash`.
    pub blob_key_target_hash: &'a str,
}

/// Computes `computeBlobAccessManifestHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if manifest fields are invalid.
pub fn compute_blob_access_manifest_hash(
    input: &BlobAccessManifestInput<'_>,
) -> Result<String, SyncError> {
    let manifest_json = crate::json_obj! {
        "version": 1,
        "blobId": input.blob_id.as_str(),
        "organizationId": input.organization_id.as_str(),
        "activeBindingIds": input.active_binding_ids,
        "documentManifestHashes": input.document_manifest_hashes,
        "linkedContainerManifestHashes": input.linked_container_manifest_hashes,
        "linkedContainerKeyEpochIds": input.linked_container_key_epoch_ids,
        "blobKeyTargetHash": input.blob_key_target_hash,
    };
    let art = artifact_from_json(&manifest_json)?;
    let digest = read_artifact(Some(&art), "blobAccessManifest", blob_access_manifest_hash)??;
    Ok(hex_lower(&digest))
}

fn blob_kem_wrap_aad(
    blob_id: BlobId<'_>,
    content_key_epoch: u32,
    container_id: ContainerId<'_>,
    container_key_epoch_id: &str,
    container_pk_fingerprint: &str,
) -> Result<Vec<u8>, SyncError> {
    let payload = canonical_obj(vec![
        ("containerId", CanonicalJson::from(container_id.as_str())),
        (
            "containerKeyEpochId",
            CanonicalJson::from(container_key_epoch_id),
        ),
        (
            "containerKeyPublicKeyFingerprint",
            CanonicalJson::from(container_pk_fingerprint),
        ),
        (
            "contentKeyEpoch",
            canonical_u64(u64::from(content_key_epoch))?,
        ),
        ("objectId", CanonicalJson::from(blob_id.as_str())),
        (
            "suite",
            CanonicalJson::from(BLOB_CONTENT_KEY_KEM_WRAP_SUITE),
        ),
        ("version", canonical_u64(1)?),
    ])?;
    canonical_domain_bytes(CONTENT_KEY_KEM_WRAP_AAD_DOMAIN, payload)
}

/// Wraps a 32-byte blob content key to each target container's verified
/// ML-KEM-1024 public wrapping key (`wrapBlobContentKey` parity).
///
/// # Errors
/// Returns [`SyncError`] if any public key is missing/invalid or encapsulation fails.
pub fn wrap_blob_content_key_targets<R: RngPort + ?Sized>(
    rng: &mut R,
    blob_id: &str,
    content_key_epoch: u32,
    blob_dek: &[u8; 32],
    targets: &[BlobContentKeyTargetRef],
    container_public_keys_by_epoch_id: &tearleads_core::canonical::StringMap<Vec<u8>>,
) -> Result<Vec<Value>, SyncError> {
    let mut wrapped_targets = Vec::with_capacity(targets.len());
    for target in targets {
        let pk = container_public_keys_by_epoch_id
            .get(&target.container_key_epoch_id)
            .ok_or_else(|| {
                SyncError::Crypto(format!(
                    "missing verified container public key for {}",
                    target.container_key_epoch_id
                ))
            })?;
        if pk.len() != ML_KEM1024_PUBLIC_KEY_BYTES || !ml_kem1024_is_valid_public_key(pk) {
            return Err(SyncError::crypto(
                "blob wrap container public key is not a valid ML-KEM-1024 key",
            ));
        }
        let pk_fp = hex_lower(&sha256_bytes(pk));
        let aad = blob_kem_wrap_aad(
            BlobId::new(blob_id),
            content_key_epoch,
            ContainerId::new(&target.container_id),
            &target.container_key_epoch_id,
            &pk_fp,
        )?;
        let mut seed = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *seed)?;
        let wrapped = wrap_content_key(pk, &*seed, blob_dek, &aad)
            .map_err(|e| SyncError::Crypto(format!("blob content-key wrap failed: {e}")))?;
        wrapped_targets.push(crate::json_obj! {
            "bindingId": &target.binding_id,
            "documentId": &target.document_id,
            "containerId": &target.container_id,
            "containerManifestHash": &target.container_manifest_hash,
            "containerKeyEpochId": &target.container_key_epoch_id,
            "containerKeyEpoch": target.container_key_epoch,
            "wrappedKey": encode_canonical_base64(&wrapped.wrapped_key),
            "wrappingMetadata": crate::json_obj! {
                "kemCipherText": encode_canonical_base64(&wrapped.kem_ciphertext),
                "suite": BLOB_CONTENT_KEY_KEM_WRAP_SUITE,
            },
        });
    }
    Ok(wrapped_targets)
}

/// Unwraps a 32-byte blob content key from verified attachment target envelopes,
/// refusing conflicting unwraps across multiple accessible container KEKs.
///
/// # Errors
/// Returns [`SyncError::Crypto`] if no matching target unwraps or targets conflict.
pub(crate) fn unwrap_blob_content_key_from_targets(
    blob_id: BlobId<'_>,
    content_key_epoch: u32,
    expected_binding_id: &str,
    expected_document_id: DocumentId<'_>,
    targets: &[BlobWrappedKeyTarget],
    container_keks_by_epoch_id: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    let mut unwrapped_key: Option<Zeroizing<[u8; 32]>> = None;
    let mut saw_matching_binding = false;
    for entry in targets {
        if entry.binding_id != expected_binding_id
            || entry.document_id != expected_document_id.as_str()
        {
            continue;
        }
        saw_matching_binding = true;
        let (Some(cid), Some(epoch_id)) = (
            entry.container_id.as_deref(),
            entry.container_key_epoch_id.as_deref(),
        ) else {
            continue;
        };
        let Some(kek) = container_keks_by_epoch_id.get(epoch_id) else {
            continue;
        };
        let Ok(candidate) = unwrap_single_blob_target(
            blob_id,
            content_key_epoch,
            ContainerId::new(cid),
            epoch_id,
            kek,
            entry,
        ) else {
            continue;
        };
        if let Some(ref existing) = unwrapped_key {
            if **existing != *candidate {
                return Err(SyncError::crypto(
                    "blob content-key targets unwrap to conflicting keys",
                ));
            }
        } else {
            unwrapped_key = Some(candidate);
        }
    }
    if !saw_matching_binding {
        return Err(SyncError::crypto(
            "blob content-key bundle is missing attachment target",
        ));
    }
    unwrapped_key.ok_or_else(|| SyncError::crypto("blob content key could not be unwrapped"))
}

fn unwrap_single_blob_target(
    blob_id: BlobId<'_>,
    content_key_epoch: u32,
    container_id: ContainerId<'_>,
    container_key_epoch_id: &str,
    kek: &[u8; 32],
    entry: &BlobWrappedKeyTarget,
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    let wk_b64 = entry
        .wrapped_key
        .as_deref()
        .ok_or_else(|| SyncError::crypto("blob target missing wrappedKey"))?;
    if entry.suite.as_deref() != Some(BLOB_CONTENT_KEY_KEM_WRAP_SUITE) {
        return Err(SyncError::crypto("unexpected blob wrap suite"));
    }
    let kem_b64 = entry
        .kem_ciphertext
        .as_deref()
        .ok_or_else(|| SyncError::crypto("blob target missing kemCipherText"))?;
    let (Some(wk), Some(kem_ct)) = (
        decode_canonical_base64(wk_b64),
        decode_canonical_base64(kem_b64),
    ) else {
        return Err(SyncError::crypto("invalid base64 in blob content-key wrap"));
    };
    let kp = derive_container_kek_wrapping_key_pair(container_id.as_str(), kek)?;
    let pk_fp = hex_lower(&sha256_bytes(&kp.public_key));
    let aad = blob_kem_wrap_aad(
        blob_id,
        content_key_epoch,
        container_id,
        container_key_epoch_id,
        &pk_fp,
    )?;
    let Some(opened) = unwrap_content_key(&kp.secret_key, &kem_ct, &wk, &aad)
        .map_err(|e| SyncError::Crypto(format!("blob content-key unwrap error: {e}")))?
    else {
        return Err(SyncError::crypto(
            "blob content-key wrap failed AEAD authentication",
        ));
    };
    let arr: [u8; 32] = opened
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::crypto("unwrapped blob DEK is not 32 bytes"))?;
    Ok(Zeroizing::new(arr))
}
