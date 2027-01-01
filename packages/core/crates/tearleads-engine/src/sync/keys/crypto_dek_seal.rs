//! Document DEK keyring and predecessor bridge sealing matching
//! `@tearleads/crypto/src/keying/documentContentKey/*`.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::keying::document::{SealedText, assert_sealed_keyring_length};
use tearleads_core::keying::limits::MAX_DOCUMENT_CONTENT_KEY_EPOCH;
use tearleads_core::keying::{KeyingVerificationCode, read_artifact};
use zeroize::Zeroizing;

use crate::sync::keys::crypto_dek::{
    DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE, DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
    DocumentDekPredecessorBridgeInput, derive_document_content_key_commitment,
    derive_document_dek_artifact_seal_key, document_dek_keyring_aad,
    document_dek_predecessor_bridge_aad, open_document_dek_keyring,
    open_document_dek_predecessor_bridge,
};
use crate::sync::keys::sealing::{
    DistinctKeys, KeyringPlaintext, SealBridgeInput, refused, seal_with_fresh_iv,
};
use crate::sync::{SyncError, artifact_from_json, decode_sha256_hex, is_sha256_hex};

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
    input: &SealBridgeInput<'_>,
) -> Result<DocumentDekPredecessorBridgeWire, SyncError> {
    input.check_epochs(
        MAX_DOCUMENT_CONTENT_KEY_EPOCH,
        "document DEK predecessor bridge requires consecutive epochs within bounds",
    )?;
    input.check_keys(
        derive_document_content_key_commitment,
        "document DEK predecessor bridge must use distinct key material and commitments",
        "document DEK predecessor bridge keys do not match commitments",
    )?;
    let SealBridgeInput {
        object_id: document_id,
        predecessor,
        successor,
    } = input;

    let seal_key =
        derive_document_dek_artifact_seal_key(document_id, successor.epoch, successor.key, false)?;
    let aad = document_dek_predecessor_bridge_aad(
        document_id,
        (predecessor.epoch, predecessor.name),
        (successor.epoch, successor.name),
    )?;
    let (iv, wrapped_key) = seal_with_fresh_iv(crypto, rng, &seal_key, &aad, predecessor.key)?;
    let wire = DocumentDekPredecessorBridgeWire {
        version: 1,
        wrapping_suite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE.to_owned(),
        document_id: (*document_id).to_owned(),
        predecessor_epoch: predecessor.epoch,
        predecessor_commitment: predecessor.name.to_owned(),
        successor_epoch: successor.epoch,
        successor_commitment: successor.name.to_owned(),
        iv,
        wrapped_key,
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
        successor.key,
    )?;
    if *round_tripped != *predecessor.key {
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
        return Err(refused(
            KeyingVerificationCode::InvalidShape,
            "document DEK keyring requires non-empty documentId and epoch in [2, MAX_DOCUMENT_CONTENT_KEY_EPOCH]",
        ));
    }
    let expected_count = usize::try_from(content_key_epoch - 1)
        .map_err(|_| SyncError::crypto("document DEK keyring count overflow"))?;
    if entries.len() != expected_count {
        return Err(refused(
            KeyingVerificationCode::InvalidShape,
            "document DEK keyring must contain exactly one entry per predecessor epoch",
        ));
    }
    if derive_document_content_key_commitment(document_id, content_key_epoch, successor_dek)?
        != successor_commitment
    {
        return Err(refused(
            KeyingVerificationCode::HashMismatch,
            "successor DEK does not match keyring contentKeyCommitment",
        ));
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
    let aad = document_dek_keyring_aad(document_id, content_key_epoch, successor_commitment)?;
    let (iv, sealed) = seal_with_fresh_iv(crypto, rng, &seal_key, &aad, plaintext.as_bytes())?;
    let wire = DocumentDekKeyringWire {
        version: 1,
        sealing_suite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE.to_owned(),
        document_id: document_id.to_owned(),
        content_key_epoch,
        content_key_commitment: successor_commitment.to_owned(),
        iv,
        sealed,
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
) -> Result<KeyringPlaintext, SyncError> {
    let mut plaintext = KeyringPlaintext::for_entries(content_key_epoch - 1)?;

    let mut keys = DistinctKeys::sealed_by(successor_dek, successor_commitment);

    for (idx, entry) in entries.iter().enumerate() {
        let expected_ep =
            u32::try_from(idx + 1).map_err(|_| SyncError::crypto("DEK keyring epoch overflow"))?;
        if entry.content_key_epoch != expected_ep {
            return Err(refused(
                KeyingVerificationCode::InvalidShape,
                format!("document DEK keyring entry {idx} must carry epoch {expected_ep}"),
            ));
        }
        if !is_sha256_hex(&entry.content_key_commitment)
            || derive_document_content_key_commitment(
                document_id,
                expected_ep,
                &entry.key_material,
            )? != entry.content_key_commitment
        {
            return Err(refused(
                KeyingVerificationCode::HashMismatch,
                format!("document DEK keyring entry {idx} fails commitment verification"),
            ));
        }
        if !keys.add(&entry.key_material, &entry.content_key_commitment) {
            return Err(refused(
                KeyingVerificationCode::KeyEpochReuse,
                format!("document DEK keyring entry {idx} reuses key material or commitment"),
            ));
        }
        plaintext.push(
            &decode_sha256_hex(&entry.content_key_commitment)?,
            &entry.key_material,
        );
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
