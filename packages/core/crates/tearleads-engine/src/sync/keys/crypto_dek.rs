//! Document DEK commitments, domain-separated sealing keys, sealed DEK
//! keyrings, and DEK predecessor bridges matching
//! `@tearleads/crypto/src/keying/documentContentKey/*`.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, PortError};
use tearleads_core::canonical::{CanonicalJson, StringSet};
use tearleads_core::envelope::content_key::unwrap_content_key;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use zeroize::Zeroizing;

use crate::sync::keys::crypto::{
    canonical_domain_bytes, canonical_obj, canonical_u64, hkdf_32, parse_keyring_entries,
};
use crate::sync::keys::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::{SyncError, hex_lower};

pub(in crate::sync) const DOCUMENT_CONTENT_RECORD_HKDF_SALT: &[u8] =
    b"tearleads.document.content-record-hkdf-salt";
pub(in crate::sync) const CONTENT_KEY_KEM_WRAP_AAD_DOMAIN: &str =
    "tearleads.content-key-kem-wrap.aad";
/// Document content-key ML-KEM wrap suite (`DOCUMENT_CONTENT_KEY_WRAP_SUITE`).
pub const DOCUMENT_CONTENT_KEY_WRAP_SUITE: &str =
    "tearleads.document.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek";
/// Document content-key predecessor bridge wrap suite.
pub const DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE: &str =
    "tearleads.document.content-key-wrap.aes-256-gcm-predecessor-dek";
/// Document content-key keyring sealing suite.
pub const DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE: &str =
    "tearleads.document.content-key-keyring.aes-256-gcm-current-dek";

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
        return Err(SyncError::crypto(
            "document content-key commitment requires documentId and epoch >= 1",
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
pub struct OpenedDocumentDekEntry {
    /// 1-based predecessor epoch.
    pub content_key_epoch: u32,
    /// Verified 64-hex `contentKeyCommitment`.
    pub content_key_commitment: String,
    /// 32-byte document DEK (zeroized on drop).
    pub key_material: Zeroizing<[u8; 32]>,
}

impl std::fmt::Debug for OpenedDocumentDekEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpenedDocumentDekEntry")
            .field("content_key_epoch", &self.content_key_epoch)
            .field("content_key_commitment", &self.content_key_commitment)
            .field("key_material", &"[REDACTED]")
            .finish()
    }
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
        return Err(SyncError::crypto(
            "document DEK keyring requires contentKeyEpoch >= 2",
        ));
    }
    if derive_document_content_key_commitment(document_id, content_key_epoch, successor_dek)?
        != content_key_commitment
    {
        return Err(SyncError::crypto(
            "successor DEK does not match keyring contentKeyCommitment",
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
        .ok_or_else(|| SyncError::crypto("invalid base64 DEK keyring IV"))?;
    let sealed = decode_canonical_base64(sealed_b64)
        .ok_or_else(|| SyncError::crypto("invalid base64 DEK keyring ciphertext"))?;
    let plain = Zeroizing::new(crypto.aes_256_gcm_open(&*seal_key, &iv, &aad, &sealed)?);
    let raw_entries = parse_keyring_entries(&plain, content_key_epoch - 1, "document DEK keyring")?;
    let mut entries = Vec::with_capacity(raw_entries.len());
    let mut seen_key_hashes: Vec<[u8; 32]> = Vec::with_capacity(1 + raw_entries.len());
    seen_key_hashes.push(sha256_bytes(successor_dek));
    let mut seen_commitments: StringSet = StringSet::new();
    seen_commitments.insert(content_key_commitment.to_owned());
    for (idx, raw) in raw_entries.into_iter().enumerate() {
        let dek = Zeroizing::new(*raw.secret);
        let epoch_u32 =
            u32::try_from(idx + 1).map_err(|_| SyncError::crypto("DEK keyring epoch overflow"))?;
        let comm_hex = hex_lower(raw.digest);
        if derive_document_content_key_commitment(document_id, epoch_u32, &dek)? != comm_hex {
            return Err(SyncError::Crypto(format!(
                "document DEK keyring entry {idx} fails contentKeyCommitment"
            )));
        }
        let dek_hash = sha256_bytes(&*dek);
        if seen_key_hashes.contains(&dek_hash) || !seen_commitments.insert(comm_hex.clone()) {
            return Err(SyncError::Crypto(format!(
                "document DEK keyring entry {idx} reuses key material or commitment"
            )));
        }
        seen_key_hashes.push(dek_hash);
        entries.push(OpenedDocumentDekEntry {
            content_key_epoch: epoch_u32,
            content_key_commitment: comm_hex,
            key_material: dek,
        });
    }
    Ok(entries)
}

/// Inputs for opening and verifying a document DEK predecessor bridge.
#[derive(Debug, Clone, Copy)]
pub struct DocumentDekPredecessorBridgeInput<'a> {
    /// Document identifier.
    pub document_id: &'a str,
    /// Predecessor epoch (`>= 1`, must equal `successor_epoch - 1`).
    pub predecessor_epoch: u32,
    /// Authoritative 64-hex `contentKeyCommitment` for `predecessor_epoch`.
    pub predecessor_commitment: &'a str,
    /// Successor epoch (`>= 2`).
    pub successor_epoch: u32,
    /// Authoritative 64-hex `contentKeyCommitment` for `successor_epoch`.
    pub successor_commitment: &'a str,
    /// Canonical base64 12-byte AES-GCM IV.
    pub iv_b64: &'a str,
    /// Canonical base64 AES-GCM ciphertext wrapping the 32-byte predecessor DEK.
    pub wrapped_key_b64: &'a str,
}

/// Opens a document DEK predecessor bridge and verifies the unwrapped DEK against
/// `predecessor_commitment` and against key-material reuse.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on invalid epochs, decryption failure, key reuse,
/// or commitment verification failure.
pub fn open_document_dek_predecessor_bridge<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    input: &DocumentDekPredecessorBridgeInput<'_>,
    successor_dek: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    if input.document_id.is_empty()
        || input.predecessor_epoch < 1
        || input.predecessor_epoch.checked_add(1) != Some(input.successor_epoch)
        || input.predecessor_commitment == input.successor_commitment
    {
        return Err(SyncError::crypto(
            "document DEK predecessor bridge epochs or commitments are invalid",
        ));
    }
    if derive_document_content_key_commitment(
        input.document_id,
        input.successor_epoch,
        successor_dek,
    )? != input.successor_commitment
    {
        return Err(SyncError::crypto(
            "successor DEK fails commitment verification for bridge",
        ));
    }
    let seal_key = derive_document_dek_artifact_seal_key(
        input.document_id,
        input.successor_epoch,
        successor_dek,
        false,
    )?;
    let payload = canonical_obj(vec![
        ("version", canonical_u64(1)?),
        (
            "wrappingSuite",
            CanonicalJson::from(DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE),
        ),
        ("documentId", CanonicalJson::from(input.document_id)),
        (
            "predecessorEpoch",
            canonical_u64(u64::from(input.predecessor_epoch))?,
        ),
        (
            "predecessorCommitment",
            CanonicalJson::from(input.predecessor_commitment),
        ),
        (
            "successorEpoch",
            canonical_u64(u64::from(input.successor_epoch))?,
        ),
        (
            "successorCommitment",
            CanonicalJson::from(input.successor_commitment),
        ),
    ])?;
    let aad = canonical_domain_bytes(
        "tearleads.document-content-key-predecessor-bridge.aad",
        payload,
    )?;
    let iv = decode_canonical_base64(input.iv_b64)
        .ok_or_else(|| SyncError::crypto("invalid base64 DEK bridge IV"))?;
    let wrapped = decode_canonical_base64(input.wrapped_key_b64)
        .ok_or_else(|| SyncError::crypto("invalid base64 DEK bridge wrappedKey"))?;
    let plain = Zeroizing::new(crypto.aes_256_gcm_open(&*seal_key, &iv, &aad, &wrapped)?);
    let arr: [u8; 32] = plain
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::crypto("unwrapped predecessor DEK is not 32 bytes"))?;
    let dek = Zeroizing::new(arr);
    if *dek == *successor_dek {
        return Err(SyncError::crypto(
            "document DEK predecessor bridge reuses successor key material",
        ));
    }
    if derive_document_content_key_commitment(input.document_id, input.predecessor_epoch, &dek)?
        != input.predecessor_commitment
    {
        return Err(SyncError::crypto(
            "unwrapped predecessor DEK fails commitment verification",
        ));
    }
    Ok(dek)
}

/// Maximum ML-KEM target wraps evaluated per document DEK epoch to bound CPU work.
pub const MAX_DOCUMENT_DEK_TARGETS_PER_EPOCH: usize = 64;

/// Unwraps a document DEK from parsed ML-KEM target envelopes using any held
/// container KEK matching `containerKeyEpochId`, verifying `contentKeyCommitment`.
///
/// # Errors
/// Returns [`SyncError`] on excessive target count or commitment mismatch.
pub(crate) fn unwrap_document_dek_from_parsed_targets(
    document_id: crate::sync::ids::DocumentId<'_>,
    content_key_epoch: u32,
    expected_commitment: &str,
    targets: &[crate::sync::proj::projections_logs_parse::DocumentDekTargetWire],
    container_keks_by_epoch_id: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Option<Zeroizing<[u8; 32]>>, SyncError> {
    if targets.len() > MAX_DOCUMENT_DEK_TARGETS_PER_EPOCH {
        return Err(SyncError::Protocol(format!(
            "document DEK epoch target count ({}) exceeds {MAX_DOCUMENT_DEK_TARGETS_PER_EPOCH}",
            targets.len()
        )));
    }
    for target in targets {
        let (cid, ep_id) = (
            target.container_id.as_str(),
            target.container_key_epoch_id.as_str(),
        );
        let Some(container_kek) = container_keks_by_epoch_id.get(ep_id) else {
            continue;
        };
        let pair = derive_container_kek_wrapping_key_pair(cid, container_kek)?;
        let pk_fp = hex_lower(&sha256_bytes(&pair.public_key));
        let aad = canonical_domain_bytes(
            CONTENT_KEY_KEM_WRAP_AAD_DOMAIN,
            canonical_obj(vec![
                ("containerId", CanonicalJson::from(cid)),
                ("containerKeyEpochId", CanonicalJson::from(ep_id)),
                (
                    "containerKeyPublicKeyFingerprint",
                    CanonicalJson::from(pk_fp.as_str()),
                ),
                (
                    "contentKeyEpoch",
                    canonical_u64(u64::from(content_key_epoch))?,
                ),
                ("objectId", CanonicalJson::from(document_id.as_str())),
                (
                    "suite",
                    CanonicalJson::from(DOCUMENT_CONTENT_KEY_WRAP_SUITE),
                ),
                ("version", canonical_u64(1)?),
            ])?,
        )?;
        let (Some(kem_ct), Some(wrapped_key)) = (
            decode_canonical_base64(&target.kem_ciphertext_b64),
            decode_canonical_base64(&target.wrapped_key_b64),
        ) else {
            continue;
        };
        if let Ok(Some(opened)) = unwrap_content_key(&pair.secret_key, &kem_ct, &wrapped_key, &aad)
            && opened.len() == 32
        {
            let mut dek = Zeroizing::new([0_u8; 32]);
            dek.copy_from_slice(&opened);
            if derive_document_content_key_commitment(
                document_id.as_str(),
                content_key_epoch,
                &dek,
            )? == expected_commitment
            {
                return Ok(Some(dek));
            }
            // Ignore decoy wraps that fail commitment verification and continue
            // checking remaining targets so one forged wrap cannot block recovery.
        }
    }
    Ok(None)
}

/// Unwraps a document DEK from a bundle or log epoch's `targets` using any held
/// container KEK matching `containerKeyEpochId`, verifying `contentKeyCommitment`.
///
/// # Errors
/// Returns [`SyncError`] on invalid target encoding, excessive target count, or
/// commitment mismatch.
pub fn unwrap_document_dek_from_targets(
    document_id: &str,
    content_key_epoch: u32,
    expected_commitment: &str,
    targets: Option<&Vec<Value>>,
    container_keks_by_epoch_id: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Option<Zeroizing<[u8; 32]>>, SyncError> {
    let Some(targets) = targets else {
        return Ok(None);
    };
    let parsed = crate::sync::proj::projections_logs_parse::parse_document_dek_targets(targets)?;
    unwrap_document_dek_from_parsed_targets(
        crate::sync::ids::DocumentId::new(document_id),
        content_key_epoch,
        expected_commitment,
        &parsed,
        container_keks_by_epoch_id,
    )
}

const AES_GCM_TAG_BYTES: usize = 16;

/// Outcome of opening an AES-256-GCM record with bracketed canary verification.
pub(in crate::sync) enum AeadRecordOpening {
    /// AEAD tag verified and plaintext opened.
    Opened(Zeroizing<Vec<u8>>),
    /// Two AES-GCM refusals bracketed by record-sized canaries under the same
    /// key and AAD (`ContentKeyCommitment.tla` / `aesGcmRecordOpening.ts`).
    ConfirmedRefused(String),
}

fn canary_plaintext(len: usize) -> Vec<u8> {
    (0..len)
        .map(|i| u8::try_from((i.wrapping_mul(31).wrapping_add(7)) & 0xff).unwrap_or(0))
        .collect()
}

fn round_trip_canary<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rec_key: &[u8; 32],
    aad: &[u8],
    canary_iv: &[u8; 12],
    expected: &[u8],
) -> Result<(), SyncError> {
    let sealed = crypto.aes_256_gcm_seal(rec_key, canary_iv, aad, expected)?;
    let opened = crypto.aes_256_gcm_open(rec_key, canary_iv, aad, &sealed)?;
    if opened.as_slice() != expected {
        return Err(SyncError::Port(PortError::CryptoFailed(
            "AES-GCM canary did not round-trip".to_owned(),
        )));
    }
    Ok(())
}

/// Opens an AES-256-GCM record matching `aesGcmRecordOpening.ts`:
/// on the first `PortError::CryptoFailed`, requires a record-sized canary
/// round-trip before and after a second refusal before blaming the record
/// (`ConfirmedRefused`). Any canary failure or non-auth port error propagates
/// as a non-void runtime error (`decrypt_runtime`).
pub(in crate::sync) fn open_aes_gcm_record_with_canary<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rec_key: &[u8; 32],
    iv: &[u8; 12],
    aad: &[u8],
    ct: &[u8],
) -> Result<AeadRecordOpening, SyncError> {
    let first_err = match crypto.aes_256_gcm_open(rec_key, iv, aad, ct) {
        Ok(pt) => return Ok(AeadRecordOpening::Opened(Zeroizing::new(pt))),
        Err(PortError::CryptoFailed(msg)) => msg,
        Err(err) => return Err(SyncError::Port(err)),
    };
    let mut canary_iv_1 = *iv;
    let mut canary_iv_2 = *iv;
    for b in &mut canary_iv_1 {
        *b ^= 0xa5;
    }
    for b in &mut canary_iv_2 {
        *b ^= 0x5a;
    }
    let canary = canary_plaintext(ct.len().saturating_sub(AES_GCM_TAG_BYTES));
    round_trip_canary(crypto, rec_key, aad, &canary_iv_1, &canary)?;
    match crypto.aes_256_gcm_open(rec_key, iv, aad, ct) {
        Ok(pt) => return Ok(AeadRecordOpening::Opened(Zeroizing::new(pt))),
        Err(PortError::CryptoFailed(_)) => {}
        Err(err) => return Err(SyncError::Port(err)),
    }
    round_trip_canary(crypto, rec_key, aad, &canary_iv_2, &canary)?;
    Ok(AeadRecordOpening::ConfirmedRefused(first_err))
}
