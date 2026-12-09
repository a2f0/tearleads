//! Container KEK deterministic ML-KEM-1024 wrapping keypairs, parent-KEK wraps,
//! sealed container KEK keyrings, and KEK predecessor bridges matching
//! `@tearleads/crypto/src/keying/containerKek/*`.

use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::{CanonicalJson, KeyingHashDomain, keying_domain_hash};
use tearleads_core::envelope::dek::{DekRecipient, WrappedDekRef, unwrap_dek, wrap_dek};
use tearleads_core::hash::{hkdf_sha256, sha256_bytes};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::ml_kem1024_keygen;
use zeroize::Zeroizing;

use super::crypto::{KemKeyPair, canonical_domain_bytes, canonical_obj, canonical_u64};
use super::{SyncError, hex_lower};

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
const KEYRING_FORMAT_VERSION: u32 = 1;
const KEYRING_HEADER_BYTES: usize = 8;
const KEYRING_ENTRY_BYTES: usize = 64;

/// Derives a container KEK's deterministic ML-KEM-1024 wrapping key pair.
///
/// # Errors
/// Returns [`SyncError::Crypto`] when `container_id` is empty or derivation fails.
pub fn derive_container_kek_wrapping_key_pair(
    container_id: &str,
    kek: &[u8; 32],
) -> Result<KemKeyPair, SyncError> {
    if container_id.is_empty() {
        return Err(SyncError::Crypto(
            "Container wrapping derivation requires a non-empty container ID".to_owned(),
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
        return Err(SyncError::Crypto(
            "Container KEK commitment requires containerId and keyEpoch >= 1".to_owned(),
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
    .map_err(|err| SyncError::Crypto(format!("parent container KEK wrap failed: {err:?}")))?;
    let entry = wrapped
        .first()
        .ok_or_else(|| SyncError::Crypto("wrap_dek returned no recipient".to_owned()))?;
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
        .ok_or_else(|| SyncError::Crypto("invalid base64 kemCipherText".to_owned()))?;
    let wrapped_key = decode_canonical_base64(wrapped_key_b64)
        .ok_or_else(|| SyncError::Crypto("invalid base64 wrappedKey".to_owned()))?;
    let fp = hex_lower(&sha256_bytes(&parent_pair.public_key));
    let raw = unwrap_dek(
        [WrappedDekRef {
            key_fingerprint: &fp,
            kem_ciphertext: &kem_ct,
            wrapped_key: &wrapped_key,
        }],
        &parent_pair.secret_key,
    )
    .map_err(|err| SyncError::Crypto(format!("parent container KEK unwrap failed: {err:?}")))?;
    let arr: [u8; 32] = raw
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::Crypto("unwrapped container KEK is not 32 bytes".to_owned()))?;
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

/// One predecessor container KEK entry opened from a [`ContainerKekKeyringWire`].
#[derive(Debug)]
pub struct OpenedContainerKekEntry {
    /// 1-based predecessor epoch number.
    pub key_epoch: u32,
    /// Committed epoch material ID (`tearleads.container-kek.v2.sha256:...`).
    pub container_key_epoch_id: String,
    /// 32-byte KEK material (zeroized on drop).
    pub key_material: Zeroizing<[u8; 32]>,
}

fn container_kek_keyring_aad(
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
        return Err(SyncError::Crypto(
            "container KEK keyring metadata is invalid".to_owned(),
        ));
    }
    let iv = decode_canonical_base64(&keyring.iv)
        .ok_or_else(|| SyncError::Crypto("container KEK keyring IV invalid base64".to_owned()))?;
    let ciphertext = decode_canonical_base64(&keyring.sealed).ok_or_else(|| {
        SyncError::Crypto("container KEK keyring ciphertext invalid base64".to_owned())
    })?;
    let aad = container_kek_keyring_aad(&keyring.container_id, &keyring.container_key_epoch_id)?;
    let plaintext =
        Zeroizing::new(crypto.aes_256_gcm_open(successor_kek, &iv, &aad, &ciphertext)?);
    let expected_entries = usize::try_from(key_epoch - 1)
        .map_err(|_| SyncError::Crypto("container KEK keyring count overflow".to_owned()))?;
    if plaintext.len() != KEYRING_HEADER_BYTES + expected_entries * KEYRING_ENTRY_BYTES {
        return Err(SyncError::Crypto(
            "container KEK keyring plaintext length mismatch".to_owned(),
        ));
    }
    let ver = u32::from_be_bytes(
        plaintext
            .get(0..4)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(|| SyncError::Crypto("truncated container keyring header".to_owned()))?,
    );
    let count = u32::from_be_bytes(
        plaintext
            .get(4..8)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(|| SyncError::Crypto("truncated container keyring count".to_owned()))?,
    );
    if ver != KEYRING_FORMAT_VERSION || count != key_epoch - 1 {
        return Err(SyncError::Crypto(
            "container KEK keyring header count mismatch".to_owned(),
        ));
    }
    let mut entries = Vec::with_capacity(expected_entries);
    for idx in 0..expected_entries {
        let off = KEYRING_HEADER_BYTES + idx * KEYRING_ENTRY_BYTES;
        let id_hash = plaintext
            .get(off..off + 32)
            .ok_or_else(|| SyncError::Crypto("truncated container keyring entry".to_owned()))?;
        let key_slice = plaintext
            .get(off + 32..off + 64)
            .ok_or_else(|| SyncError::Crypto("truncated container keyring entry".to_owned()))?;
        let mut material = Zeroizing::new([0_u8; 32]);
        material.copy_from_slice(key_slice);
        let epoch_u32 = u32::try_from(idx + 1)
            .map_err(|_| SyncError::Crypto("container KEK epoch overflow".to_owned()))?;
        let committed_id = format!("{CONTAINER_KEK_MATERIAL_ID_PREFIX}{}", hex_lower(id_hash));
        let recomputed =
            compute_container_kek_material_id(&keyring.container_id, epoch_u32, &material)?;
        if recomputed != committed_id {
            return Err(SyncError::Crypto(format!(
                "container KEK keyring entry {idx} does not match its committed epoch id"
            )));
        }
        entries.push(OpenedContainerKekEntry {
            key_epoch: epoch_u32,
            container_key_epoch_id: committed_id,
            key_material: material,
        });
    }
    Ok(entries)
}

/// Opens a container KEK predecessor bridge sealed under `successor_kek`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on decryption failure or wrong length.
pub fn open_container_kek_predecessor_bridge<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    container_id: &str,
    predecessor_epoch_id: &str,
    successor_epoch_id: &str,
    iv_b64: &str,
    wrapped_key_b64: &str,
    successor_kek: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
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
    let aad = canonical_domain_bytes("tearleads.container-kek-predecessor-bridge.aad", payload)?;
    let iv = decode_canonical_base64(iv_b64)
        .ok_or_else(|| SyncError::Crypto("invalid base64 bridge IV".to_owned()))?;
    let wrapped = decode_canonical_base64(wrapped_key_b64)
        .ok_or_else(|| SyncError::Crypto("invalid base64 bridge wrappedKey".to_owned()))?;
    let plain = Zeroizing::new(crypto.aes_256_gcm_open(successor_kek, &iv, &aad, &wrapped)?);
    let arr: [u8; 32] = plain
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::Crypto("unwrapped predecessor KEK is not 32 bytes".to_owned()))?;
    Ok(Zeroizing::new(arr))
}
