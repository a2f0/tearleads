//! Explicit wire-JSON artifact canonical hashing and ML-DSA-87 bundle signing
//! boundary via `tearleads-core`.
//!
//! Typed engine authoring structs (`UnsignedDocumentContentKeyBundle`,
//! `DocumentContentKeyTargetEnvelopeWire`, `DocumentDekPredecessorBridgeWire`,
//! `DocumentDekKeyringWire`, `ContainerKekPredecessorBridgeWire`,
//! `ContainerKekKeyringWire`) delegate here once serialized to wire JSON; mock
//! servers and wire-boundary verifiers call these functions directly.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::container::kek::{
    container_kek_keyring_hash, container_kek_predecessor_bridge_hash,
    container_kek_recipient_target_hash, container_key_epoch_hash,
    document_content_key_target_hash,
};
use tearleads_core::keying::document::{
    DocumentContentKeyBundle, document_content_key_keyring_hash,
    document_content_key_predecessor_bridge_hash,
};
use tearleads_core::keying::{JsValue, KeyingRefusal, KeyingResult, read_artifact};
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use crate::sync::keys::crypto_dek_wrap::SignedDocumentContentKeyBundleResult;
use crate::sync::{SyncError, artifact_from_json, hex_lower};

fn hash_wire_artifact(
    value: &Value,
    label: &'static str,
    hasher: fn(JsValue<'_>) -> KeyingResult<[u8; 32]>,
) -> Result<String, SyncError> {
    let art = artifact_from_json(value)?;
    let digest = read_artifact(Some(&art), label, hasher)??;
    Ok(hex_lower(&digest))
}

/// `json` and the hash that `hash_of` computes of it.
pub(super) fn with_hash(
    json: Value,
    hash_of: fn(&Value) -> Result<String, SyncError>,
) -> Result<(Value, String), SyncError> {
    let hash = hash_of(&json)?;
    Ok((json, hash))
}

/// Normalizes and ML-DSA-87 signs an unsigned `DocumentContentKeyBundle` wire
/// JSON object, returning the signed bundle JSON and its canonical 64-hex hash.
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
    hash_wire_artifact(
        bridge,
        "documentDekBridge",
        document_content_key_predecessor_bridge_hash,
    )
}

/// Computes `computeDocumentContentKeyKeyringHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the keyring fails normalization or hashing.
pub fn compute_document_dek_keyring_hash(keyring: &Value) -> Result<String, SyncError> {
    hash_wire_artifact(
        keyring,
        "documentDekKeyring",
        document_content_key_keyring_hash,
    )
}

/// Computes `computeDocumentContentKeyTargetHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if targets fail normalization or contain duplicates.
pub fn compute_document_content_key_target_hash(targets: &Value) -> Result<String, SyncError> {
    hash_wire_artifact(
        targets,
        "documentContentKeyTargets",
        document_content_key_target_hash,
    )
}

/// Computes `computeContainerKekKeyringHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the keyring fails normalization or hashing.
pub fn compute_container_kek_keyring_hash(keyring: &Value) -> Result<String, SyncError> {
    hash_wire_artifact(keyring, "containerKekKeyring", container_kek_keyring_hash)
}

/// Computes `computeContainerKekPredecessorBridgeHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the bridge fails normalization or hashing.
pub fn compute_container_kek_predecessor_bridge_hash(bridge: &Value) -> Result<String, SyncError> {
    hash_wire_artifact(
        bridge,
        "containerKekPredecessorBridge",
        container_kek_predecessor_bridge_hash,
    )
}

/// Computes `computeContainerKeyEpochHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the key epoch fails normalization or hashing.
pub fn compute_container_key_epoch_hash(key_epoch: &Value) -> Result<String, SyncError> {
    hash_wire_artifact(key_epoch, "containerKeyEpoch", container_key_epoch_hash)
}

/// Computes `computeContainerKekRecipientTargetHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if targets fail normalization or contain duplicates.
pub fn compute_container_kek_recipient_target_hash(targets: &Value) -> Result<String, SyncError> {
    hash_wire_artifact(
        targets,
        "containerKekRecipientTargets",
        container_kek_recipient_target_hash,
    )
}
