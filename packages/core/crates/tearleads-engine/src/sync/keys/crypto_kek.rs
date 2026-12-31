//! Container KEK deterministic ML-KEM-1024 wrapping keypairs, parent-KEK wraps,
//! sealed container KEK keyrings, and KEK predecessor bridges matching
//! `@tearleads/crypto/src/keying/containerKek/*`.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::{CanonicalJson, KeyingHashDomain, StringSet, keying_domain_hash};
use tearleads_core::envelope::dek::{DekRecipient, WrappedDekRef, unwrap_dek, wrap_dek};
use tearleads_core::hash::{hkdf_sha256, sha256_bytes};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::ml_kem1024_keygen;
use zeroize::Zeroizing;

use crate::sync::keys::crypto::{
    KemKeyPair, canonical_domain_bytes, canonical_obj, canonical_u64, parse_keyring_entries,
};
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
    let mut seed = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *seed)?;
    let wrapped = wrap_dek(
        child_kek,
        &[DekRecipient {
            public_key: &parent_pair.public_key,
            encapsulation_seed: &*seed,
        }],
    )
    .map_err(|err| SyncError::Crypto(format!("parent container KEK wrap failed: {err}")))?;
    let entry = wrapped
        .first()
        .ok_or_else(|| SyncError::crypto("wrap_dek returned no recipient"))?;
    Ok((
        encode_canonical_base64(&entry.kem_ciphertext),
        encode_canonical_base64(&entry.wrapped_key),
    ))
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
    let kem_ct = decode_canonical_base64(kem_ciphertext_b64)
        .ok_or_else(|| SyncError::crypto("invalid base64 kemCipherText"))?;
    let wrapped_key = decode_canonical_base64(wrapped_key_b64)
        .ok_or_else(|| SyncError::crypto("invalid base64 wrappedKey"))?;
    let fp = hex_lower(&sha256_bytes(&parent_pair.public_key));
    let raw = unwrap_dek(
        [WrappedDekRef {
            key_fingerprint: &fp,
            kem_ciphertext: &kem_ct,
            wrapped_key: &wrapped_key,
        }],
        &parent_pair.secret_key,
    )
    .map_err(|err| SyncError::Crypto(format!("parent container KEK unwrap failed: {err}")))?;
    let arr: [u8; 32] = raw
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::crypto("unwrapped container KEK is not 32 bytes"))?;
    Ok(Zeroizing::new(arr))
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
        let json = self.to_json();
        let hash = crate::sync::keys::crypto_wire::compute_container_kek_keyring_hash(&json)?;
        Ok((json, hash))
    }
}

/// One predecessor container KEK entry opened from a [`ContainerKekKeyringWire`].
pub struct OpenedContainerKekEntry {
    /// 1-based predecessor epoch number.
    pub key_epoch: u32,
    /// Committed epoch material ID (`tearleads.container-kek.v2.sha256:...`).
    pub container_key_epoch_id: String,
    /// 32-byte KEK material (zeroized on drop).
    pub key_material: Zeroizing<[u8; 32]>,
}

impl std::fmt::Debug for OpenedContainerKekEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpenedContainerKekEntry")
            .field("key_epoch", &self.key_epoch)
            .field("container_key_epoch_id", &self.container_key_epoch_id)
            .field("key_material", &"[REDACTED]")
            .finish()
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
pub fn open_container_kek_keyring<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    keyring: &ContainerKekKeyringWire,
    key_epoch: u32,
    successor_kek: &[u8; 32],
) -> Result<Vec<OpenedContainerKekEntry>, SyncError> {
    if keyring.version != 1
        || keyring.sealing_suite != CONTAINER_KEK_KEYRING_SEAL_SUITE
        || key_epoch < 2
    {
        return Err(SyncError::crypto(
            "container KEK keyring metadata is invalid",
        ));
    }
    let expected_successor_id =
        compute_container_kek_material_id(&keyring.container_id, key_epoch, successor_kek)?;
    if expected_successor_id != keyring.container_key_epoch_id {
        return Err(SyncError::crypto(
            "successor KEK does not match keyring containerKeyEpochId",
        ));
    }
    let iv = decode_canonical_base64(&keyring.iv)
        .ok_or_else(|| SyncError::crypto("container KEK keyring IV invalid base64"))?;
    let ciphertext = decode_canonical_base64(&keyring.sealed)
        .ok_or_else(|| SyncError::crypto("container KEK keyring ciphertext invalid base64"))?;
    let aad = container_kek_keyring_aad(&keyring.container_id, &keyring.container_key_epoch_id)?;
    let plaintext =
        Zeroizing::new(crypto.aes_256_gcm_open(successor_kek, &iv, &aad, &ciphertext)?);
    let raw_entries = parse_keyring_entries(&plaintext, key_epoch - 1, "container KEK keyring")?;
    let mut entries = Vec::with_capacity(raw_entries.len());
    let mut seen_key_hashes: Vec<[u8; 32]> = Vec::with_capacity(1 + raw_entries.len());
    seen_key_hashes.push(sha256_bytes(successor_kek));
    let mut seen_ids: StringSet = StringSet::new();
    seen_ids.insert(keyring.container_key_epoch_id.clone());
    for (idx, raw) in raw_entries.into_iter().enumerate() {
        let material = Zeroizing::new(*raw.secret);
        let epoch_u32 = u32::try_from(idx + 1)
            .map_err(|_| SyncError::crypto("container KEK epoch overflow"))?;
        let committed_id = format!(
            "{CONTAINER_KEK_MATERIAL_ID_PREFIX}{}",
            hex_lower(raw.digest)
        );
        let recomputed =
            compute_container_kek_material_id(&keyring.container_id, epoch_u32, &material)?;
        if recomputed != committed_id {
            return Err(SyncError::Crypto(format!(
                "container KEK keyring entry {idx} does not match its committed epoch id"
            )));
        }
        let mat_hash = sha256_bytes(&*material);
        if seen_key_hashes.contains(&mat_hash) || !seen_ids.insert(committed_id.clone()) {
            return Err(SyncError::Crypto(format!(
                "container KEK keyring entry {idx} reuses key material or epoch id"
            )));
        }
        seen_key_hashes.push(mat_hash);
        entries.push(OpenedContainerKekEntry {
            key_epoch: epoch_u32,
            container_key_epoch_id: committed_id,
            key_material: material,
        });
    }
    Ok(entries)
}

/// Inputs for opening and verifying a container KEK predecessor bridge.
#[derive(Debug, Clone, Copy)]
pub struct ContainerKekPredecessorBridgeInput<'a> {
    /// Container identifier.
    pub container_id: &'a str,
    /// Predecessor epoch number (`>= 1`, must equal `successor_key_epoch - 1`).
    pub predecessor_key_epoch: u32,
    /// Authoritative committed predecessor `containerKeyEpochId`.
    pub predecessor_epoch_id: &'a str,
    /// Successor epoch number (`>= 2`).
    pub successor_key_epoch: u32,
    /// Authoritative committed successor `containerKeyEpochId`.
    pub successor_epoch_id: &'a str,
    /// Canonical base64 12-byte AES-GCM IV.
    pub iv_b64: &'a str,
    /// Canonical base64 AES-GCM ciphertext wrapping the 32-byte predecessor KEK.
    pub wrapped_key_b64: &'a str,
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
pub fn open_container_kek_predecessor_bridge<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    input: &ContainerKekPredecessorBridgeInput<'_>,
    successor_kek: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    if input.container_id.is_empty()
        || input.predecessor_key_epoch < 1
        || input.predecessor_key_epoch.checked_add(1) != Some(input.successor_key_epoch)
        || input.predecessor_epoch_id == input.successor_epoch_id
    {
        return Err(SyncError::crypto(
            "container KEK predecessor bridge parameters are invalid",
        ));
    }
    let expected_successor_id = compute_container_kek_material_id(
        input.container_id,
        input.successor_key_epoch,
        successor_kek,
    )?;
    if expected_successor_id != input.successor_epoch_id {
        return Err(SyncError::crypto(
            "successor KEK fails material ID verification for bridge",
        ));
    }
    let aad = container_kek_predecessor_bridge_aad(
        input.container_id,
        input.predecessor_epoch_id,
        input.successor_epoch_id,
    )?;
    let iv = decode_canonical_base64(input.iv_b64)
        .ok_or_else(|| SyncError::crypto("invalid base64 bridge IV"))?;
    let wrapped = decode_canonical_base64(input.wrapped_key_b64)
        .ok_or_else(|| SyncError::crypto("invalid base64 bridge wrappedKey"))?;
    let plain = Zeroizing::new(crypto.aes_256_gcm_open(successor_kek, &iv, &aad, &wrapped)?);
    let arr: [u8; 32] = plain
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::crypto("unwrapped predecessor KEK is not 32 bytes"))?;
    let predecessor = Zeroizing::new(arr);
    if *predecessor == *successor_kek {
        return Err(SyncError::crypto(
            "container KEK predecessor bridge reuses successor key material",
        ));
    }
    let recomputed = compute_container_kek_material_id(
        input.container_id,
        input.predecessor_key_epoch,
        &predecessor,
    )?;
    if recomputed != input.predecessor_epoch_id {
        return Err(SyncError::crypto(
            "unwrapped predecessor KEK fails material ID verification",
        ));
    }
    Ok(predecessor)
}
