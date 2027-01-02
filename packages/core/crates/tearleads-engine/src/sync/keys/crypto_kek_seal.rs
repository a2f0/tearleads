//! Container KEK keyring sealing, KEK predecessor bridge sealing, and
//! `keyringEntriesOverride` lineage validation matching
//! `@tearleads/crypto/src/keying/containerKek/*` and `keyringOverrideLineage.ts`.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::container::kek::{
    SealedText, assert_sealed_container_kek_keyring_length, is_container_kek_material_id,
};
use tearleads_core::keying::{KeyingVerificationCode, read_artifact};

use crate::sync::keys::crypto_kek::{
    CONTAINER_KEK_KEYRING_SEAL_SUITE, CONTAINER_KEK_PREDECESSOR_WRAP_SUITE, CONTAINER_KEKS,
    ContainerKekKeyringWire, compute_container_kek_material_id, container_kek_keyring_aad,
    container_kek_predecessor_bridge_aad, open_container_kek_keyring,
    open_container_kek_predecessor_bridge,
};
use crate::sync::keys::crypto_wire::{compute_container_kek_predecessor_bridge_hash, with_hash};
use crate::sync::keys::epoch_keys::{KeyringEntry, SealedBridge};
use crate::sync::keys::sealing::{EpochKey, SealBridgeInput, seal_with_fresh_iv};
use crate::sync::{SyncError, artifact_from_json};

/// Wire representation of a container KEK predecessor bridge
/// (`ContainerKekPredecessorBridge` in `containerKekPredecessor.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ContainerKekPredecessorBridgeWire {
    /// Always `1`.
    pub version: u32,
    /// Always [`CONTAINER_KEK_PREDECESSOR_WRAP_SUITE`].
    pub wrapping_suite: String,
    /// Container identifier.
    pub container_id: String,
    /// Committed material ID of epoch `N`.
    pub predecessor_container_key_epoch_id: String,
    /// Committed material ID of epoch `N + 1`.
    pub successor_container_key_epoch_id: String,
    /// Canonical base64 12-byte AES-GCM IV.
    pub iv: String,
    /// Canonical base64 48-byte AES-GCM ciphertext wrapping the predecessor KEK.
    pub wrapped_key: String,
}

impl ContainerKekPredecessorBridgeWire {
    /// Serializes this predecessor bridge into canonical wire JSON.
    #[must_use]
    pub(crate) fn to_json(&self) -> Value {
        crate::json_obj! {
            "version": self.version,
            "wrappingSuite": &self.wrapping_suite,
            "containerId": &self.container_id,
            "predecessorContainerKeyEpochId": &self.predecessor_container_key_epoch_id,
            "successorContainerKeyEpochId": &self.successor_container_key_epoch_id,
            "iv": &self.iv,
            "wrappedKey": &self.wrapped_key,
        }
    }

    /// Serializes this bridge to wire JSON and computes its canonical hash in one pass.
    ///
    /// # Errors
    /// Returns [`SyncError`] if normalization or hashing fails.
    pub(crate) fn to_json_with_hash(&self) -> Result<(Value, String), SyncError> {
        with_hash(
            self.to_json(),
            compute_container_kek_predecessor_bridge_hash,
        )
    }
}

/// Verifies every entry in a container KEK keyring against its ordinal epoch
/// (`index + 1`) material commitment and confirms `signed_epoch_ids` are all
/// present, preventing a rotation from laundering poisoned or truncated history.
///
/// # Errors
/// Returns [`SyncError::Keying`] (`InvalidShape`, `HashMismatch` or
/// `MissingDependency`) on entries out of order, invalid material commitments or
/// missing signed lineage epochs.
pub(crate) fn verify_container_kek_keyring_entries_for_seal(
    container_id: &str,
    entries: &[KeyringEntry],
    signed_epoch_ids: &StringSet,
) -> Result<(), SyncError> {
    let mut entry_ids = StringSet::new();
    for (epoch, entry) in (1..).zip(entries) {
        if entry.epoch != epoch {
            return Err(SyncError::refused(
                KeyingVerificationCode::InvalidShape,
                "container KEK keyring entry is of another epoch",
            ));
        }
        let computed = compute_container_kek_material_id(container_id, epoch, &entry.key)?;
        if computed != entry.name {
            return Err(SyncError::refused(
                KeyingVerificationCode::HashMismatch,
                "container KEK keyring entry does not match its committed epoch id",
            ));
        }
        let _ = entry_ids.insert(entry.name.clone());
    }
    for historical_id in signed_epoch_ids {
        if !entry_ids.contains(historical_id) {
            return Err(SyncError::refused(
                KeyingVerificationCode::MissingDependency,
                "Container KEK keyring omits an epoch its manifest history commits to",
            ));
        }
    }
    Ok(())
}

/// Validates a rebuilt `keyringEntriesOverride` against the container's verified
/// signed lineage (`keyringOverrideLineage.ts` parity):
/// - Any entry epoch ID NOT in `signed_epoch_ids` is refused as tampering
///   (`SyncError::Keying(ObjectMismatch)`).
/// - Any epoch ID in `signed_epoch_ids` omitted by `entries` is refused as a
///   retryable stale rebuild (`SyncError::ContainerKeyringOverrideStale`), NOT
///   a keying tampering error.
///
/// # Errors
/// Returns [`SyncError::Keying`] (`ObjectMismatch`) or [`SyncError::ContainerKeyringOverrideStale`].
pub(crate) fn assert_override_matches_signed_lineage(
    entries: &[KeyringEntry],
    signed_epoch_ids: &StringSet,
) -> Result<(), SyncError> {
    let entry_ids: StringSet = tearleads_core::canonical::StringSet::from_iter(
        entries.iter().map(|entry| entry.name.clone()),
    );
    for epoch_id in &entry_ids {
        if !signed_epoch_ids.contains(epoch_id) {
            return Err(SyncError::refused(
                KeyingVerificationCode::ObjectMismatch,
                "Container rekey keyring override names an epoch outside the container's signed lineage",
            ));
        }
    }
    for epoch_id in signed_epoch_ids {
        if !entry_ids.contains(epoch_id) {
            return Err(SyncError::ContainerKeyringOverrideStale);
        }
    }
    Ok(())
}

/// Seals predecessor container KEKs `1..(key_epoch)` under `successor_kek`,
/// verifying commitments, disallowing key/epoch reuse, enforcing exact sealed
/// length via `tearleads-core`, and round-trip opening before returning.
///
/// # Errors
/// Returns [`SyncError`] on invalid epoch/entries, key reuse, AEAD failure, or
/// round-trip mismatch.
pub(crate) fn seal_container_kek_keyring<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    container_id: &str,
    key_epoch: u32,
    successor_kek: &[u8; 32],
    successor_epoch_id: &str,
    entries: &[KeyringEntry],
) -> Result<ContainerKekKeyringWire, SyncError> {
    let current = EpochKey {
        epoch: key_epoch,
        name: successor_epoch_id,
        key: successor_kek,
    };
    let plaintext = CONTAINER_KEKS.encode_keyring(container_id, &current, entries)?;
    let aad = container_kek_keyring_aad(container_id, successor_epoch_id)?;
    let (iv, sealed) = seal_with_fresh_iv(crypto, rng, successor_kek, &aad, plaintext.as_bytes())?;
    let wire = ContainerKekKeyringWire {
        version: 1,
        sealing_suite: CONTAINER_KEK_KEYRING_SEAL_SUITE.to_owned(),
        container_id: container_id.to_owned(),
        container_key_epoch_id: successor_epoch_id.to_owned(),
        iv,
        sealed,
    };
    let sealed_art = artifact_from_json(&Value::String(wire.sealed.clone()))?;
    let _ = read_artifact(Some(&sealed_art), "sealed", |v| {
        assert_sealed_container_kek_keyring_length(Some(v), f64::from(key_epoch), SealedText::Whole)
    })??;
    let reopened = open_container_kek_keyring(crypto, &wire, key_epoch, successor_kek)?;
    CONTAINER_KEKS.check_reopened_keyring(&reopened, entries)?;
    Ok(wire)
}

/// Seals the predecessor KEK under the successor KEK with canonical bridge AAD,
/// verifying commitments, disallowing key reuse, and round-trip opening via
/// [`open_container_kek_predecessor_bridge`].
///
/// # Errors
/// Returns [`SyncError`] on invalid inputs, key reuse, commitment mismatch, or
/// AEAD failure.
pub(crate) fn seal_container_kek_predecessor_bridge<
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
>(
    crypto: &C,
    rng: &mut R,
    input: &SealBridgeInput<'_>,
) -> Result<ContainerKekPredecessorBridgeWire, SyncError> {
    CONTAINER_KEKS.check_bridge_epochs(input)?;
    let SealBridgeInput {
        object_id: container_id,
        predecessor,
        successor,
    } = input;
    if !is_container_kek_material_id(predecessor.name)
        || !is_container_kek_material_id(successor.name)
    {
        return Err(SyncError::refused(
            KeyingVerificationCode::InvalidShape,
            "container KEK predecessor bridge epoch ids must commit to key material",
        ));
    }
    CONTAINER_KEKS.check_bridge_keys(input)?;

    let aad = container_kek_predecessor_bridge_aad(container_id, predecessor.name, successor.name)?;
    let (iv, wrapped_key) = seal_with_fresh_iv(crypto, rng, successor.key, &aad, predecessor.key)?;
    let sealed = SealedBridge::from_seal(input, &iv, &wrapped_key);
    let reopened = open_container_kek_predecessor_bridge(crypto, &sealed, successor.key)?;
    CONTAINER_KEKS.check_reopened_bridge(&reopened, input)?;
    Ok(ContainerKekPredecessorBridgeWire {
        version: 1,
        wrapping_suite: CONTAINER_KEK_PREDECESSOR_WRAP_SUITE.to_owned(),
        container_id: (*container_id).to_owned(),
        predecessor_container_key_epoch_id: predecessor.name.to_owned(),
        successor_container_key_epoch_id: successor.name.to_owned(),
        iv,
        wrapped_key,
    })
}
