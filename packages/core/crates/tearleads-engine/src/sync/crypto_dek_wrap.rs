//! Document DEK ML-KEM wrapping, writer-signed `DocumentContentKeyBundle`
//! authoring, and canonical DEK part hashing via `tearleads-core`.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::CanonicalJson;
use tearleads_core::envelope::content_key::wrap_content_key;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::container::kek::document_content_key_target_hash;
use tearleads_core::keying::document::{
    DocumentContentKeyBundle, document_content_key_keyring_hash,
    document_content_key_predecessor_bridge_hash,
};
use tearleads_core::keying::{KeyingRefusal, read_artifact};
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use super::crypto::{canonical_domain_bytes, canonical_obj, canonical_u64};
use super::crypto_dek::{CONTENT_KEY_KEM_WRAP_AAD_DOMAIN, DOCUMENT_CONTENT_KEY_WRAP_SUITE};
use super::{SyncError, artifact_from_json, hex_lower};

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
}

/// Signed `DocumentContentKeyBundle` JSON and its canonical 64-hex hash.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedDocumentContentKeyBundleResult {
    /// Complete signed bundle JSON object.
    pub signed_bundle: Value,
    /// Canonical 64-hex `computeDocumentContentKeyBundleHash`.
    pub bundle_hash: String,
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
/// readable by [`super::crypto_dek::unwrap_document_dek_from_targets`].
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

/// Normalizes and ML-DSA-87 signs an unsigned `DocumentContentKeyBundle` JSON
/// object, returning the signed bundle JSON and its canonical 64-hex hash.
///
/// # Errors
/// Returns [`SyncError`] on invalid bundle fields, RNG failure, or signing failure.
pub fn sign_document_content_key_bundle<R: RngPort + ?Sized>(
    rng: &mut R,
    unsigned_bundle_json: &Value,
    signer_secret_key: &[u8],
) -> Result<SignedDocumentContentKeyBundleResult, SyncError> {
    let unsigned_art = artifact_from_json(unsigned_bundle_json)?;
    let signing_bytes = read_artifact(Some(&unsigned_art), "unsignedContentKeyBundle", |v| {
        let bundle = DocumentContentKeyBundle::normalize_unsigned(v)?;
        bundle.signing_bytes()
    })??;
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    let sig = ml_dsa87_sign(&signing_bytes, signer_secret_key, &*hedge, &[], false)?;
    let mut obj = unsigned_bundle_json
        .as_object()
        .cloned()
        .ok_or_else(|| SyncError::protocol("unsigned content-key bundle must be object"))?;
    obj.insert(
        "signature".to_owned(),
        Value::String(encode_canonical_base64(&sig)),
    );
    let signed_bundle = Value::Object(obj);
    let signed_art = artifact_from_json(&signed_bundle)?;
    let bundle_hash = read_artifact(Some(&signed_art), "signedContentKeyBundle", |v| {
        let bundle = DocumentContentKeyBundle::normalize_signed(v)?;
        Ok::<_, KeyingRefusal>(hex_lower(&bundle.hash()?))
    })??;
    Ok(SignedDocumentContentKeyBundleResult {
        signed_bundle,
        bundle_hash,
    })
}

/// Computes `computeDocumentContentKeyPredecessorBridgeHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the bridge fails normalization or hashing.
pub fn compute_document_dek_bridge_hash(bridge: &Value) -> Result<String, SyncError> {
    let art = artifact_from_json(bridge)?;
    let digest = read_artifact(
        Some(&art),
        "documentDekBridge",
        document_content_key_predecessor_bridge_hash,
    )??;
    Ok(hex_lower(&digest))
}

/// Computes `computeDocumentContentKeyKeyringHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the keyring fails normalization or hashing.
pub fn compute_document_dek_keyring_hash(keyring: &Value) -> Result<String, SyncError> {
    let art = artifact_from_json(keyring)?;
    let digest = read_artifact(
        Some(&art),
        "documentDekKeyring",
        document_content_key_keyring_hash,
    )??;
    Ok(hex_lower(&digest))
}

/// Computes `computeDocumentContentKeyTargetHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if targets fail normalization or contain duplicates.
pub fn compute_document_content_key_target_hash(targets: &Value) -> Result<String, SyncError> {
    let art = artifact_from_json(targets)?;
    let digest = read_artifact(
        Some(&art),
        "documentContentKeyTargets",
        document_content_key_target_hash,
    )??;
    Ok(hex_lower(&digest))
}
