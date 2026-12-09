//! Document Loro update record AEAD encryption and decryption matching
//! `packages/client-sdk/src/data/documents/shared/crypto.ts`.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::{CanonicalJson, KeyingHashDomain, keying_domain_hash};
use tearleads_core::hash::hmac_sha256;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use super::crypto::{canonical_domain_bytes, canonical_obj, canonical_u64, hkdf_32};
use super::crypto_dek::{
    AeadRecordOpening, DOCUMENT_CONTENT_RECORD_HKDF_SALT, open_aes_gcm_record_with_canary,
};
pub use super::crypto_dek::{
    OpenedDocumentDekEntry, derive_document_content_key_commitment,
    derive_document_dek_artifact_seal_key, open_document_dek_keyring,
    open_document_dek_predecessor_bridge,
};
use super::{SyncError, hex_lower};

/// Document & blob content-record encryption suite (`CONTENT_RECORD_ENCRYPTION_SUITE`).
pub const CONTENT_RECORD_ENCRYPTION_SUITE: &str = "aes-256-gcm-hkdf-sha256-record-key";
/// Document encrypted Loro update format tag.
pub const DOCUMENT_ENCRYPTED_LORO_UPDATE_FORMAT: &str = "tearleads.document.loro-update";

const DOCUMENT_PLAINTEXT_HASH_DOMAIN: &[u8] = b"tearleads.document.content-record-plaintext";

fn compute_document_plaintext_hmac(
    mac_key: &[u8; 32],
    plaintext: &[u8],
) -> Result<String, SyncError> {
    let domain_len = u32::try_from(DOCUMENT_PLAINTEXT_HASH_DOMAIN.len())
        .map_err(|_| SyncError::Crypto("plaintext hash domain overflow".to_owned()))?;
    let mut framed = Zeroizing::new(Vec::with_capacity(
        4 + DOCUMENT_PLAINTEXT_HASH_DOMAIN.len() + plaintext.len(),
    ));
    framed.extend_from_slice(&domain_len.to_be_bytes());
    framed.extend_from_slice(DOCUMENT_PLAINTEXT_HASH_DOMAIN);
    framed.extend_from_slice(plaintext);
    Ok(hex_lower(&*hmac_sha256(mac_key, &framed)?))
}

fn doc_record_entries<'a>(
    organization_id: &'a str,
    document_id: &'a str,
    content_key_epoch: u32,
    content_record_id: &'a str,
) -> Result<Vec<(&'a str, CanonicalJson<'a>)>, SyncError> {
    Ok(vec![
        ("version", canonical_u64(1)?),
        ("organizationId", CanonicalJson::from(organization_id)),
        ("objectKind", CanonicalJson::from("document")),
        ("objectId", CanonicalJson::from(document_id)),
        (
            "contentKeyEpoch",
            canonical_u64(u64::from(content_key_epoch))?,
        ),
        (
            "encryptionSuite",
            CanonicalJson::from(CONTENT_RECORD_ENCRYPTION_SUITE),
        ),
        ("contentRecordId", CanonicalJson::from(content_record_id)),
    ])
}

/// Computes `nonceDomainHash` for a document or blob content record.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on canonical encoding failure.
pub fn compute_content_record_nonce_domain_hash(
    version: u32,
    organization_id: &str,
    object_kind: &str,
    object_id: &str,
    content_key_epoch: u32,
    content_record_id: &str,
) -> Result<String, SyncError> {
    let payload = canonical_obj(vec![
        ("version", canonical_u64(u64::from(version))?),
        ("organizationId", CanonicalJson::from(organization_id)),
        ("objectKind", CanonicalJson::from(object_kind)),
        ("objectId", CanonicalJson::from(object_id)),
        (
            "contentKeyEpoch",
            canonical_u64(u64::from(content_key_epoch))?,
        ),
        (
            "encryptionSuite",
            CanonicalJson::from(CONTENT_RECORD_ENCRYPTION_SUITE),
        ),
        ("contentRecordId", CanonicalJson::from(content_record_id)),
    ])?;
    let digest = keying_domain_hash(
        KeyingHashDomain::ContentRecordNonceDomain,
        &CanonicalJson::Object(payload),
    );
    Ok(hex_lower(&digest))
}

/// Computes `metadataHash` for a document Loro update record.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on canonical encoding failure.
pub fn compute_document_content_record_metadata_hash(
    document_id: &str,
    update_id: &str,
    partial_start_vv: &str,
    partial_end_vv: &str,
    dependency_vv: &str,
    plaintext_hash: &str,
) -> Result<String, SyncError> {
    let payload = canonical_obj(vec![
        (
            "dependencyVersionVector",
            CanonicalJson::from(dependency_vv),
        ),
        ("documentId", CanonicalJson::from(document_id)),
        (
            "partialEndVersionVector",
            CanonicalJson::from(partial_end_vv),
        ),
        (
            "partialStartVersionVector",
            CanonicalJson::from(partial_start_vv),
        ),
        ("plaintextHash", CanonicalJson::from(plaintext_hash)),
        ("recordKind", CanonicalJson::from("loro_update")),
        ("updateId", CanonicalJson::from(update_id)),
        ("version", canonical_u64(1)?),
    ])?;
    let digest = keying_domain_hash(
        KeyingHashDomain::DocumentContentRecordMetadata,
        &CanonicalJson::Object(payload),
    );
    Ok(hex_lower(&digest))
}

/// Computes `ciphertextHash` over the serialized `encryptedData` JSON string.
#[must_use]
pub fn compute_document_content_record_ciphertext_hash(encrypted_data: &str) -> String {
    let digest = keying_domain_hash(
        KeyingHashDomain::DocumentContentRecordCiphertext,
        &CanonicalJson::from(encrypted_data),
    );
    hex_lower(&digest)
}

/// Computes the canonical AAD bytes for a document Loro update record.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on canonical encoding failure.
pub fn document_content_record_aad(
    organization_id: &str,
    document_id: &str,
    content_key_epoch: u32,
    content_record_id: &str,
    metadata_hash: &str,
    nonce_domain_hash: &str,
) -> Result<Vec<u8>, SyncError> {
    let mut entries = doc_record_entries(
        organization_id,
        document_id,
        content_key_epoch,
        content_record_id,
    )?;
    entries.push(("metadataHash", CanonicalJson::from(metadata_hash)));
    entries.push(("nonceDomainHash", CanonicalJson::from(nonce_domain_hash)));
    canonical_domain_bytes(
        "tearleads.document.content-record-aad",
        canonical_obj(entries)?,
    )
}

/// Encrypted document Loro update ready for `WriteHeader` signing & sync push.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncryptedDocumentUpdate {
    /// Canonical JSON `encryptedData` wire string.
    pub encrypted_data: String,
    /// Keyed HMAC-SHA256 hex digest of `plaintext`.
    pub plaintext_hash: String,
    /// Domain-separated metadata hash signed inside `WriteHeader`.
    pub metadata_hash: String,
    /// Domain-separated ciphertext hash signed inside `WriteHeader`.
    pub ciphertext_hash: String,
    /// Domain-separated nonce domain hash.
    pub nonce_domain_hash: String,
}

/// Metadata identifying one document Loro update record for encryption or decryption.
#[derive(Debug, Clone, Copy)]
pub struct DocumentUpdateRecordMeta<'a> {
    /// Owning organization ID.
    pub organization_id: &'a str,
    /// Server document ID.
    pub document_id: &'a str,
    /// Positive content-key epoch.
    pub content_key_epoch: u32,
    /// Unique update UUID (`contentRecordId`).
    pub update_id: &'a str,
    /// Base64 Loro `partialStartVersionVector`.
    pub partial_start_vv: &'a str,
    /// Base64 Loro `partialEndVersionVector`.
    pub partial_end_vv: &'a str,
    /// Base64 Loro `dependencyVersionVector`.
    pub dependency_vv: &'a str,
}

/// Encrypts one Loro update payload matching `encryptDocumentPendingUpdate`.
///
/// # Errors
/// Returns [`SyncError`] on HKDF, RNG, or AES-256-GCM failure.
pub fn encrypt_document_loro_update<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    dek: &[u8; 32],
    meta: &DocumentUpdateRecordMeta<'_>,
    plaintext: &[u8],
) -> Result<EncryptedDocumentUpdate, SyncError> {
    let mut iv = [0_u8; 12];
    rng.fill_bytes(&mut iv)?;
    encrypt_document_loro_update_with_iv(crypto, dek, meta, plaintext, &iv)
}

struct DocumentRecordKeys {
    rec_key: Zeroizing<[u8; 32]>,
    mac_key: Zeroizing<[u8; 32]>,
}

fn derive_document_record_keys(
    dek: &[u8; 32],
    meta: &DocumentUpdateRecordMeta<'_>,
) -> Result<DocumentRecordKeys, SyncError> {
    let base_entries = doc_record_entries(
        meta.organization_id,
        meta.document_id,
        meta.content_key_epoch,
        meta.update_id,
    )?;
    let rec_key = hkdf_32(
        dek,
        DOCUMENT_CONTENT_RECORD_HKDF_SALT,
        &canonical_domain_bytes(
            "tearleads.document.content-record-key-info",
            canonical_obj(base_entries.clone())?,
        )?,
    )?;
    let mac_key = hkdf_32(
        dek,
        DOCUMENT_CONTENT_RECORD_HKDF_SALT,
        &canonical_domain_bytes(
            "tearleads.document.content-record-plaintext-hash-key-info",
            canonical_obj(base_entries)?,
        )?,
    )?;
    Ok(DocumentRecordKeys { rec_key, mac_key })
}

/// Deterministic-IV variant of [`encrypt_document_loro_update`] for KAT verification.
///
/// # Errors
/// Returns [`SyncError`] on HKDF or AES-256-GCM failure.
pub fn encrypt_document_loro_update_with_iv<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    dek: &[u8; 32],
    meta: &DocumentUpdateRecordMeta<'_>,
    plaintext: &[u8],
    iv: &[u8; 12],
) -> Result<EncryptedDocumentUpdate, SyncError> {
    let commitment =
        derive_document_content_key_commitment(meta.document_id, meta.content_key_epoch, dek)?;
    let nonce_domain_hash = compute_content_record_nonce_domain_hash(
        1,
        meta.organization_id,
        "document",
        meta.document_id,
        meta.content_key_epoch,
        meta.update_id,
    )?;
    let DocumentRecordKeys { rec_key, mac_key } = derive_document_record_keys(dek, meta)?;
    let plaintext_hash = compute_document_plaintext_hmac(&mac_key, plaintext)?;
    let metadata_hash = compute_document_content_record_metadata_hash(
        meta.document_id,
        meta.update_id,
        meta.partial_start_vv,
        meta.partial_end_vv,
        meta.dependency_vv,
        &plaintext_hash,
    )?;
    let aad = document_content_record_aad(
        meta.organization_id,
        meta.document_id,
        meta.content_key_epoch,
        meta.update_id,
        &metadata_hash,
        &nonce_domain_hash,
    )?;
    let ct = crypto.aes_256_gcm_seal(&*rec_key, iv, &aad, plaintext)?;
    let iv_b64 = encode_canonical_base64(iv);
    let ct_b64 = encode_canonical_base64(&ct);
    let env = canonical_obj(vec![
        ("ciphertext", CanonicalJson::from(ct_b64.as_str())),
        (
            "contentKeyCommitment",
            CanonicalJson::from(commitment.as_str()),
        ),
        (
            "contentKeyEpoch",
            canonical_u64(u64::from(meta.content_key_epoch))?,
        ),
        ("contentRecordId", CanonicalJson::from(meta.update_id)),
        (
            "encryptionSuite",
            CanonicalJson::from(CONTENT_RECORD_ENCRYPTION_SUITE),
        ),
        (
            "format",
            CanonicalJson::from(DOCUMENT_ENCRYPTED_LORO_UPDATE_FORMAT),
        ),
        ("iv", CanonicalJson::from(iv_b64.as_str())),
        ("metadataHash", CanonicalJson::from(metadata_hash.as_str())),
        (
            "nonceDomainHash",
            CanonicalJson::from(nonce_domain_hash.as_str()),
        ),
        ("version", canonical_u64(1)?),
    ])?;
    let encrypted_data = CanonicalJson::Object(env).to_canonical_string();
    let ciphertext_hash = compute_document_content_record_ciphertext_hash(&encrypted_data);
    Ok(EncryptedDocumentUpdate {
        encrypted_data,
        plaintext_hash,
        metadata_hash,
        ciphertext_hash,
        nonce_domain_hash,
    })
}

/// Typed result of decrypting a committed document Loro update envelope.
pub enum DocumentRecordDecryptOutcome {
    /// AEAD tag and keyed `plaintextHash` both verified.
    Plaintext(Zeroizing<Vec<u8>>),
    /// AEAD opened under the committed DEK, but keyed `plaintextHash` disagreed.
    PlaintextIntegrityMismatch,
    /// AEAD refused twice under the committed DEK with bracketed record-sized
    /// canaries passing (`ContentKeyCommitment.tla`: voidable at `Decrypt`).
    AeadRefused(String),
}

impl std::fmt::Debug for DocumentRecordDecryptOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Plaintext(bytes) => write!(f, "Plaintext([REDACTED; {} bytes])", bytes.len()),
            Self::PlaintextIntegrityMismatch => write!(f, "PlaintextIntegrityMismatch"),
            Self::AeadRefused(msg) => write!(f, "AeadRefused({msg:?})"),
        }
    }
}

/// Decrypts and authenticates one wire `encryptedData` JSON envelope, returning
/// a typed [`DocumentRecordDecryptOutcome`] so callers distinguish voidable
/// under-committed-key failures (`AeadRefused` after bracketed canaries and
/// `PlaintextIntegrityMismatch`) from non-void envelope errors
/// (`encrypted_record`), `contentKeyCommitment` mismatches (`content_key`), and
/// runtime/canary failures (`decrypt_runtime`).
///
/// # Errors
/// Returns [`SyncError::Crypto`] on envelope shape/header/hash/commitment
/// mismatch (`ContentKeyCommitment.md`: never void!), or [`SyncError::Port`] on
/// `BulkCryptoPort` / canary runtime failure.
pub fn decrypt_document_loro_update_typed<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    dek: &[u8; 32],
    meta: &DocumentUpdateRecordMeta<'_>,
    expected_plaintext_hash: &str,
    encrypted_data: &str,
) -> Result<DocumentRecordDecryptOutcome, SyncError> {
    let parsed: Value = serde_json::from_str(encrypted_data)
        .map_err(|_| SyncError::Crypto("invalid encryptedData JSON".to_owned()))?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| SyncError::Crypto("encryptedData must be a JSON object".to_owned()))?;
    let get_s = |k: &str| obj.get(k).and_then(Value::as_str);
    if get_s("format") != Some(DOCUMENT_ENCRYPTED_LORO_UPDATE_FORMAT)
        || obj.get("version").and_then(Value::as_u64) != Some(1)
        || get_s("encryptionSuite") != Some(CONTENT_RECORD_ENCRYPTION_SUITE)
        || obj.get("contentKeyEpoch").and_then(Value::as_u64)
            != Some(u64::from(meta.content_key_epoch))
        || get_s("contentRecordId") != Some(meta.update_id)
    {
        return Err(SyncError::Crypto(
            "encryptedData header fields do not match update metadata".to_owned(),
        ));
    }
    let expected_nonce_hash = compute_content_record_nonce_domain_hash(
        1,
        meta.organization_id,
        "document",
        meta.document_id,
        meta.content_key_epoch,
        meta.update_id,
    )?;
    if get_s("nonceDomainHash") != Some(expected_nonce_hash.as_str()) {
        return Err(SyncError::Crypto(
            "encryptedData nonceDomainHash mismatch".to_owned(),
        ));
    }
    let expected_meta_hash = compute_document_content_record_metadata_hash(
        meta.document_id,
        meta.update_id,
        meta.partial_start_vv,
        meta.partial_end_vv,
        meta.dependency_vv,
        expected_plaintext_hash,
    )?;
    if get_s("metadataHash") != Some(expected_meta_hash.as_str()) {
        return Err(SyncError::Crypto(
            "encryptedData metadataHash mismatch".to_owned(),
        ));
    }
    let (Some(iv_s), Some(ct_s)) = (get_s("iv"), get_s("ciphertext")) else {
        return Err(SyncError::Crypto(
            "encryptedData missing iv or ciphertext".to_owned(),
        ));
    };
    let (Some(iv), Some(ct)) = (decode_canonical_base64(iv_s), decode_canonical_base64(ct_s))
    else {
        return Err(SyncError::Crypto(
            "encryptedData iv or ciphertext is invalid base64".to_owned(),
        ));
    };
    let iv_arr: [u8; 12] = iv
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::Crypto("encryptedData iv must be 12 bytes".to_owned()))?;
    // Verify `contentKeyCommitment` against `dek` before invoking AES-GCM
    // (`ContentKeyCommitment.tla`: a stale/wrong DEK MUST hold cursor, never void).
    let claimed_comm = get_s("contentKeyCommitment").ok_or_else(|| {
        SyncError::Crypto("encryptedData missing contentKeyCommitment".to_owned())
    })?;
    let commitment =
        derive_document_content_key_commitment(meta.document_id, meta.content_key_epoch, dek)?;
    if claimed_comm != commitment {
        return Err(SyncError::Crypto(
            "encryptedData contentKeyCommitment does not match epoch DEK".to_owned(),
        ));
    }
    let DocumentRecordKeys { rec_key, mac_key } = derive_document_record_keys(dek, meta)?;
    let aad = document_content_record_aad(
        meta.organization_id,
        meta.document_id,
        meta.content_key_epoch,
        meta.update_id,
        &expected_meta_hash,
        &expected_nonce_hash,
    )?;
    let plaintext = match open_aes_gcm_record_with_canary(crypto, &rec_key, &iv_arr, &aad, &ct)? {
        AeadRecordOpening::Opened(bytes) => bytes,
        AeadRecordOpening::ConfirmedRefused(msg) => {
            return Ok(DocumentRecordDecryptOutcome::AeadRefused(msg));
        }
    };
    let actual_plaintext_hash = compute_document_plaintext_hmac(&mac_key, &plaintext)?;
    if actual_plaintext_hash != expected_plaintext_hash {
        return Ok(DocumentRecordDecryptOutcome::PlaintextIntegrityMismatch);
    }
    Ok(DocumentRecordDecryptOutcome::Plaintext(plaintext))
}

/// Decrypts and authenticates one wire `encryptedData` JSON envelope, verifying
/// `contentKeyCommitment`, `nonceDomainHash`, `metadataHash`, AES-256-GCM AAD,
/// and the keyed HMAC-SHA256 `plaintextHash`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] or [`SyncError::Port`] if any check fails.
pub fn decrypt_document_loro_update<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    dek: &[u8; 32],
    meta: &DocumentUpdateRecordMeta<'_>,
    expected_plaintext_hash: &str,
    encrypted_data: &str,
) -> Result<Zeroizing<Vec<u8>>, SyncError> {
    match decrypt_document_loro_update_typed(
        crypto,
        dek,
        meta,
        expected_plaintext_hash,
        encrypted_data,
    )? {
        DocumentRecordDecryptOutcome::Plaintext(bytes) => Ok(bytes),
        DocumentRecordDecryptOutcome::PlaintextIntegrityMismatch => Err(SyncError::Crypto(
            "decrypted Loro update fails keyed plaintextHash verification".to_owned(),
        )),
        DocumentRecordDecryptOutcome::AeadRefused(msg) => Err(SyncError::Crypto(msg)),
    }
}
