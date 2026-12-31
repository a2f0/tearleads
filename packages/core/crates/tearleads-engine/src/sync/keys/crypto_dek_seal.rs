//! Document DEK keyring and predecessor bridge sealing matching
//! `@tearleads/crypto/src/keying/documentContentKey/*`.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::{CanonicalJson, StringSet};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::document::{SealedText, assert_sealed_keyring_length};
use tearleads_core::keying::limits::{
    MAX_DOCUMENT_CONTENT_KEY_EPOCH, SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES,
    SEALED_DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode, read_artifact};
use zeroize::Zeroizing;

use crate::sync::keys::crypto::{canonical_domain_bytes, canonical_obj, canonical_u64};
use crate::sync::keys::crypto_dek::{
    DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE, DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
    DocumentDekPredecessorBridgeInput, derive_document_content_key_commitment,
    derive_document_dek_artifact_seal_key, open_document_dek_keyring,
    open_document_dek_predecessor_bridge,
};
use crate::sync::{SyncError, artifact_from_json, decode_sha256_hex, is_sha256_hex};

const KEYRING_FORMAT_VERSION: u32 = 1;

/// One verified predecessor DEK entry supplied to [`seal_document_dek_keyring`].
#[derive(Clone)]
pub(crate) struct DocumentDekKeyringEntryInput {
    /// Positive 1-based predecessor content-key epoch.
    pub content_key_epoch: u32,
    /// Verified 64-hex `contentKeyCommitment`.
    pub content_key_commitment: String,
    /// 32-byte document DEK material (zeroized on drop).
    pub key_material: Zeroizing<[u8; 32]>,
}

impl fmt::Debug for DocumentDekKeyringEntryInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DocumentDekKeyringEntryInput")
            .field("content_key_epoch", &self.content_key_epoch)
            .field("content_key_commitment", &self.content_key_commitment)
            .field("key_material", &"[REDACTED]")
            .finish()
    }
}

/// Wire representation of a document DEK predecessor bridge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DocumentDekPredecessorBridgeWire {
    /// Always `1`.
    pub version: u32,
    /// Always [`DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE`].
    pub wrapping_suite: String,
    /// Document identifier.
    pub document_id: String,
    /// Predecessor epoch (`>= 1`).
    pub predecessor_epoch: u32,
    /// 64-hex `contentKeyCommitment` for `predecessor_epoch`.
    pub predecessor_commitment: String,
    /// Successor epoch (`predecessor_epoch + 1`).
    pub successor_epoch: u32,
    /// 64-hex `contentKeyCommitment` for `successor_epoch`.
    pub successor_commitment: String,
    /// Canonical base64 12-byte AES-GCM IV.
    pub iv: String,
    /// Canonical base64 48-byte AES-GCM wrapped predecessor DEK.
    pub wrapped_key: String,
}

impl DocumentDekPredecessorBridgeWire {
    /// Serializes this predecessor bridge into canonical wire JSON.
    #[must_use]
    pub(crate) fn to_json(&self) -> Value {
        crate::json_obj! {
            "version": self.version,
            "wrappingSuite": &self.wrapping_suite,
            "documentId": &self.document_id,
            "predecessorEpoch": self.predecessor_epoch,
            "predecessorCommitment": &self.predecessor_commitment,
            "successorEpoch": self.successor_epoch,
            "successorCommitment": &self.successor_commitment,
            "iv": &self.iv,
            "wrappedKey": &self.wrapped_key,
        }
    }

    /// Serializes this bridge to wire JSON and computes its canonical hash in one pass.
    ///
    /// # Errors
    /// Returns [`SyncError`] if normalization or hashing fails.
    pub(crate) fn to_json_with_hash(&self) -> Result<(Value, String), SyncError> {
        let json = self.to_json();
        let hash = crate::sync::keys::crypto_wire::compute_document_dek_bridge_hash(&json)?;
        Ok((json, hash))
    }
}

/// Wire representation of a sealed document DEK keyring.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DocumentDekKeyringWire {
    /// Always `1`.
    pub version: u32,
    /// Always [`DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE`].
    pub sealing_suite: String,
    /// Document identifier.
    pub document_id: String,
    /// Successor content-key epoch (`>= 2`).
    pub content_key_epoch: u32,
    /// 64-hex `contentKeyCommitment` of `content_key_epoch`.
    pub content_key_commitment: String,
    /// Canonical base64 12-byte AES-GCM IV.
    pub iv: String,
    /// Canonical base64 AES-GCM ciphertext + tag sealing all predecessor DEKs.
    pub sealed: String,
}

impl DocumentDekKeyringWire {
    /// Serializes this DEK keyring into canonical wire JSON.
    #[must_use]
    pub(crate) fn to_json(&self) -> Value {
        crate::json_obj! {
            "version": self.version,
            "sealingSuite": &self.sealing_suite,
            "documentId": &self.document_id,
            "contentKeyEpoch": self.content_key_epoch,
            "contentKeyCommitment": &self.content_key_commitment,
            "iv": &self.iv,
            "sealed": &self.sealed,
        }
    }

    /// Serializes this keyring to wire JSON and computes its canonical hash in one pass.
    ///
    /// # Errors
    /// Returns [`SyncError`] if normalization or hashing fails.
    pub(crate) fn to_json_with_hash(&self) -> Result<(Value, String), SyncError> {
        let json = self.to_json();
        let hash = crate::sync::keys::crypto_wire::compute_document_dek_keyring_hash(&json)?;
        Ok((json, hash))
    }
}

/// Inputs for [`seal_document_dek_predecessor_bridge`].
pub(crate) struct SealDocumentDekBridgeInput<'a> {
    /// Document identifier.
    pub document_id: &'a str,
    /// Predecessor epoch (`>= 1`, must equal `successor_epoch - 1`).
    pub predecessor_epoch: u32,
    /// Verified 64-hex commitment for `predecessor_epoch`.
    pub predecessor_commitment: &'a str,
    /// 32-byte predecessor DEK.
    pub predecessor_dek: &'a [u8; 32],
    /// Successor epoch (`2..=MAX_DOCUMENT_CONTENT_KEY_EPOCH`).
    pub successor_epoch: u32,
    /// Verified 64-hex commitment for `successor_epoch`.
    pub successor_commitment: &'a str,
    /// 32-byte successor DEK.
    pub successor_dek: &'a [u8; 32],
}

impl fmt::Debug for SealDocumentDekBridgeInput<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SealDocumentDekBridgeInput")
            .field("document_id", &self.document_id)
            .field("predecessor_epoch", &self.predecessor_epoch)
            .field("predecessor_commitment", &self.predecessor_commitment)
            .field("predecessor_dek", &"[REDACTED]")
            .field("successor_epoch", &self.successor_epoch)
            .field("successor_commitment", &self.successor_commitment)
            .field("successor_dek", &"[REDACTED]")
            .finish()
    }
}

/// Seals a document DEK predecessor bridge under the successor DEK's
/// domain-separated HKDF sealing key and round-trip verifies via
/// [`open_document_dek_predecessor_bridge`].
///
/// # Errors
/// Returns [`SyncError`] on invalid epochs, key reuse, commitment mismatch, or AEAD failure.
pub(crate) fn seal_document_dek_predecessor_bridge<
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
>(
    crypto: &C,
    rng: &mut R,
    input: &SealDocumentDekBridgeInput<'_>,
) -> Result<DocumentDekPredecessorBridgeWire, SyncError> {
    if input.document_id.is_empty()
        || input.predecessor_epoch < 1
        || input.predecessor_epoch.checked_add(1) != Some(input.successor_epoch)
        || input.successor_epoch > MAX_DOCUMENT_CONTENT_KEY_EPOCH
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "document DEK predecessor bridge requires consecutive epochs within bounds",
        )));
    }
    if *input.predecessor_dek == *input.successor_dek
        || input.predecessor_commitment == input.successor_commitment
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::KeyEpochReuse,
            "document DEK predecessor bridge must use distinct key material and commitments",
        )));
    }
    if derive_document_content_key_commitment(
        input.document_id,
        input.predecessor_epoch,
        input.predecessor_dek,
    )? != input.predecessor_commitment
        || derive_document_content_key_commitment(
            input.document_id,
            input.successor_epoch,
            input.successor_dek,
        )? != input.successor_commitment
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "document DEK predecessor bridge keys do not match commitments",
        )));
    }

    let seal_key = derive_document_dek_artifact_seal_key(
        input.document_id,
        input.successor_epoch,
        input.successor_dek,
        false,
    )?;
    let aad = canonical_domain_bytes(
        "tearleads.document-content-key-predecessor-bridge.aad",
        canonical_obj(vec![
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
        ])?,
    )?;
    let mut iv = [0_u8; 12];
    rng.fill_bytes(&mut iv)?;
    let wrapped = crypto.aes_256_gcm_seal(&*seal_key, &iv, &aad, input.predecessor_dek)?;
    let wire = DocumentDekPredecessorBridgeWire {
        version: 1,
        wrapping_suite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE.to_owned(),
        document_id: input.document_id.to_owned(),
        predecessor_epoch: input.predecessor_epoch,
        predecessor_commitment: input.predecessor_commitment.to_owned(),
        successor_epoch: input.successor_epoch,
        successor_commitment: input.successor_commitment.to_owned(),
        iv: encode_canonical_base64(&iv),
        wrapped_key: encode_canonical_base64(&wrapped),
    };
    let round_tripped = open_document_dek_predecessor_bridge(
        crypto,
        &DocumentDekPredecessorBridgeInput {
            document_id: &wire.document_id,
            predecessor_epoch: wire.predecessor_epoch,
            predecessor_commitment: &wire.predecessor_commitment,
            successor_epoch: wire.successor_epoch,
            successor_commitment: &wire.successor_commitment,
            iv_b64: &wire.iv,
            wrapped_key_b64: &wire.wrapped_key,
        },
        input.successor_dek,
    )?;
    if *round_tripped != *input.predecessor_dek {
        return Err(SyncError::crypto(
            "document DEK predecessor bridge failed local round-trip verification",
        ));
    }
    Ok(wire)
}

/// Seals predecessor DEKs `1..(content_key_epoch)` under `successor_dek`'s
/// domain-separated HKDF keyring seal key, checking commitments, length via
/// `tearleads-core`, and round-trip opening via [`open_document_dek_keyring`].
///
/// # Errors
/// Returns [`SyncError`] on invalid epochs/entries, key reuse, commitment mismatch, or AEAD failure.
pub(crate) fn seal_document_dek_keyring<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    document_id: &str,
    content_key_epoch: u32,
    successor_commitment: &str,
    successor_dek: &[u8; 32],
    entries: &[DocumentDekKeyringEntryInput],
) -> Result<DocumentDekKeyringWire, SyncError> {
    if document_id.is_empty() || !(2..=MAX_DOCUMENT_CONTENT_KEY_EPOCH).contains(&content_key_epoch)
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "document DEK keyring requires non-empty documentId and epoch in [2, MAX_DOCUMENT_CONTENT_KEY_EPOCH]",
        )));
    }
    let expected_count = usize::try_from(content_key_epoch - 1)
        .map_err(|_| SyncError::crypto("document DEK keyring count overflow"))?;
    if entries.len() != expected_count {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "document DEK keyring must contain exactly one entry per predecessor epoch",
        )));
    }
    if derive_document_content_key_commitment(document_id, content_key_epoch, successor_dek)?
        != successor_commitment
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "successor DEK does not match keyring contentKeyCommitment",
        )));
    }

    let plaintext = encode_validated_dek_entries(
        document_id,
        content_key_epoch,
        successor_commitment,
        successor_dek,
        entries,
    )?;
    let seal_key =
        derive_document_dek_artifact_seal_key(document_id, content_key_epoch, successor_dek, true)?;
    let aad = canonical_domain_bytes(
        "tearleads.document-content-key-keyring.aad",
        canonical_obj(vec![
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
                CanonicalJson::from(successor_commitment),
            ),
        ])?,
    )?;
    let mut iv = [0_u8; 12];
    rng.fill_bytes(&mut iv)?;
    let sealed_bytes = crypto.aes_256_gcm_seal(&*seal_key, &iv, &aad, &plaintext)?;
    let wire = DocumentDekKeyringWire {
        version: 1,
        sealing_suite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE.to_owned(),
        document_id: document_id.to_owned(),
        content_key_epoch,
        content_key_commitment: successor_commitment.to_owned(),
        iv: encode_canonical_base64(&iv),
        sealed: encode_canonical_base64(&sealed_bytes),
    };
    verify_sealed_dek_keyring_roundtrip(
        crypto,
        &wire,
        content_key_epoch,
        successor_commitment,
        successor_dek,
        entries,
    )?;
    Ok(wire)
}

fn encode_validated_dek_entries(
    document_id: &str,
    content_key_epoch: u32,
    successor_commitment: &str,
    successor_dek: &[u8; 32],
    entries: &[DocumentDekKeyringEntryInput],
) -> Result<Zeroizing<Vec<u8>>, SyncError> {
    let plaintext_len = SEALED_DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES
        .checked_add(
            entries
                .len()
                .checked_mul(SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES)
                .ok_or_else(|| SyncError::crypto("DEK keyring size overflow"))?,
        )
        .ok_or_else(|| SyncError::crypto("DEK keyring size overflow"))?;
    let mut plaintext = Zeroizing::new(Vec::with_capacity(plaintext_len));
    plaintext.extend_from_slice(&KEYRING_FORMAT_VERSION.to_be_bytes());
    plaintext.extend_from_slice(&(content_key_epoch - 1).to_be_bytes());

    let mut seen_material: Vec<[u8; 32]> = Vec::with_capacity(1 + entries.len());
    seen_material.push(sha256_bytes(successor_dek));
    let mut seen_commitments: StringSet = StringSet::new();
    let _ = seen_commitments.insert(successor_commitment.to_owned());

    for (idx, entry) in entries.iter().enumerate() {
        let expected_ep =
            u32::try_from(idx + 1).map_err(|_| SyncError::crypto("DEK keyring epoch overflow"))?;
        if entry.content_key_epoch != expected_ep {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                format!("document DEK keyring entry {idx} must carry epoch {expected_ep}"),
            )));
        }
        if !is_sha256_hex(&entry.content_key_commitment)
            || derive_document_content_key_commitment(
                document_id,
                expected_ep,
                &entry.key_material,
            )? != entry.content_key_commitment
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                format!("document DEK keyring entry {idx} fails commitment verification"),
            )));
        }
        let mat_hash = sha256_bytes(&*entry.key_material);
        if seen_material.contains(&mat_hash)
            || !seen_commitments.insert(entry.content_key_commitment.clone())
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::KeyEpochReuse,
                format!("document DEK keyring entry {idx} reuses key material or commitment"),
            )));
        }
        seen_material.push(mat_hash);
        let comm_bytes = decode_sha256_hex(&entry.content_key_commitment)?;
        plaintext.extend_from_slice(&comm_bytes);
        plaintext.extend_from_slice(&*entry.key_material);
    }
    Ok(plaintext)
}

fn verify_sealed_dek_keyring_roundtrip<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    wire: &DocumentDekKeyringWire,
    content_key_epoch: u32,
    successor_commitment: &str,
    successor_dek: &[u8; 32],
    entries: &[DocumentDekKeyringEntryInput],
) -> Result<(), SyncError> {
    let check_art = artifact_from_json(&crate::json_obj! {
        "sealed": &wire.sealed,
        "contentKeyEpoch": wire.content_key_epoch,
    })?;
    read_artifact(Some(&check_art), "documentDekKeyring", |v| {
        assert_sealed_keyring_length(v, f64::from(content_key_epoch), SealedText::Whole)
    })??;
    let reopened = open_document_dek_keyring(
        crypto,
        &wire.document_id,
        content_key_epoch,
        successor_commitment,
        &wire.iv,
        &wire.sealed,
        successor_dek,
    )?;
    if reopened.len() != entries.len() {
        return Err(SyncError::crypto(
            "document DEK keyring failed local round-trip length check",
        ));
    }
    for (got, want) in reopened.iter().zip(entries.iter()) {
        if got.content_key_epoch != want.content_key_epoch
            || got.content_key_commitment != want.content_key_commitment
            || *got.key_material != *want.key_material
        {
            return Err(SyncError::crypto(
                "document DEK keyring failed local round-trip verification",
            ));
        }
    }
    Ok(())
}
