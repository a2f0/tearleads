//! Document DEK keyring and predecessor bridge sealing matching
//! `@tearleads/crypto/src/keying/documentContentKey/*`.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::keying::document::{SealedText, assert_sealed_keyring_length};
use tearleads_core::keying::read_artifact;

use crate::sync::keys::crypto_dek::{
    DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE, DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
    DOCUMENT_DEKS, derive_document_dek_artifact_seal_key, document_dek_keyring_aad,
    document_dek_predecessor_bridge_aad, open_document_dek_keyring,
    open_document_dek_predecessor_bridge,
};
use crate::sync::keys::crypto_wire::{
    compute_document_dek_bridge_hash, compute_document_dek_keyring_hash, with_hash,
};
use crate::sync::keys::epoch_keys::{KeyringEntry, SealedBridge};
use crate::sync::keys::sealing::{EpochKey, SealBridgeInput, seal_with_fresh_iv};
use crate::sync::{SyncError, artifact_from_json};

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
        with_hash(self.to_json(), compute_document_dek_bridge_hash)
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
        with_hash(self.to_json(), compute_document_dek_keyring_hash)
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
    DOCUMENT_DEKS.check_bridge_epochs(input)?;
    DOCUMENT_DEKS.check_bridge_keys(input)?;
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
    let sealed = SealedBridge::from_seal(input, &iv, &wrapped_key);
    let reopened = open_document_dek_predecessor_bridge(crypto, &sealed, successor.key)?;
    DOCUMENT_DEKS.check_reopened_bridge(&reopened, input)?;
    Ok(DocumentDekPredecessorBridgeWire {
        version: 1,
        wrapping_suite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE.to_owned(),
        document_id: (*document_id).to_owned(),
        predecessor_epoch: predecessor.epoch,
        predecessor_commitment: predecessor.name.to_owned(),
        successor_epoch: successor.epoch,
        successor_commitment: successor.name.to_owned(),
        iv,
        wrapped_key,
    })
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
    entries: &[KeyringEntry],
) -> Result<DocumentDekKeyringWire, SyncError> {
    let current = EpochKey {
        epoch: content_key_epoch,
        name: successor_commitment,
        key: successor_dek,
    };
    let plaintext = DOCUMENT_DEKS.encode_keyring(document_id, &current, entries)?;
    let seal_key =
        derive_document_dek_artifact_seal_key(document_id, content_key_epoch, successor_dek, true)?;
    let aad = document_dek_keyring_aad(document_id, content_key_epoch, successor_commitment)?;
    let (iv, sealed) = seal_with_fresh_iv(crypto, rng, &seal_key, &aad, plaintext.as_bytes())?;
    let check_art = artifact_from_json(&crate::json_obj! {
        "sealed": &sealed,
        "contentKeyEpoch": content_key_epoch,
    })?;
    read_artifact(Some(&check_art), "documentDekKeyring", |v| {
        assert_sealed_keyring_length(v, f64::from(content_key_epoch), SealedText::Whole)
    })??;
    let reopened = open_document_dek_keyring(
        crypto,
        document_id,
        content_key_epoch,
        successor_commitment,
        &iv,
        &sealed,
        successor_dek,
    )?;
    DOCUMENT_DEKS.check_reopened_keyring(&reopened, entries)?;
    Ok(DocumentDekKeyringWire {
        version: 1,
        sealing_suite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE.to_owned(),
        document_id: document_id.to_owned(),
        content_key_epoch,
        content_key_commitment: successor_commitment.to_owned(),
        iv,
        sealed,
    })
}
