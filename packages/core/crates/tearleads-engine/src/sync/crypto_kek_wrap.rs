//! Container KEK ML-KEM-1024 recipient wrapping/unwrapping, recipient key-epoch
//! ID derivation, and canonical KEK part hashing via `tearleads-core`.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::envelope::dek::{DekRecipient, WrappedDekRef, unwrap_dek, wrap_dek};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::container::kek::{
    container_kek_keyring_hash, container_kek_predecessor_bridge_hash,
    container_kek_recipient_target_hash, container_key_epoch_hash,
};
use tearleads_core::keying::read_artifact;
use zeroize::Zeroizing;

use super::{SyncError, artifact_from_json, hex_lower};

/// Output of wrapping a 32-byte container KEK to one ML-KEM-1024 recipient key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrappedRecipientKek {
    /// 64-hex SHA-256 fingerprint of the recipient's ML-KEM-1024 public key.
    pub key_fingerprint: String,
    /// Canonical base64 1,568-byte ML-KEM-1024 ciphertext.
    pub kem_ciphertext_b64: String,
    /// Canonical base64 48-byte AES-256-GCM wrapped container KEK.
    pub wrapped_key_b64: String,
}

/// Derives `user:<userId>:<userKeyEpoch>:<userDeviceStateHash>`.
#[must_use]
pub fn derive_user_recipient_key_epoch_id(
    user_id: &str,
    user_key_epoch: u32,
    user_device_state_hash: &str,
) -> String {
    format!("user:{user_id}:{user_key_epoch}:{user_device_state_hash}")
}

/// Derives `<principalType>:<principalId>:<keyEpoch>:<stateHash>`.
#[must_use]
pub fn derive_principal_recipient_key_epoch_id(
    principal_type: &str,
    principal_id: &str,
    key_epoch: u64,
    state_hash: &str,
) -> String {
    format!("{principal_type}:{principal_id}:{key_epoch}:{state_hash}")
}

/// Wraps `container_kek` to a 1,568-byte ML-KEM-1024 recipient public key
/// (user encryption key, group encapsulation key, or parent container wrapping key).
///
/// # Errors
/// Returns [`SyncError`] if RNG fails or ML-KEM encapsulation fails.
pub fn wrap_container_kek_for_recipient<R: RngPort + ?Sized>(
    rng: &mut R,
    recipient_public_key: &[u8],
    container_kek: &[u8; 32],
) -> Result<WrappedRecipientKek, SyncError> {
    let mut seed = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *seed)?;
    let wrapped = wrap_dek(
        container_kek,
        &[DekRecipient {
            public_key: recipient_public_key,
            encapsulation_seed: &*seed,
        }],
    )
    .map_err(|err| SyncError::Crypto(format!("container KEK recipient wrap failed: {err:?}")))?;
    let entry = wrapped
        .first()
        .ok_or_else(|| SyncError::Crypto("wrap_dek returned no recipient".to_owned()))?;
    Ok(WrappedRecipientKek {
        key_fingerprint: entry.key_fingerprint.clone(),
        kem_ciphertext_b64: encode_canonical_base64(&entry.kem_ciphertext),
        wrapped_key_b64: encode_canonical_base64(&entry.wrapped_key),
    })
}

/// Unwraps a 32-byte container KEK wrapped to a user or managed-principal ML-KEM-1024 secret key.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on invalid base64, decapsulation, or AEAD failure.
pub fn unwrap_container_kek_from_wrap(
    recipient_secret_key: &[u8],
    key_fingerprint: &str,
    kem_ciphertext_b64: &str,
    wrapped_key_b64: &str,
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    let kem_ct = decode_canonical_base64(kem_ciphertext_b64)
        .ok_or_else(|| SyncError::Crypto("invalid base64 kemCipherText".to_owned()))?;
    let wrapped_key = decode_canonical_base64(wrapped_key_b64)
        .ok_or_else(|| SyncError::Crypto("invalid base64 wrappedKey".to_owned()))?;
    let raw = unwrap_dek(
        [WrappedDekRef {
            key_fingerprint,
            kem_ciphertext: &kem_ct,
            wrapped_key: &wrapped_key,
        }],
        recipient_secret_key,
    )
    .map_err(|err| SyncError::Crypto(format!("container KEK recipient unwrap failed: {err:?}")))?;
    let arr: [u8; 32] = raw
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::Crypto("unwrapped container KEK is not 32 bytes".to_owned()))?;
    Ok(Zeroizing::new(arr))
}

/// Computes `computeContainerKekKeyringHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the keyring fails normalization or hashing.
pub fn compute_container_kek_keyring_hash(keyring: &Value) -> Result<String, SyncError> {
    let art = artifact_from_json(keyring)?;
    let digest = read_artifact(
        Some(&art),
        "containerKekKeyring",
        container_kek_keyring_hash,
    )??;
    Ok(hex_lower(&digest))
}

/// Computes `computeContainerKekPredecessorBridgeHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the bridge fails normalization or hashing.
pub fn compute_container_kek_predecessor_bridge_hash(bridge: &Value) -> Result<String, SyncError> {
    let art = artifact_from_json(bridge)?;
    let digest = read_artifact(
        Some(&art),
        "containerKekPredecessorBridge",
        container_kek_predecessor_bridge_hash,
    )??;
    Ok(hex_lower(&digest))
}

/// Computes `computeContainerKeyEpochHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the key epoch fails normalization or hashing.
pub fn compute_container_key_epoch_hash(key_epoch: &Value) -> Result<String, SyncError> {
    let art = artifact_from_json(key_epoch)?;
    let digest = read_artifact(Some(&art), "containerKeyEpoch", container_key_epoch_hash)??;
    Ok(hex_lower(&digest))
}

/// Computes `computeContainerKekRecipientTargetHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if targets fail normalization or contain duplicates.
pub fn compute_container_kek_recipient_target_hash(targets: &Value) -> Result<String, SyncError> {
    let art = artifact_from_json(targets)?;
    let digest = read_artifact(
        Some(&art),
        "containerKekRecipientTargets",
        container_kek_recipient_target_hash,
    )??;
    Ok(hex_lower(&digest))
}
