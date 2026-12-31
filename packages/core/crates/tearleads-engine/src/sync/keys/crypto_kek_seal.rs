//! Container KEK keyring sealing, KEK predecessor bridge sealing, and
//! `keyringEntriesOverride` lineage validation matching
//! `@tearleads/crypto/src/keying/containerKek/*` and `keyringOverrideLineage.ts`.

use std::fmt;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::container::kek::{
    SealedText, assert_sealed_container_kek_keyring_length, is_container_kek_material_id,
};
use tearleads_core::keying::limits::{
    MAX_CONTAINER_KEY_EPOCH, SEALED_CONTAINER_KEK_KEYRING_ENTRY_BYTES,
    SEALED_CONTAINER_KEK_KEYRING_HEADER_BYTES,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode, read_artifact};
use zeroize::Zeroizing;

use crate::sync::keys::crypto_kek::{
    CONTAINER_KEK_KEYRING_SEAL_SUITE, CONTAINER_KEK_MATERIAL_ID_PREFIX,
    CONTAINER_KEK_PREDECESSOR_WRAP_SUITE, ContainerKekKeyringWire,
    ContainerKekPredecessorBridgeInput, compute_container_kek_material_id,
    container_kek_keyring_aad, container_kek_predecessor_bridge_aad, open_container_kek_keyring,
    open_container_kek_predecessor_bridge,
};
use crate::sync::{SyncError, artifact_from_json, decode_sha256_hex};

const KEYRING_FORMAT_VERSION: u32 = 1;

/// One predecessor container KEK entry supplied to [`seal_container_kek_keyring`].
#[derive(Clone)]
pub struct ContainerKekKeyringEntryInput {
    /// Committed material ID (`tearleads.container-kek.v2.sha256:<hex>`).
    pub container_key_epoch_id: String,
    /// 32-byte KEK material (zeroized on drop).
    pub key_material: Zeroizing<[u8; 32]>,
}

impl fmt::Debug for ContainerKekKeyringEntryInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerKekKeyringEntryInput")
            .field("container_key_epoch_id", &self.container_key_epoch_id)
            .field("key_material", &"[REDACTED]")
            .finish()
    }
}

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
        let json = self.to_json();
        let hash =
            crate::sync::keys::crypto_wire::compute_container_kek_predecessor_bridge_hash(&json)?;
        Ok((json, hash))
    }
}

/// Verifies every entry in a container KEK keyring against its ordinal epoch
/// (`index + 1`) material commitment and confirms `signed_epoch_ids` are all
/// present, preventing a rotation from laundering poisoned or truncated history.
///
/// # Errors
/// Returns [`SyncError::Keying`] (`HashMismatch` or `MissingDependency`) on
/// invalid material commitments or missing signed lineage epochs.
pub(crate) fn verify_container_kek_keyring_entries_for_seal(
    container_id: &str,
    entries: &[ContainerKekKeyringEntryInput],
    signed_epoch_ids: &StringSet,
) -> Result<(), SyncError> {
    let mut entry_ids = StringSet::new();
    for (idx, entry) in entries.iter().enumerate() {
        let ep = u32::try_from(idx + 1).map_err(|_| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "container KEK keyring entry epoch overflow",
            ))
        })?;
        let computed = compute_container_kek_material_id(container_id, ep, &entry.key_material)?;
        if computed != entry.container_key_epoch_id {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                "container KEK keyring entry does not match its committed epoch id",
            )));
        }
        let _ = entry_ids.insert(entry.container_key_epoch_id.clone());
    }
    for historical_id in signed_epoch_ids {
        if !entry_ids.contains(historical_id) {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                "Container KEK keyring omits an epoch its manifest history commits to",
            )));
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
    entries: &[ContainerKekKeyringEntryInput],
    signed_epoch_ids: &StringSet,
) -> Result<(), SyncError> {
    let entry_ids: StringSet = tearleads_core::canonical::StringSet::from_iter(
        entries
            .iter()
            .map(|entry| entry.container_key_epoch_id.clone()),
    );
    for epoch_id in &entry_ids {
        if !signed_epoch_ids.contains(epoch_id) {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::ObjectMismatch,
                "Container rekey keyring override names an epoch outside the container's signed lineage",
            )));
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
    entries: &[ContainerKekKeyringEntryInput],
) -> Result<ContainerKekKeyringWire, SyncError> {
    if container_id.is_empty() || !(2..=MAX_CONTAINER_KEY_EPOCH).contains(&key_epoch) {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "container KEK keyring requires non-empty containerId and keyEpoch in [2, MAX_CONTAINER_KEY_EPOCH]",
        )));
    }
    let expected_entries = usize::try_from(key_epoch - 1)
        .map_err(|_| SyncError::crypto("container KEK keyring entry count overflow"))?;
    if entries.len() != expected_entries {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "container KEK keyring must contain exactly one entry per predecessor epoch",
        )));
    }
    if compute_container_kek_material_id(container_id, key_epoch, successor_kek)?
        != successor_epoch_id
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "container KEK keyring sealing key does not match successor epoch id",
        )));
    }

    let plaintext = encode_validated_kek_entries(
        container_id,
        key_epoch,
        successor_kek,
        successor_epoch_id,
        entries,
    )?;
    let aad = container_kek_keyring_aad(container_id, successor_epoch_id)?;
    let mut iv = [0_u8; 12];
    rng.fill_bytes(&mut iv)?;
    let sealed_bytes = crypto.aes_256_gcm_seal(successor_kek, &iv, &aad, &plaintext)?;
    let wire = ContainerKekKeyringWire {
        version: 1,
        sealing_suite: CONTAINER_KEK_KEYRING_SEAL_SUITE.to_owned(),
        container_id: container_id.to_owned(),
        container_key_epoch_id: successor_epoch_id.to_owned(),
        iv: encode_canonical_base64(&iv),
        sealed: encode_canonical_base64(&sealed_bytes),
    };
    verify_sealed_kek_keyring_roundtrip(crypto, &wire, key_epoch, successor_kek, entries)?;
    Ok(wire)
}

fn encode_validated_kek_entries(
    container_id: &str,
    key_epoch: u32,
    successor_kek: &[u8; 32],
    successor_epoch_id: &str,
    entries: &[ContainerKekKeyringEntryInput],
) -> Result<Zeroizing<Vec<u8>>, SyncError> {
    let plaintext_len = SEALED_CONTAINER_KEK_KEYRING_HEADER_BYTES
        .checked_add(
            entries
                .len()
                .checked_mul(SEALED_CONTAINER_KEK_KEYRING_ENTRY_BYTES)
                .ok_or_else(|| SyncError::crypto("keyring size overflow"))?,
        )
        .ok_or_else(|| SyncError::crypto("keyring size overflow"))?;
    let mut plaintext = Zeroizing::new(Vec::with_capacity(plaintext_len));
    plaintext.extend_from_slice(&KEYRING_FORMAT_VERSION.to_be_bytes());
    plaintext.extend_from_slice(&(key_epoch - 1).to_be_bytes());

    let mut seen_material: Vec<[u8; 32]> = Vec::with_capacity(1 + entries.len());
    seen_material.push(sha256_bytes(successor_kek));
    let mut seen_epoch_ids: StringSet = StringSet::new();
    let _ = seen_epoch_ids.insert(successor_epoch_id.to_owned());

    for (idx, entry) in entries.iter().enumerate() {
        let ep = u32::try_from(idx + 1)
            .map_err(|_| SyncError::crypto("container KEK epoch overflow"))?;
        if !is_container_kek_material_id(&entry.container_key_epoch_id) {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                format!("container KEK keyring entry {idx} epoch id must commit to key material"),
            )));
        }
        if compute_container_kek_material_id(container_id, ep, &entry.key_material)?
            != entry.container_key_epoch_id
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                format!("container KEK keyring entry {idx} does not match committed epoch id"),
            )));
        }
        let mat_hash = sha256_bytes(&*entry.key_material);
        if seen_material.contains(&mat_hash)
            || !seen_epoch_ids.insert(entry.container_key_epoch_id.clone())
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::KeyEpochReuse,
                format!("container KEK keyring entry {idx} reuses key material or epoch id"),
            )));
        }
        seen_material.push(mat_hash);
        let hex_part = entry
            .container_key_epoch_id
            .strip_prefix(CONTAINER_KEK_MATERIAL_ID_PREFIX)
            .ok_or_else(|| SyncError::crypto("invalid container KEK material id"))?;
        let digest_bytes = decode_sha256_hex(hex_part)?;
        plaintext.extend_from_slice(&digest_bytes);
        plaintext.extend_from_slice(&*entry.key_material);
    }
    Ok(plaintext)
}

fn verify_sealed_kek_keyring_roundtrip<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    wire: &ContainerKekKeyringWire,
    key_epoch: u32,
    successor_kek: &[u8; 32],
    entries: &[ContainerKekKeyringEntryInput],
) -> Result<(), SyncError> {
    let sealed_art = artifact_from_json(&Value::String(wire.sealed.clone()))?;
    let _ = read_artifact(Some(&sealed_art), "sealed", |v| {
        assert_sealed_container_kek_keyring_length(Some(v), f64::from(key_epoch), SealedText::Whole)
    })??;
    let reopened = open_container_kek_keyring(crypto, wire, key_epoch, successor_kek)?;
    if reopened.len() != entries.len() {
        return Err(SyncError::crypto(
            "container KEK keyring failed local round-trip length check",
        ));
    }
    for (reopened_entry, expected_entry) in reopened.iter().zip(entries.iter()) {
        if reopened_entry.container_key_epoch_id != expected_entry.container_key_epoch_id
            || *reopened_entry.key_material != *expected_entry.key_material
        {
            return Err(SyncError::crypto(
                "container KEK keyring failed local round-trip verification",
            ));
        }
    }
    Ok(())
}

/// Inputs for [`seal_container_kek_predecessor_bridge`].
pub(crate) struct SealContainerKekBridgeInput<'a> {
    /// Container identifier.
    pub container_id: &'a str,
    /// Predecessor epoch (`>= 1`, must equal `successor_key_epoch - 1`).
    pub predecessor_key_epoch: u32,
    /// Committed predecessor `containerKeyEpochId`.
    pub predecessor_epoch_id: &'a str,
    /// 32-byte predecessor KEK.
    pub predecessor_kek: &'a [u8; 32],
    /// Successor epoch (`>= 2`).
    pub successor_key_epoch: u32,
    /// Committed successor `containerKeyEpochId`.
    pub successor_epoch_id: &'a str,
    /// 32-byte successor KEK.
    pub successor_kek: &'a [u8; 32],
}

impl fmt::Debug for SealContainerKekBridgeInput<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SealContainerKekBridgeInput")
            .field("container_id", &self.container_id)
            .field("predecessor_key_epoch", &self.predecessor_key_epoch)
            .field("predecessor_epoch_id", &self.predecessor_epoch_id)
            .field("predecessor_kek", &"[REDACTED]")
            .field("successor_key_epoch", &self.successor_key_epoch)
            .field("successor_epoch_id", &self.successor_epoch_id)
            .field("successor_kek", &"[REDACTED]")
            .finish()
    }
}

/// Seals `predecessor_kek` under `successor_kek` with canonical bridge AAD,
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
    input: &SealContainerKekBridgeInput<'_>,
) -> Result<ContainerKekPredecessorBridgeWire, SyncError> {
    if input.container_id.is_empty()
        || input.predecessor_key_epoch < 1
        || input.predecessor_key_epoch.checked_add(1) != Some(input.successor_key_epoch)
        || input.successor_key_epoch > MAX_CONTAINER_KEY_EPOCH
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "container KEK predecessor bridge requires consecutive epochs within bounds",
        )));
    }
    if !is_container_kek_material_id(input.predecessor_epoch_id)
        || !is_container_kek_material_id(input.successor_epoch_id)
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "container KEK predecessor bridge epoch ids must commit to key material",
        )));
    }
    if *input.predecessor_kek == *input.successor_kek
        || input.predecessor_epoch_id == input.successor_epoch_id
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::KeyEpochReuse,
            "container KEK predecessor bridge must connect distinct keys and epochs",
        )));
    }
    if compute_container_kek_material_id(
        input.container_id,
        input.predecessor_key_epoch,
        input.predecessor_kek,
    )? != input.predecessor_epoch_id
        || compute_container_kek_material_id(
            input.container_id,
            input.successor_key_epoch,
            input.successor_kek,
        )? != input.successor_epoch_id
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "container KEK predecessor bridge keys do not match epoch ids",
        )));
    }

    let aad = container_kek_predecessor_bridge_aad(
        input.container_id,
        input.predecessor_epoch_id,
        input.successor_epoch_id,
    )?;
    let mut iv = [0_u8; 12];
    rng.fill_bytes(&mut iv)?;
    let wrapped = crypto.aes_256_gcm_seal(input.successor_kek, &iv, &aad, input.predecessor_kek)?;
    let wire = ContainerKekPredecessorBridgeWire {
        version: 1,
        wrapping_suite: CONTAINER_KEK_PREDECESSOR_WRAP_SUITE.to_owned(),
        container_id: input.container_id.to_owned(),
        predecessor_container_key_epoch_id: input.predecessor_epoch_id.to_owned(),
        successor_container_key_epoch_id: input.successor_epoch_id.to_owned(),
        iv: encode_canonical_base64(&iv),
        wrapped_key: encode_canonical_base64(&wrapped),
    };
    let round_tripped = open_container_kek_predecessor_bridge(
        crypto,
        &ContainerKekPredecessorBridgeInput {
            container_id: &wire.container_id,
            predecessor_key_epoch: input.predecessor_key_epoch,
            predecessor_epoch_id: &wire.predecessor_container_key_epoch_id,
            successor_key_epoch: input.successor_key_epoch,
            successor_epoch_id: &wire.successor_container_key_epoch_id,
            iv_b64: &wire.iv,
            wrapped_key_b64: &wire.wrapped_key,
        },
        input.successor_kek,
    )?;
    if *round_tripped != *input.predecessor_kek {
        return Err(SyncError::crypto(
            "container KEK predecessor bridge failed local round-trip verification",
        ));
    }
    Ok(wire)
}
