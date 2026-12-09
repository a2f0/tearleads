//! Document DEK commitments, domain-separated sealing keys, sealed DEK
//! keyrings, and DEK predecessor bridges matching
//! `@tearleads/crypto/src/keying/documentContentKey/*`.

use tearleads_client::ports::BulkCryptoPort;
use tearleads_core::canonical::CanonicalJson;
use tearleads_core::keying::base64::decode_canonical_base64;
use zeroize::Zeroizing;

use super::crypto::{canonical_domain_bytes, canonical_obj, canonical_u64, hkdf_32};
use super::{SyncError, hex_lower};

pub(super) const DOCUMENT_CONTENT_RECORD_HKDF_SALT: &[u8] =
    b"tearleads.document.content-record-hkdf-salt";
const DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE: &str =
    "tearleads.document.content-key-wrap.aes-256-gcm-predecessor-dek";
const DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE: &str =
    "tearleads.document.content-key-keyring.aes-256-gcm-current-dek";

const KEYRING_FORMAT_VERSION: u32 = 1;
const KEYRING_HEADER_BYTES: usize = 8;
const KEYRING_ENTRY_BYTES: usize = 64;

/// Computes the 64-hex HKDF-SHA-256 `contentKeyCommitment` binding a 32-byte
/// document DEK to `(document_id, content_key_epoch)` (`ContentKeyCommitment.tla`).
///
/// # Errors
/// Returns [`SyncError::Crypto`] if `document_id` is empty or `content_key_epoch < 1`.
pub fn derive_document_content_key_commitment(
    document_id: &str,
    content_key_epoch: u32,
    dek: &[u8; 32],
) -> Result<String, SyncError> {
    if document_id.is_empty() || content_key_epoch < 1 {
        return Err(SyncError::Crypto(
            "document content-key commitment requires documentId and epoch >= 1".to_owned(),
        ));
    }
    let payload = canonical_obj(vec![
        ("version", canonical_u64(1)?),
        ("objectKind", CanonicalJson::from("document")),
        ("objectId", CanonicalJson::from(document_id)),
        (
            "contentKeyEpoch",
            canonical_u64(u64::from(content_key_epoch))?,
        ),
    ])?;
    let info = canonical_domain_bytes("tearleads.document.content-key-commitment", payload)?;
    let out = hkdf_32(dek, DOCUMENT_CONTENT_RECORD_HKDF_SALT, &info)?;
    Ok(hex_lower(&*out))
}

/// Derives the domain-separated 32-byte sealing key for a document DEK keyring
/// or predecessor bridge (`deriveDocumentContentKeyArtifactSealKey`).
///
/// # Errors
/// Returns [`SyncError::Crypto`] on HKDF failure.
pub fn derive_document_dek_artifact_seal_key(
    document_id: &str,
    content_key_epoch: u32,
    dek: &[u8; 32],
    for_keyring: bool,
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    let domain = if for_keyring {
        "tearleads.document-content-key-keyring.seal-key"
    } else {
        "tearleads.document-content-key-predecessor-bridge.seal-key"
    };
    let payload = canonical_obj(vec![
        ("version", canonical_u64(1)?),
        ("objectKind", CanonicalJson::from("document")),
        ("objectId", CanonicalJson::from(document_id)),
        (
            "contentKeyEpoch",
            canonical_u64(u64::from(content_key_epoch))?,
        ),
    ])?;
    let info = canonical_domain_bytes(domain, payload)?;
    hkdf_32(dek, DOCUMENT_CONTENT_RECORD_HKDF_SALT, &info)
}

/// Recovered predecessor document DEK entry from a sealed DEK keyring.
#[derive(Debug)]
pub struct OpenedDocumentDekEntry {
    /// 1-based predecessor epoch.
    pub content_key_epoch: u32,
    /// Verified 64-hex `contentKeyCommitment`.
    pub content_key_commitment: String,
    /// 32-byte document DEK (zeroized on drop).
    pub key_material: Zeroizing<[u8; 32]>,
}

/// Opens a sealed document DEK keyring under `successor_dek` and proves every
/// entry matches its committed `contentKeyCommitment`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on decryption, length, or commitment failure.
pub fn open_document_dek_keyring<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    document_id: &str,
    content_key_epoch: u32,
    content_key_commitment: &str,
    iv_b64: &str,
    sealed_b64: &str,
    successor_dek: &[u8; 32],
) -> Result<Vec<OpenedDocumentDekEntry>, SyncError> {
    if content_key_epoch < 2 {
        return Err(SyncError::Crypto(
            "document DEK keyring requires contentKeyEpoch >= 2".to_owned(),
        ));
    }
    if derive_document_content_key_commitment(document_id, content_key_epoch, successor_dek)?
        != content_key_commitment
    {
        return Err(SyncError::Crypto(
            "successor DEK does not match keyring contentKeyCommitment".to_owned(),
        ));
    }
    let seal_key =
        derive_document_dek_artifact_seal_key(document_id, content_key_epoch, successor_dek, true)?;
    let payload = canonical_obj(vec![
        ("version", canonical_u64(1)?),
        (
            "sealingSuite",
            CanonicalJson::from(DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE),
        ),
        ("documentId", CanonicalJson::from(document_id)),
        (
            "contentKeyEpoch",
            canonical_u64(u64::from(content_key_epoch))?,
        ),
        (
            "contentKeyCommitment",
            CanonicalJson::from(content_key_commitment),
        ),
    ])?;
    let aad = canonical_domain_bytes("tearleads.document-content-key-keyring.aad", payload)?;
    let iv = decode_canonical_base64(iv_b64)
        .ok_or_else(|| SyncError::Crypto("invalid base64 DEK keyring IV".to_owned()))?;
    let sealed = decode_canonical_base64(sealed_b64)
        .ok_or_else(|| SyncError::Crypto("invalid base64 DEK keyring ciphertext".to_owned()))?;
    let plain = Zeroizing::new(crypto.aes_256_gcm_open(&*seal_key, &iv, &aad, &sealed)?);
    let expected = usize::try_from(content_key_epoch - 1)
        .map_err(|_| SyncError::Crypto("DEK keyring epoch overflow".to_owned()))?;
    if plain.len() != KEYRING_HEADER_BYTES + expected * KEYRING_ENTRY_BYTES {
        return Err(SyncError::Crypto(
            "document DEK keyring plaintext length mismatch".to_owned(),
        ));
    }
    let ver = u32::from_be_bytes(
        plain
            .get(0..4)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(|| SyncError::Crypto("truncated DEK keyring header".to_owned()))?,
    );
    let count = u32::from_be_bytes(
        plain
            .get(4..8)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(|| SyncError::Crypto("truncated DEK keyring count".to_owned()))?,
    );
    if ver != KEYRING_FORMAT_VERSION || count != content_key_epoch - 1 {
        return Err(SyncError::Crypto(
            "document DEK keyring header mismatch".to_owned(),
        ));
    }
    let mut entries = Vec::with_capacity(expected);
    for idx in 0..expected {
        let off = KEYRING_HEADER_BYTES + idx * KEYRING_ENTRY_BYTES;
        let comm_bytes = plain
            .get(off..off + 32)
            .ok_or_else(|| SyncError::Crypto("truncated DEK keyring entry".to_owned()))?;
        let dek_bytes = plain
            .get(off + 32..off + 64)
            .ok_or_else(|| SyncError::Crypto("truncated DEK keyring entry".to_owned()))?;
        let mut dek = Zeroizing::new([0_u8; 32]);
        dek.copy_from_slice(dek_bytes);
        let epoch_u32 = u32::try_from(idx + 1)
            .map_err(|_| SyncError::Crypto("DEK keyring epoch overflow".to_owned()))?;
        let comm_hex = hex_lower(comm_bytes);
        if derive_document_content_key_commitment(document_id, epoch_u32, &dek)? != comm_hex {
            return Err(SyncError::Crypto(format!(
                "document DEK keyring entry {idx} fails contentKeyCommitment"
            )));
        }
        entries.push(OpenedDocumentDekEntry {
            content_key_epoch: epoch_u32,
            content_key_commitment: comm_hex,
            key_material: dek,
        });
    }
    Ok(entries)
}

/// Opens a document DEK predecessor bridge and verifies the unwrapped DEK against
/// `predecessor_commitment`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on decryption or commitment verification failure.
#[allow(clippy::too_many_arguments)]
pub fn open_document_dek_predecessor_bridge<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    document_id: &str,
    predecessor_epoch: u32,
    predecessor_commitment: &str,
    successor_epoch: u32,
    successor_commitment: &str,
    iv_b64: &str,
    wrapped_key_b64: &str,
    successor_dek: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    let seal_key =
        derive_document_dek_artifact_seal_key(document_id, successor_epoch, successor_dek, false)?;
    let payload = canonical_obj(vec![
        ("version", canonical_u64(1)?),
        (
            "wrappingSuite",
            CanonicalJson::from(DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE),
        ),
        ("documentId", CanonicalJson::from(document_id)),
        (
            "predecessorEpoch",
            canonical_u64(u64::from(predecessor_epoch))?,
        ),
        (
            "predecessorCommitment",
            CanonicalJson::from(predecessor_commitment),
        ),
        ("successorEpoch", canonical_u64(u64::from(successor_epoch))?),
        (
            "successorCommitment",
            CanonicalJson::from(successor_commitment),
        ),
    ])?;
    let aad = canonical_domain_bytes(
        "tearleads.document-content-key-predecessor-bridge.aad",
        payload,
    )?;
    let iv = decode_canonical_base64(iv_b64)
        .ok_or_else(|| SyncError::Crypto("invalid base64 DEK bridge IV".to_owned()))?;
    let wrapped = decode_canonical_base64(wrapped_key_b64)
        .ok_or_else(|| SyncError::Crypto("invalid base64 DEK bridge wrappedKey".to_owned()))?;
    let plain = Zeroizing::new(crypto.aes_256_gcm_open(&*seal_key, &iv, &aad, &wrapped)?);
    let arr: [u8; 32] = plain
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::Crypto("unwrapped predecessor DEK is not 32 bytes".to_owned()))?;
    let dek = Zeroizing::new(arr);
    if derive_document_content_key_commitment(document_id, predecessor_epoch, &dek)?
        != predecessor_commitment
    {
        return Err(SyncError::Crypto(
            "unwrapped predecessor DEK fails commitment verification".to_owned(),
        ));
    }
    Ok(dek)
}
