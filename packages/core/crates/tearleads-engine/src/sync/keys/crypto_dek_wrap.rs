//! Document DEK ML-KEM wrapping and typed `DocumentContentKeyBundle` authoring.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::CanonicalJson;
use tearleads_core::envelope::content_key::wrap_content_key;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use crate::sync::ids::{DocumentId, ManifestHash, OrganizationId};
use crate::sync::keys::crypto::{canonical_domain_bytes, canonical_obj, canonical_u64};
use crate::sync::keys::crypto_dek::{
    CONTENT_KEY_KEM_WRAP_AAD_DOMAIN, DOCUMENT_CONTENT_KEY_WRAP_SUITE,
};
pub use crate::sync::keys::crypto_wire::{
    compute_document_content_key_target_hash, compute_document_dek_bridge_hash,
    compute_document_dek_keyring_hash, sign_document_content_key_bundle,
};
use crate::sync::{SyncError, hex_lower};

/// One wrapped target envelope in `DocumentContentKeyBundleRequest.targets`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentContentKeyTargetEnvelopeWire {
    /// Linked container ID.
    pub container_id: String,
    /// Verified container access manifest hash.
    pub container_manifest_hash: String,
    /// Committed container KEK epoch ID.
    pub container_key_epoch_id: String,
    /// Positive container KEK epoch number.
    pub container_key_epoch: u32,
    /// Canonical base64 48-byte wrapped document DEK.
    pub wrapped_key: String,
    /// Strict `{ suite, kemCipherText }` wrapping metadata JSON.
    pub wrapping_metadata: Value,
}

impl DocumentContentKeyTargetEnvelopeWire {
    /// Serializes this target envelope into wire JSON.
    #[must_use]
    pub fn to_json(&self) -> Value {
        crate::json_obj! {
            "containerId": &self.container_id,
            "containerManifestHash": &self.container_manifest_hash,
            "containerKeyEpochId": &self.container_key_epoch_id,
            "containerKeyEpoch": self.container_key_epoch,
            "wrappedKey": &self.wrapped_key,
            "wrappingMetadata": &self.wrapping_metadata,
        }
    }

    /// Serializes the 4-field target reference used for `computeDocumentContentKeyTargetHash`.
    #[must_use]
    pub fn target_ref_json(&self) -> Value {
        crate::json_obj! {
            "containerId": &self.container_id,
            "containerManifestHash": &self.container_manifest_hash,
            "containerKeyEpochId": &self.container_key_epoch_id,
            "containerKeyEpoch": self.container_key_epoch,
        }
    }

    /// Computes canonical `computeDocumentContentKeyTargetHash` for a slice of
    /// wrapped target envelopes.
    ///
    /// # Errors
    /// Returns [`SyncError`] if targets fail normalization or contain duplicates.
    pub fn compute_target_hash(envelopes: &[Self]) -> Result<String, SyncError> {
        let refs: Vec<Value> = envelopes.iter().map(Self::target_ref_json).collect();
        compute_document_content_key_target_hash(&Value::Array(refs))
    }
}

/// Signed `DocumentContentKeyBundle` JSON and its canonical 64-hex hash.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedDocumentContentKeyBundleResult {
    /// Complete signed bundle JSON object.
    pub signed_bundle: Value,
    /// Canonical 64-hex `computeDocumentContentKeyBundleHash`.
    pub bundle_hash: String,
}

/// Typed unsigned `DocumentContentKeyBundle` authoring payload.
#[derive(Debug, Clone, Copy)]
pub(crate) struct UnsignedDocumentContentKeyBundle<'a> {
    /// Target document ID.
    pub(crate) document_id: DocumentId<'a>,
    /// Owning organization ID.
    pub(crate) organization_id: OrganizationId<'a>,
    /// Linked document manifest hash.
    pub(crate) link_set_manifest_hash: ManifestHash<'a>,
    /// Manifest hashes of containers that open this content key.
    pub(crate) opening_container_manifest_hashes: &'a [String],
    /// Authorizing container path manifest hashes.
    pub(crate) authorizing_manifest_hashes: &'a [String],
    /// Positive content-key epoch (`>= 1`).
    pub(crate) content_key_epoch: u32,
    /// 64-hex `contentKeyCommitment`.
    pub(crate) content_key_commitment: &'a str,
    /// Optional 64-hex `predecessorBridgeHash` (required for epochs >= 2).
    pub(crate) predecessor_bridge_hash: Option<&'a str>,
    /// Optional 64-hex `sealedKeyringHash` (required for epochs >= 2).
    pub(crate) sealed_keyring_hash: Option<&'a str>,
    /// Signer user ID.
    pub(crate) signer_user_id: &'a str,
    /// Signer device ID.
    pub(crate) signer_device_id: &'a str,
    /// Signer ML-DSA-87 key fingerprint.
    pub(crate) signer_key_fingerprint: &'a str,
    /// RFC 3339 signing timestamp.
    pub(crate) signed_at: &'a str,
}

impl UnsignedDocumentContentKeyBundle<'_> {
    /// Serializes this unsigned bundle into canonical wire JSON.
    #[must_use]
    pub(crate) fn to_json(self) -> Value {
        crate::json_obj! {
            "version": 1,
            "documentId": self.document_id.as_str(),
            "organizationId": self.organization_id.as_str(),
            "linkSetManifestHash": self.link_set_manifest_hash.as_str(),
            "openingContainerManifestHashes": self.opening_container_manifest_hashes,
            "authorizingManifestHashes": self.authorizing_manifest_hashes,
            "contentKeyEpoch": self.content_key_epoch,
            "contentKeyCommitment": self.content_key_commitment,
            "predecessorBridgeHash": self.predecessor_bridge_hash,
            "sealedKeyringHash": self.sealed_keyring_hash,
            "signerUserId": self.signer_user_id,
            "signerDeviceId": self.signer_device_id,
            "signerKeyFingerprint": self.signer_key_fingerprint,
            "signedAt": self.signed_at,
        }
    }

    /// Normalizes and ML-DSA-87 signs this bundle, returning the signed JSON
    /// and its canonical 64-hex hash.
    ///
    /// # Errors
    /// Returns [`SyncError`] on invalid bundle fields, RNG failure, or signing failure.
    pub(crate) fn sign<R: RngPort + ?Sized>(
        &self,
        rng: &mut R,
        signer_secret_key: &[u8],
    ) -> Result<SignedDocumentContentKeyBundleResult, SyncError> {
        sign_document_content_key_bundle(rng, &self.to_json(), signer_secret_key)
    }
}

/// Target descriptor for [`wrap_document_dek_for_container`].
#[derive(Debug, Clone, Copy)]
pub struct DocumentDekWrapTarget<'a> {
    /// Document identifier.
    pub document_id: &'a str,
    /// Positive content-key epoch (`>= 1`).
    pub content_key_epoch: u32,
    /// Linked container ID.
    pub container_id: &'a str,
    /// Verified container access manifest hash.
    pub container_manifest_hash: &'a str,
    /// Committed container KEK epoch ID.
    pub container_key_epoch_id: &'a str,
    /// Positive container KEK epoch number.
    pub container_key_epoch: u32,
    /// Canonical base64 1,568-byte container ML-KEM-1024 public key.
    pub container_public_key_b64: &'a str,
}

/// Wraps a 32-byte document DEK to a linked container's ML-KEM-1024 public key
/// with canonical `tearleads.content-key-kem-wrap.aad`, producing an envelope
/// readable by [`crate::sync::keys::crypto_dek::unwrap_document_dek_from_targets`].
///
/// # Errors
/// Returns [`SyncError`] if the public key is invalid base64/length or encapsulation fails.
pub fn wrap_document_dek_for_container<R: RngPort + ?Sized>(
    rng: &mut R,
    target: &DocumentDekWrapTarget<'_>,
    dek: &[u8; 32],
) -> Result<DocumentContentKeyTargetEnvelopeWire, SyncError> {
    let pk_bytes = decode_canonical_base64(target.container_public_key_b64)
        .ok_or_else(|| SyncError::crypto("invalid base64 containerKeyPublicKey"))?;
    let pk_fp = hex_lower(&sha256_bytes(&pk_bytes));
    let aad = canonical_domain_bytes(
        CONTENT_KEY_KEM_WRAP_AAD_DOMAIN,
        canonical_obj(vec![
            ("containerId", CanonicalJson::from(target.container_id)),
            (
                "containerKeyEpochId",
                CanonicalJson::from(target.container_key_epoch_id),
            ),
            (
                "containerKeyPublicKeyFingerprint",
                CanonicalJson::from(pk_fp.as_str()),
            ),
            (
                "contentKeyEpoch",
                canonical_u64(u64::from(target.content_key_epoch))?,
            ),
            ("objectId", CanonicalJson::from(target.document_id)),
            (
                "suite",
                CanonicalJson::from(DOCUMENT_CONTENT_KEY_WRAP_SUITE),
            ),
            ("version", canonical_u64(1)?),
        ])?,
    )?;
    let mut seed = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *seed)?;
    let wrapped = wrap_content_key(&pk_bytes, &*seed, dek, &aad)?;
    Ok(DocumentContentKeyTargetEnvelopeWire {
        container_id: target.container_id.to_owned(),
        container_manifest_hash: target.container_manifest_hash.to_owned(),
        container_key_epoch_id: target.container_key_epoch_id.to_owned(),
        container_key_epoch: target.container_key_epoch,
        wrapped_key: encode_canonical_base64(&wrapped.wrapped_key),
        wrapping_metadata: crate::json_obj! {
            "suite": DOCUMENT_CONTENT_KEY_WRAP_SUITE,
            "kemCipherText": encode_canonical_base64(&wrapped.kem_ciphertext),
        },
    })
}
