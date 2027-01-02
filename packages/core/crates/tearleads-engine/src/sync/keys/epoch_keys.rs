//! Keyrings and predecessor bridges, as document keys and container keys share them.
//!
//! A keyring holds the keys of all earlier epochs, and a bridge the key of the epoch before. Both
//! are sealed under the current key, and every key is checked against the name that commits to it.

use tearleads_client::ports::BulkCryptoPort;
use tearleads_core::keying::KeyingVerificationCode;
use zeroize::Zeroizing;

use crate::sync::keys::sealing::{
    Base64Field, DistinctKeys, EpochKey, KeyringPlaintext, SealBridgeInput, are_consecutive_epochs,
    open_sealed, opened_key, parse_keyring_entries,
};
use crate::sync::{SyncError, decode_sha256_hex, hex_lower, is_sha256_hex};

/// A key in a keyring: an [`EpochKey`] that owns its name and its key.
#[derive(Clone)]
pub struct KeyringEntry {
    /// The epoch of the key. Epochs count from 1.
    pub epoch: u32,
    /// The name that commits to the key.
    pub name: String,
    /// The key.
    pub key: Zeroizing<[u8; 32]>,
}

tearleads_core::debug_fields! { KeyringEntry { epoch, name, key: "[REDACTED]" } }

/// A predecessor bridge as it was received, with the epochs and the names it should connect.
#[derive(Debug, Clone, Copy)]
pub(crate) struct SealedBridge<'a> {
    pub object_id: &'a str,
    /// The epoch of the key in the bridge, and the key's name.
    pub predecessor: (u32, &'a str),
    /// The epoch of the key that opens the bridge, and the key's name.
    pub successor: (u32, &'a str),
    pub iv_b64: &'a str,
    pub wrapped_key_b64: &'a str,
}

impl<'a> SealedBridge<'a> {
    /// What `input` was sealed to.
    pub(super) const fn from_seal(
        input: &SealBridgeInput<'a>,
        iv_b64: &'a str,
        wrapped_key_b64: &'a str,
    ) -> Self {
        Self {
            object_id: input.object_id,
            predecessor: (input.predecessor.epoch, input.predecessor.name),
            successor: (input.successor.epoch, input.successor.name),
            iv_b64,
            wrapped_key_b64,
        }
    }
}

/// What differs between the keys of documents and those of containers.
pub(super) struct KeyFamily {
    /// Names the keys in refusals.
    pub(super) label: &'static str,
    /// What a key's name has in front of its hash.
    pub(super) name_prefix: &'static str,
    /// The code for a name that is not the prefix and a hash.
    pub(super) malformed_name: KeyingVerificationCode,
    /// The name of a key, from the ID of its object, its epoch and the key.
    pub(super) name_of: fn(&str, u32, &[u8; 32]) -> Result<String, SyncError>,
    pub(super) max_epoch: u32,
}

impl KeyFamily {
    fn is_named(&self, object_id: &str, key: &EpochKey<'_>) -> Result<bool, SyncError> {
        Ok((self.name_of)(object_id, key.epoch, key.key)? == key.name)
    }

    /// The hash in a key's name.
    fn hash_in<'a>(&self, name: &'a str) -> Option<&'a str> {
        name.strip_prefix(self.name_prefix)
            .filter(|hash| is_sha256_hex(hash))
    }

    fn crypto_error(&self, problem: &str) -> SyncError {
        SyncError::Crypto(format!("{} {problem}", self.label))
    }

    fn refusal(&self, code: KeyingVerificationCode, problem: &str) -> SyncError {
        SyncError::refused(code, format!("{} {problem}", self.label))
    }

    /// Checks `entries`, which are the keys of all epochs before `current`, and lays them out.
    pub(super) fn encode_keyring(
        &self,
        object_id: &str,
        current: &EpochKey<'_>,
        entries: &[KeyringEntry],
    ) -> Result<KeyringPlaintext, SyncError> {
        use KeyingVerificationCode::{HashMismatch, InvalidShape, KeyEpochReuse};

        if object_id.is_empty() || !(2..=self.max_epoch).contains(&current.epoch) {
            return Err(self.refusal(
                InvalidShape,
                &format!(
                    "keyring needs an ID and an epoch in [2, {}]",
                    self.max_epoch
                ),
            ));
        }
        let count = current.epoch - 1;
        if u32::try_from(entries.len()) != Ok(count) {
            return Err(self.refusal(
                InvalidShape,
                "keyring needs one entry for each earlier epoch",
            ));
        }
        if !self.is_named(object_id, current)? {
            return Err(self.refusal(HashMismatch, "keyring is sealed by a key of another name"));
        }
        let mut plaintext = KeyringPlaintext::for_entries(count)?;
        let mut keys = DistinctKeys::sealed_by(current.key, current.name);
        for (epoch, entry) in (1..).zip(entries) {
            let refusal = |code, problem: &str| {
                self.refusal(code, &format!("keyring entry of epoch {epoch} {problem}"))
            };
            if entry.epoch != epoch {
                return Err(refusal(InvalidShape, "is of another epoch"));
            }
            let Some(hash) = self.hash_in(&entry.name) else {
                return Err(refusal(self.malformed_name, "has a malformed name"));
            };
            if !self.is_named(object_id, &entry.as_epoch_key())? {
                return Err(refusal(HashMismatch, "does not match its name"));
            }
            if !keys.add(&entry.key, &entry.name) {
                return Err(refusal(KeyEpochReuse, "reuses key material or a name"));
            }
            plaintext.push(&decode_sha256_hex(hash)?, &entry.key);
        }
        Ok(plaintext)
    }

    /// Refuses to open a keyring that `current` cannot have sealed.
    pub(super) fn check_keyring_key(
        &self,
        object_id: &str,
        current: &EpochKey<'_>,
    ) -> Result<(), SyncError> {
        if current.epoch < 2 {
            return Err(self.crypto_error("keyring needs an epoch of at least 2"));
        }
        if !self.is_named(object_id, current)? {
            return Err(self.crypto_error("keyring is not sealed by this key"));
        }
        Ok(())
    }

    /// Reads the keys out of a keyring that was opened with `current`, which passed
    /// [`Self::check_keyring_key`], and checks each against its name.
    pub(super) fn decode_keyring(
        &self,
        object_id: &str,
        current: &EpochKey<'_>,
        plaintext: &[u8],
    ) -> Result<Vec<KeyringEntry>, SyncError> {
        let label = format!("{} keyring", self.label);
        let raw_entries = parse_keyring_entries(plaintext, current.epoch - 1, &label)?;
        let mut keys = DistinctKeys::sealed_by(current.key, current.name);
        let mut entries = Vec::with_capacity(raw_entries.len());
        for (epoch, raw) in (1..).zip(raw_entries) {
            let entry = KeyringEntry {
                epoch,
                name: format!("{}{}", self.name_prefix, hex_lower(raw.digest)),
                key: Zeroizing::new(*raw.secret),
            };
            let refusal = |problem: &str| {
                self.crypto_error(&format!("keyring entry of epoch {epoch} {problem}"))
            };
            if !self.is_named(object_id, &entry.as_epoch_key())? {
                return Err(refusal("does not match its name"));
            }
            if !keys.add(&entry.key, &entry.name) {
                return Err(refusal("reuses key material or a name"));
            }
            entries.push(entry);
        }
        Ok(entries)
    }

    /// Refuses a sealed keyring that does not open to the entries that were sealed.
    pub(super) fn check_reopened_keyring(
        &self,
        reopened: &[KeyringEntry],
        entries: &[KeyringEntry],
    ) -> Result<(), SyncError> {
        let same = |(got, want): (&KeyringEntry, &KeyringEntry)| {
            got.epoch == want.epoch && got.name == want.name && *got.key == *want.key
        };
        if reopened.len() == entries.len() && reopened.iter().zip(entries).all(same) {
            return Ok(());
        }
        Err(self.crypto_error("keyring does not open to what was sealed"))
    }

    /// Refuses to seal a bridge between epochs that do not follow each other or are out of bounds.
    pub(super) fn check_bridge_epochs(&self, input: &SealBridgeInput<'_>) -> Result<(), SyncError> {
        let (predecessor, successor) = (input.predecessor.epoch, input.successor.epoch);
        if are_consecutive_epochs(input.object_id, predecessor, successor)
            && successor <= self.max_epoch
        {
            return Ok(());
        }
        Err(self.refusal(
            KeyingVerificationCode::InvalidShape,
            "bridge needs consecutive epochs within bounds",
        ))
    }

    /// Refuses to seal a bridge if both epochs share a key or a name, and then if a name is not
    /// that of its key.
    pub(super) fn check_bridge_keys(&self, input: &SealBridgeInput<'_>) -> Result<(), SyncError> {
        let (predecessor, successor) = (&input.predecessor, &input.successor);
        if *predecessor.key == *successor.key || predecessor.name == successor.name {
            return Err(self.refusal(
                KeyingVerificationCode::KeyEpochReuse,
                "bridge needs distinct keys and names",
            ));
        }
        for key in [predecessor, successor] {
            if !self.is_named(input.object_id, key)? {
                return Err(self.refusal(
                    KeyingVerificationCode::HashMismatch,
                    "bridge has a key that does not match its name",
                ));
            }
        }
        Ok(())
    }

    /// Refuses a sealed bridge that does not open to the key that was sealed.
    pub(super) fn check_reopened_bridge(
        &self,
        reopened: &[u8; 32],
        input: &SealBridgeInput<'_>,
    ) -> Result<(), SyncError> {
        if *reopened == *input.predecessor.key {
            return Ok(());
        }
        Err(self.crypto_error("bridge does not open to what was sealed"))
    }

    /// Refuses to open a bridge whose epochs or names cannot be right, or that `successor_key`
    /// cannot have sealed.
    pub(super) fn check_sealed_bridge(
        &self,
        bridge: &SealedBridge<'_>,
        successor_key: &[u8; 32],
    ) -> Result<(), SyncError> {
        let (predecessor, successor) = (bridge.predecessor, bridge.successor);
        if !are_consecutive_epochs(bridge.object_id, predecessor.0, successor.0)
            || predecessor.1 == successor.1
        {
            return Err(self.crypto_error("bridge has invalid epochs or names"));
        }
        if !self.is_named(bridge.object_id, &epoch_key(successor, successor_key))? {
            return Err(self.crypto_error("bridge is not sealed by this key"));
        }
        Ok(())
    }

    /// Opens a bridge that passed [`Self::check_sealed_bridge`], and checks the key in it.
    pub(super) fn open_bridge<C: BulkCryptoPort + ?Sized>(
        &self,
        crypto: &C,
        bridge: &SealedBridge<'_>,
        successor_key: &[u8; 32],
        seal_key: &[u8; 32],
        aad: &[u8],
    ) -> Result<Zeroizing<[u8; 32]>, SyncError> {
        let iv = Base64Field {
            text: bridge.iv_b64,
            refusal: "invalid base64 bridge IV",
        };
        let wrapped_key = Base64Field {
            text: bridge.wrapped_key_b64,
            refusal: "invalid base64 bridge wrappedKey",
        };
        let opened = open_sealed(crypto, seal_key, aad, &iv, &wrapped_key)?;
        let key = opened_key(&opened, "the key in a predecessor bridge is not 32 bytes")?;
        if *key == *successor_key {
            return Err(self.crypto_error("bridge reuses the key that seals it"));
        }
        if !self.is_named(bridge.object_id, &epoch_key(bridge.predecessor, &key))? {
            return Err(self.crypto_error("bridge has a key that does not match its name"));
        }
        Ok(key)
    }
}

const fn epoch_key<'a>((epoch, name): (u32, &'a str), key: &'a [u8; 32]) -> EpochKey<'a> {
    EpochKey { epoch, name, key }
}

impl KeyringEntry {
    fn as_epoch_key(&self) -> EpochKey<'_> {
        EpochKey {
            epoch: self.epoch,
            name: &self.name,
            key: &self.key,
        }
    }
}
