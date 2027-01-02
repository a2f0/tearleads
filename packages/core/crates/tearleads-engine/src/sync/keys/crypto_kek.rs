//! Container KEK deterministic ML-KEM-1024 wrapping keypairs, parent-KEK wraps,
//! sealed container KEK keyrings, and KEK predecessor bridges matching
//! `@tearleads/crypto/src/keying/containerKek/*`.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::{CanonicalJson, KeyingHashDomain, keying_domain_hash};
use tearleads_core::hash::{hkdf_sha256, sha256_bytes};
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::limits::MAX_CONTAINER_KEY_EPOCH;
use tearleads_core::pqc::ml_kem1024_keygen;
use zeroize::Zeroizing;

use crate::sync::keys::crypto::{KemKeyPair, canonical_domain_bytes, canonical_obj, canonical_u64};
use crate::sync::keys::crypto_kek_wrap::{
    unwrap_container_kek_from_wrap, wrap_container_kek_for_recipient,
};
use crate::sync::keys::crypto_wire::{compute_container_kek_keyring_hash, with_hash};
use crate::sync::keys::epoch_keys::{KeyFamily, KeyringEntry, SealedBridge};
use crate::sync::keys::sealing::{Base64Field, EpochKey, open_sealed};
use crate::sync::{SyncError, hex_lower};

/// Container KEK material-ID prefix (`CONTAINER_KEK_MATERIAL_ID_PREFIX`).
pub const CONTAINER_KEK_MATERIAL_ID_PREFIX: &str = "tearleads.container-kek.v2.sha256:";
/// Container KEK keyring wire suite (`CONTAINER_KEK_KEYRING_SEAL_SUITE`).
pub const CONTAINER_KEK_KEYRING_SEAL_SUITE: &str =
    "tearleads.container-kek-keyring.aes-256-gcm-current-kek";
/// Container KEK predecessor bridge wire suite (`CONTAINER_KEK_PREDECESSOR_WRAP_SUITE`).
pub const CONTAINER_KEK_PREDECESSOR_WRAP_SUITE: &str =
    "tearleads.container-kek-wrap.aes-256-gcm-predecessor-kek";

const CONTAINER_KEK_WRAPPING_SALT: &[u8] =
    b"tearleads.container-kek.parent-wrapping.ml-kem-1024.v1";

/// Derives a container KEK's deterministic ML-KEM-1024 wrapping key pair.
///
/// # Errors
/// Returns [`SyncError::Crypto`] when `container_id` is empty or derivation fails.
pub fn derive_container_kek_wrapping_key_pair(
    container_id: &str,
    kek: &[u8; 32],
) -> Result<KemKeyPair, SyncError> {
    if container_id.is_empty() {
        return Err(SyncError::crypto(
            "Container wrapping derivation requires a non-empty container ID",
        ));
    }
    let seed = hkdf_sha256(
        kek,
        CONTAINER_KEK_WRAPPING_SALT,
        container_id.as_bytes(),
        64,
    )?;
    let (pk, sk) = ml_kem1024_keygen(seed.as_slice())?;
    Ok(KemKeyPair {
        public_key: pk,
        secret_key: Zeroizing::new(sk),
    })
}

/// Computes `tearleads.container-kek.v2.sha256:<hex>` committing to `(container_id, key_epoch, kek)`.
///
/// # Errors
/// Returns [`SyncError`] on key derivation or canonical hashing failure.
pub fn compute_container_kek_material_id(
    container_id: &str,
    key_epoch: u32,
    kek: &[u8; 32],
) -> Result<String, SyncError> {
    if container_id.is_empty() || key_epoch < 1 {
        return Err(SyncError::crypto(
            "Container KEK commitment requires containerId and keyEpoch >= 1",
        ));
    }
    let pair = derive_container_kek_wrapping_key_pair(container_id, kek)?;
    let pk_b64 = encode_canonical_base64(&pair.public_key);
    let payload = canonical_obj(vec![
        ("containerId", CanonicalJson::from(container_id)),
        ("keyEpoch", canonical_u64(u64::from(key_epoch))?),
        ("publicKey", CanonicalJson::from(pk_b64.as_str())),
        ("version", canonical_u64(2)?),
    ])?;
    let digest = keying_domain_hash(
        KeyingHashDomain::ContainerKekPublicCommitment,
        &CanonicalJson::Object(payload),
    );
    Ok(format!(
        "{CONTAINER_KEK_MATERIAL_ID_PREFIX}{}",
        hex_lower(&digest)
    ))
}

/// The keys of containers. A `containerKeyEpochId` is the name of a key.
pub(super) const CONTAINER_KEKS: KeyFamily = KeyFamily {
    label: "container KEK",
    name_prefix: CONTAINER_KEK_MATERIAL_ID_PREFIX,
    malformed_name: KeyingVerificationCode::InvalidShape,
    name_of: compute_container_kek_material_id,
    max_epoch: MAX_CONTAINER_KEY_EPOCH,
};

/// Wraps a child 32-byte container KEK to a parent container's KEK wrapping key pair.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on encapsulation or RNG failure.
pub fn wrap_container_kek_for_parent<R: RngPort + ?Sized>(
    rng: &mut R,
    parent_container_id: &str,
    parent_kek: &[u8; 32],
    child_kek: &[u8; 32],
) -> Result<(String, String), SyncError> {
    let parent_pair = derive_container_kek_wrapping_key_pair(parent_container_id, parent_kek)?;
    let wrap = wrap_container_kek_for_recipient(rng, &parent_pair.public_key, child_kek)?;
    Ok((wrap.kem_ciphertext_b64, wrap.wrapped_key_b64))
}

/// Unwraps a child 32-byte container KEK wrapped under a parent container's KEK.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on decapsulation or authentication failure.
pub fn unwrap_container_kek_parent_wrap(
    parent_container_id: &str,
    parent_kek: &[u8; 32],
    kem_ciphertext_b64: &str,
    wrapped_key_b64: &str,
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    let parent_pair = derive_container_kek_wrapping_key_pair(parent_container_id, parent_kek)?;
    let fingerprint = hex_lower(&sha256_bytes(&parent_pair.public_key));
    unwrap_container_kek_from_wrap(
        &parent_pair.secret_key,
        &fingerprint,
        kem_ciphertext_b64,
        wrapped_key_b64,
    )
}

/// Wire representation of `ContainerKekKeyring` (`containerKekKeyring.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerKekKeyringWire {
    /// Always `1`.
    pub version: u32,
    /// Always [`CONTAINER_KEK_KEYRING_SEAL_SUITE`].
    pub sealing_suite: String,
    /// Container ID.
    pub container_id: String,
    /// Committed material ID of the sealing epoch (`tearleads.container-kek.v2.sha256:...`).
    pub container_key_epoch_id: String,
    /// Canonical base64 12-byte IV.
    pub iv: String,
    /// Canonical base64 AES-256-GCM ciphertext + tag.
    pub sealed: String,
}

impl ContainerKekKeyringWire {
    /// Serializes this keyring into canonical wire JSON.
    #[must_use]
    pub fn to_json(&self) -> Value {
        crate::json_obj! {
            "version": self.version,
            "sealingSuite": &self.sealing_suite,
            "containerId": &self.container_id,
            "containerKeyEpochId": &self.container_key_epoch_id,
            "iv": &self.iv,
            "sealed": &self.sealed,
        }
    }

    /// Serializes this keyring to wire JSON and computes its canonical hash in one pass.
    ///
    /// # Errors
    /// Returns [`SyncError`] if normalization or hashing fails.
    pub fn to_json_with_hash(&self) -> Result<(Value, String), SyncError> {
        with_hash(self.to_json(), compute_container_kek_keyring_hash)
    }
}

pub(in crate::sync) fn container_kek_keyring_aad(
    container_id: &str,
    container_key_epoch_id: &str,
) -> Result<Vec<u8>, SyncError> {
    let payload = canonical_obj(vec![
        ("version", canonical_u64(1)?),
        (
            "sealingSuite",
            CanonicalJson::from(CONTAINER_KEK_KEYRING_SEAL_SUITE),
        ),
        ("containerId", CanonicalJson::from(container_id)),
        (
            "containerKeyEpochId",
            CanonicalJson::from(container_key_epoch_id),
        ),
    ])?;
    canonical_domain_bytes("tearleads.container-kek-keyring.aad", payload)
}

/// Opens a [`ContainerKekKeyringWire`] sealed under `successor_kek` and proves
/// every recovered entry matches its committed `containerKeyEpochId`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on decryption, length, or commitment mismatch.
pub(crate) fn open_container_kek_keyring<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    keyring: &ContainerKekKeyringWire,
    key_epoch: u32,
    successor_kek: &[u8; 32],
) -> Result<Vec<KeyringEntry>, SyncError> {
    if keyring.version != 1 || keyring.sealing_suite != CONTAINER_KEK_KEYRING_SEAL_SUITE {
        return Err(SyncError::crypto(
            "container KEK keyring metadata is invalid",
        ));
    }
    let (container_id, epoch_id) = (&keyring.container_id, &keyring.container_key_epoch_id);
    let current = EpochKey {
        epoch: key_epoch,
        name: epoch_id,
        key: successor_kek,
    };
    CONTAINER_KEKS.check_keyring_key(container_id, &current)?;
    let aad = container_kek_keyring_aad(container_id, epoch_id)?;
    let iv = Base64Field {
        text: &keyring.iv,
        refusal: "container KEK keyring IV invalid base64",
    };
    let sealed = Base64Field {
        text: &keyring.sealed,
        refusal: "container KEK keyring ciphertext invalid base64",
    };
    let plaintext = open_sealed(crypto, successor_kek, &aad, &iv, &sealed)?;
    CONTAINER_KEKS.decode_keyring(container_id, &current, &plaintext)
}

pub(in crate::sync) fn container_kek_predecessor_bridge_aad(
    container_id: &str,
    predecessor_epoch_id: &str,
    successor_epoch_id: &str,
) -> Result<Vec<u8>, SyncError> {
    let payload = canonical_obj(vec![
        ("version", canonical_u64(1)?),
        (
            "wrappingSuite",
            CanonicalJson::from(CONTAINER_KEK_PREDECESSOR_WRAP_SUITE),
        ),
        ("containerId", CanonicalJson::from(container_id)),
        (
            "predecessorContainerKeyEpochId",
            CanonicalJson::from(predecessor_epoch_id),
        ),
        (
            "successorContainerKeyEpochId",
            CanonicalJson::from(successor_epoch_id),
        ),
    ])?;
    canonical_domain_bytes("tearleads.container-kek-predecessor-bridge.aad", payload)
}

/// Opens a container KEK predecessor bridge sealed under `successor_kek` and
/// verifies that `successor_kek` matches `successor_epoch_id`, the epochs are
/// consecutive, the unwrapped predecessor KEK recomputes `predecessor_epoch_id`,
/// and key material is not reused.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on invalid epochs, decryption failure, wrong
/// length, key reuse, or material-ID mismatch.
pub(crate) fn open_container_kek_predecessor_bridge<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    bridge: &SealedBridge<'_>,
    successor_kek: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    CONTAINER_KEKS.check_sealed_bridge(bridge, successor_kek)?;
    let aad = container_kek_predecessor_bridge_aad(
        bridge.object_id,
        bridge.predecessor.1,
        bridge.successor.1,
    )?;
    CONTAINER_KEKS.open_bridge(crypto, bridge, successor_kek, successor_kek, &aad)
}
