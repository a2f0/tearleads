//! Document DEK commitments, domain-separated sealing keys, sealed DEK
//! keyrings, and DEK predecessor bridges matching
//! `@tearleads/crypto/src/keying/documentContentKey/*`.

use serde_json::Value;
use tearleads_client::ports::BulkCryptoPort;
use tearleads_core::canonical::CanonicalJson;
use tearleads_core::envelope::content_key::unwrap_content_key;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::limits::MAX_DOCUMENT_CONTENT_KEY_EPOCH;
use zeroize::Zeroizing;

use crate::sync::keys::crypto::{canonical_domain_bytes, canonical_obj, canonical_u64, hkdf_32};
use crate::sync::keys::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::keys::epoch_keys::{KeyFamily, KeyringEntry, SealedBridge};
use crate::sync::keys::sealing::{Base64Field, EpochKey, open_sealed};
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
    let domain = "tearleads.document.content-key-commitment";
    let commitment = derive_from_document_dek(domain, document_id, content_key_epoch, dek)?;
    Ok(hex_lower(&*commitment))
}

/// Derives 32 bytes from a document DEK, bound to `domain`, the document and the epoch.
fn derive_from_document_dek(
    domain: &str,
    document_id: &str,
    content_key_epoch: u32,
    dek: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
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

/// The keys of documents. A `contentKeyCommitment` is the name of a key.
pub(super) const DOCUMENT_DEKS: KeyFamily = KeyFamily {
    label: "document DEK",
    name_prefix: "",
    malformed_name: KeyingVerificationCode::HashMismatch,
    name_of: derive_document_content_key_commitment,
    max_epoch: MAX_DOCUMENT_CONTENT_KEY_EPOCH,
};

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
    derive_from_document_dek(domain, document_id, content_key_epoch, dek)
}

pub(super) fn document_dek_keyring_aad(
    document_id: &str,
    content_key_epoch: u32,
    content_key_commitment: &str,
) -> Result<Vec<u8>, SyncError> {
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
    canonical_domain_bytes("tearleads.document-content-key-keyring.aad", payload)
}

/// Opens a sealed document DEK keyring under `successor_dek` and proves every
/// entry matches its committed `contentKeyCommitment`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on decryption, length, or commitment failure.
pub(crate) fn open_document_dek_keyring<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    document_id: &str,
    content_key_epoch: u32,
    content_key_commitment: &str,
    iv_b64: &str,
    sealed_b64: &str,
    successor_dek: &[u8; 32],
) -> Result<Vec<KeyringEntry>, SyncError> {
    let current = EpochKey {
        epoch: content_key_epoch,
        name: content_key_commitment,
        key: successor_dek,
    };
    DOCUMENT_DEKS.check_keyring_key(document_id, &current)?;
    let seal_key =
        derive_document_dek_artifact_seal_key(document_id, content_key_epoch, successor_dek, true)?;
    let aad = document_dek_keyring_aad(document_id, content_key_epoch, content_key_commitment)?;
    let iv = Base64Field {
        text: iv_b64,
        refusal: "invalid base64 DEK keyring IV",
    };
    let sealed = Base64Field {
        text: sealed_b64,
        refusal: "invalid base64 DEK keyring ciphertext",
    };
    let plaintext = open_sealed(crypto, &seal_key, &aad, &iv, &sealed)?;
    DOCUMENT_DEKS.decode_keyring(document_id, &current, &plaintext)
}

/// Each epoch comes with the `contentKeyCommitment` of its key.
pub(super) fn document_dek_predecessor_bridge_aad(
    document_id: &str,
    (predecessor_epoch, predecessor_commitment): (u32, &str),
    (successor_epoch, successor_commitment): (u32, &str),
) -> Result<Vec<u8>, SyncError> {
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
    canonical_domain_bytes(
        "tearleads.document-content-key-predecessor-bridge.aad",
        payload,
    )
}

/// Opens a document DEK predecessor bridge and verifies the unwrapped DEK against
/// `predecessor_commitment` and against key-material reuse.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on invalid epochs, decryption failure, key reuse,
/// or commitment verification failure.
pub(crate) fn open_document_dek_predecessor_bridge<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    bridge: &SealedBridge<'_>,
    successor_dek: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    DOCUMENT_DEKS.check_sealed_bridge(bridge, successor_dek)?;
    let document_id = bridge.object_id;
    let seal_key = derive_document_dek_artifact_seal_key(
        document_id,
        bridge.successor.0,
        successor_dek,
        false,
    )?;
    let aad =
        document_dek_predecessor_bridge_aad(document_id, bridge.predecessor, bridge.successor)?;
    DOCUMENT_DEKS.open_bridge(crypto, bridge, successor_dek, &seal_key, &aad)
}

/// The AAD of a document DEK that is wrapped to a container's public key. The document comes with
/// the epoch of its DEK, and the container with the ID of its key epoch.
pub(super) fn document_dek_wrap_aad(
    (document_id, content_key_epoch): (&str, u32),
    (container_id, container_key_epoch_id): (&str, &str),
    container_public_key: &[u8],
) -> Result<Vec<u8>, SyncError> {
    let fingerprint = hex_lower(&sha256_bytes(container_public_key));
    let payload = canonical_obj(vec![
        ("containerId", CanonicalJson::from(container_id)),
        (
            "containerKeyEpochId",
            CanonicalJson::from(container_key_epoch_id),
        ),
        (
            "containerKeyPublicKeyFingerprint",
            CanonicalJson::from(fingerprint.as_str()),
        ),
        (
            "contentKeyEpoch",
            canonical_u64(u64::from(content_key_epoch))?,
        ),
        ("objectId", CanonicalJson::from(document_id)),
        (
            "suite",
            CanonicalJson::from(DOCUMENT_CONTENT_KEY_WRAP_SUITE),
        ),
        ("version", canonical_u64(1)?),
    ])?;
    canonical_domain_bytes(CONTENT_KEY_KEM_WRAP_AAD_DOMAIN, payload)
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
        let aad = document_dek_wrap_aad(
            (document_id.as_str(), content_key_epoch),
            (cid, ep_id),
            &pair.public_key,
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
