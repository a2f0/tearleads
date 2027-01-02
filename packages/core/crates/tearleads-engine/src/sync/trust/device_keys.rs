//! Own-device key-epoch recovery (`GET /auth/device-state/keys`) verifying
//! `keyEnvelopes` and `sealedUserKeyring` against the signed commitments of a
//! verified [`UserDeviceState`] before ML-KEM-1024 unwrapping and keyring opening.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_core::envelope::dek::{WrappedDekRef, unwrap_dek};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::envelopes::{
    UserKeyEnvelope, user_key_envelopes_matching_state,
};
use tearleads_core::keying::device::keyring::SealedUserKeyring;
use tearleads_core::keying::device::progress::UserDeviceChain;
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::read_artifact;
use zeroize::Zeroizing;

use crate::sync::keys::crypto::{
    SealedUserKeyringWire, USER_KEYRING_SEAL_SUITE, compute_user_encryption_key_fingerprint,
    open_user_keyring,
};
use crate::sync::transport::http::SyncHttpClient;
pub use crate::sync::trust::parse::device_chain_parse::DeviceKeysResponseWire;
use crate::sync::{SyncError, f64_to_u64, hex_lower};

/// Compact sorted map from positive key epoch (`u32`) to 32-byte zeroizing
/// secret, avoiding `BTreeMap<u32, Zeroizing<[u8; 32]>>` WASM monomorphization.
#[derive(Clone, Default)]
pub struct EpochSecretMap {
    entries: Vec<(u32, Zeroizing<[u8; 32]>)>,
}

impl std::fmt::Debug for EpochSecretMap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let epochs: Vec<u32> = self.entries.iter().map(|&(e, _)| e).collect();
        f.debug_struct("EpochSecretMap")
            .field("epochs", &epochs)
            .field("secrets", &"[REDACTED]")
            .finish()
    }
}

impl EpochSecretMap {
    /// Creates an empty [`EpochSecretMap`].
    #[must_use]
    pub const fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    /// Returns the number of stored epochs.
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Returns `true` when empty.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Returns `true` when `epoch` is present.
    #[must_use]
    pub fn contains_key(&self, epoch: &u32) -> bool {
        self.entries
            .binary_search_by_key(epoch, |&(e, _)| e)
            .is_ok()
    }

    /// Looks up the secret for `epoch`.
    #[must_use]
    pub fn get(&self, epoch: &u32) -> Option<&Zeroizing<[u8; 32]>> {
        let idx = self.entries.binary_search_by_key(epoch, |&(e, _)| e).ok()?;
        self.entries.get(idx).map(|(_, v)| v)
    }

    /// Inserts or replaces the secret for `epoch`, keeping ascending epoch order.
    pub fn insert(
        &mut self,
        epoch: u32,
        secret: Zeroizing<[u8; 32]>,
    ) -> Option<Zeroizing<[u8; 32]>> {
        match self.entries.binary_search_by_key(&epoch, |&(e, _)| e) {
            Ok(idx) => self
                .entries
                .get_mut(idx)
                .map(|(_, existing)| std::mem::replace(existing, secret)),
            Err(idx) => {
                self.entries.insert(idx, (epoch, secret));
                None
            }
        }
    }

    /// Iterates stored epoch numbers in ascending order.
    pub fn keys(&self) -> impl Iterator<Item = &u32> {
        self.entries.iter().map(|(e, _)| e)
    }

    /// Consumes the map into an iterator of secrets ordered by ascending epoch.
    pub fn into_values(self) -> impl Iterator<Item = Zeroizing<[u8; 32]>> {
        self.entries.into_iter().map(|(_, v)| v)
    }

    /// Iterates `(&epoch, &secret)` pairs in ascending epoch order.
    pub fn iter(&self) -> impl Iterator<Item = (&u32, &Zeroizing<[u8; 32]>)> {
        self.entries.iter().map(|(e, v)| (e, v))
    }
}

impl<'a> IntoIterator for &'a EpochSecretMap {
    type Item = (&'a u32, &'a Zeroizing<[u8; 32]>);
    type IntoIter = std::iter::Map<
        std::slice::Iter<'a, (u32, Zeroizing<[u8; 32]>)>,
        fn(&'a (u32, Zeroizing<[u8; 32]>)) -> (&'a u32, &'a Zeroizing<[u8; 32]>),
    >;

    fn into_iter(self) -> Self::IntoIter {
        self.entries.iter().map(|(e, v)| (e, v))
    }
}

impl IntoIterator for EpochSecretMap {
    type Item = (u32, Zeroizing<[u8; 32]>);
    type IntoIter = std::vec::IntoIter<(u32, Zeroizing<[u8; 32]>)>;

    fn into_iter(self) -> Self::IntoIter {
        self.entries.into_iter()
    }
}

impl FromIterator<(u32, Zeroizing<[u8; 32]>)> for EpochSecretMap {
    fn from_iter<T: IntoIterator<Item = (u32, Zeroizing<[u8; 32]>)>>(iter: T) -> Self {
        let mut map = Self::new();
        for (ep, secret) in iter {
            let _ = map.insert(ep, secret);
        }
        map
    }
}

impl<const N: usize> From<[(u32, Zeroizing<[u8; 32]>); N]> for EpochSecretMap {
    fn from(entries: [(u32, Zeroizing<[u8; 32]>); N]) -> Self {
        entries.into_iter().collect()
    }
}

/// Recovered user encryption epoch secrets (`epoch -> 32B secret`, zeroized on drop).
pub struct RecoveredUserKeyEpochs {
    /// Head key epoch number (`>= 1`).
    pub head_key_epoch: u32,
    /// Map from `1..=head_key_epoch` to verified 32-byte epoch secret.
    pub secrets_by_epoch: EpochSecretMap,
}

impl std::fmt::Debug for RecoveredUserKeyEpochs {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let epochs: Vec<u32> = self.secrets_by_epoch.keys().copied().collect();
        f.debug_struct("RecoveredUserKeyEpochs")
            .field("head_key_epoch", &self.head_key_epoch)
            .field("recovered_epochs", &epochs)
            .field("secrets", &"[REDACTED]")
            .finish()
    }
}

/// Fetches `GET /auth/device-state/keys`, verifies that `keyEnvelopes` and
/// `sealedUserKeyring` match the signed commitments (`keyEnvelopesHash`,
/// `sealedUserKeyringHash`, `userId`, `keyEpoch`, `userEncryptionKeyFingerprint`)
/// of `verified_head_state`, unwraps the caller's head key-epoch secret with
/// `device_encapsulation_secret_key` (ML-KEM-1024), opens any sealed keyring,
/// and verifies every recovered epoch `1..=head_epoch` against
/// `verified_chain.key_epoch_fingerprints`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, head/commitment mismatch, ML-KEM
/// unwrap failure, keyring tampering, incomplete epochs, or fingerprint mismatch.
pub fn fetch_and_open_user_device_keys<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    verified_chain: &UserDeviceChain,
    verified_head_state: &UserDeviceState,
    device_encapsulation_secret_key: &[u8],
) -> Result<RecoveredUserKeyEpochs, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let _ = assert_head_state_matches_chain(verified_chain, verified_head_state)?;
    let resp = client.get_json_verified(storage, "/auth/device-state/keys", true)?;
    open_user_device_keys_response(
        DeviceKeysResponseWire::from_wire(&resp),
        crypto,
        verified_chain,
        verified_head_state,
        device_encapsulation_secret_key,
    )
}

/// Verifies and opens a raw `GET /auth/device-state/keys` JSON payload against
/// `verified_chain` and `verified_head_state`, unwrapping all user key epochs
/// `1..=head_epoch` using `device_encapsulation_secret_key` (ML-KEM-1024).
///
/// # Errors
/// Returns [`SyncError`] on head/commitment mismatch, ML-KEM unwrap failure,
/// keyring tampering, incomplete epochs, or fingerprint mismatch.
pub fn open_user_device_keys_response<C: BulkCryptoPort + ?Sized>(
    resp: DeviceKeysResponseWire<'_>,
    crypto: &C,
    verified_chain: &UserDeviceChain,
    verified_head_state: &UserDeviceState,
    device_encapsulation_secret_key: &[u8],
) -> Result<RecoveredUserKeyEpochs, SyncError> {
    let head_epoch = assert_head_state_matches_chain(verified_chain, verified_head_state)?;
    let head_hash = resp.head_state_hash()?;
    if verified_chain.head_state_hash.as_deref() != Some(head_hash) {
        return Err(SyncError::protocol(
            "device-state/keys head does not match verified device chain head",
        ));
    }

    let envs_art = resp.key_envelopes_artifact()?;
    let verified_envs = read_artifact(Some(&envs_art), "keyEnvelopes", |val| {
        user_key_envelopes_matching_state(verified_head_state, val)
    })??;
    let head_secret = unwrap_head_epoch_secret(&verified_envs, device_encapsulation_secret_key)?;

    let derived_head_fp = compute_user_encryption_key_fingerprint(&head_secret)?;
    if derived_head_fp != verified_chain.head_user_encryption_key_fingerprint {
        return Err(SyncError::Crypto(
            "unwrapped head user key epoch does not match verified chain head fingerprint"
                .to_owned(),
        ));
    }

    let kr_art = resp.sealed_user_keyring_artifact()?;
    let verified_kr = read_artifact(Some(&kr_art), "sealedUserKeyring", |val| {
        SealedUserKeyring::matching_state(verified_head_state, val)
    })??;

    let mut secrets_by_epoch = EpochSecretMap::new();
    if let Some(kr) = verified_kr {
        let kr_wire = SealedUserKeyringWire {
            version: 1,
            sealing_suite: USER_KEYRING_SEAL_SUITE.to_owned(),
            user_id: kr.user_id,
            key_epoch: head_epoch,
            user_encryption_key_fingerprint: kr.user_encryption_key_fingerprint,
            iv: kr.iv,
            sealed: kr.sealed,
        };
        let opened = open_user_keyring(crypto, &kr_wire, &head_secret)?;
        for entry in opened {
            let expected_fp = verified_chain
                .key_epoch_fingerprints
                .get(usize::try_from(entry.key_epoch - 1).unwrap_or(usize::MAX));
            if expected_fp.map(String::as_str)
                != Some(entry.user_encryption_key_fingerprint.as_str())
            {
                return Err(SyncError::Crypto(format!(
                    "sealedUserKeyring epoch {} fingerprint disagrees with verified device chain",
                    entry.key_epoch
                )));
            }
            secrets_by_epoch.insert(entry.key_epoch, entry.secret);
        }
    }
    secrets_by_epoch.insert(head_epoch, head_secret);
    if secrets_by_epoch.len() != usize::try_from(head_epoch).unwrap_or(usize::MAX) {
        return Err(SyncError::crypto(
            "recovered user key epochs are incomplete",
        ));
    }

    Ok(RecoveredUserKeyEpochs {
        head_key_epoch: head_epoch,
        secrets_by_epoch,
    })
}

fn assert_head_state_matches_chain(
    chain: &UserDeviceChain,
    head_state: &UserDeviceState,
) -> Result<u32, SyncError> {
    let chain_ver = f64_to_u64(chain.head_version)?;
    let state_ver = f64_to_u64(head_state.version)?;
    let chain_ep = f64_to_u64(chain.head_key_epoch)?;
    let state_ep = f64_to_u64(head_state.key_epoch)?;
    let state_hash = hex_lower(&head_state.hash()?);
    if head_state.user_id != chain.user_id
        || state_ver != chain_ver
        || state_ep != chain_ep
        || head_state.user_encryption_key_fingerprint != chain.head_user_encryption_key_fingerprint
        || chain.head_state_hash.as_deref() != Some(state_hash.as_str())
    {
        return Err(SyncError::protocol(
            "verified_head_state disagrees with verified_chain head",
        ));
    }
    u32::try_from(chain_ep)
        .ok()
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("verified head_key_epoch out of u32 range"))
}

/// Unwraps the secret that one of `envelopes` holds for `secret_key`. Each is the fingerprint of
/// its recipient, the KEM ciphertext and the wrapped key, the last two as base64.
///
/// # Errors
/// Returns [`SyncError::Crypto`], which starts with `invalid` for a field that is not base64
/// and with `failed` if nothing is for the key.
pub(crate) fn unwrap_base64_dek<'e>(
    envelopes: impl Iterator<Item = (&'e String, &'e String, &'e String)>,
    secret_key: &[u8],
    invalid: &str,
    failed: &str,
) -> Result<Zeroizing<Vec<u8>>, SyncError> {
    let decode = |text: &str, field: &str| {
        decode_canonical_base64(text).ok_or_else(|| SyncError::Crypto(format!("{invalid} {field}")))
    };
    let mut decoded = Vec::new();
    for (fingerprint, kem, wrapped) in envelopes {
        decoded.push((
            fingerprint,
            decode(kem, "kemCipherText")?,
            decode(wrapped, "wrappedKey")?,
        ));
    }
    let refs: Vec<WrappedDekRef<'_>> = decoded
        .iter()
        .map(|(fingerprint, kem, wrapped)| WrappedDekRef {
            key_fingerprint: fingerprint,
            kem_ciphertext: kem,
            wrapped_key: wrapped,
        })
        .collect();
    unwrap_dek(refs, secret_key).map_err(|err| SyncError::Crypto(format!("{failed}: {err}")))
}

fn unwrap_head_epoch_secret(
    verified_envs: &[UserKeyEnvelope],
    device_encapsulation_secret_key: &[u8],
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    let envelopes = verified_envs.iter().map(|it| {
        (
            &it.recipient_key_fingerprint,
            &it.kem_cipher_text,
            &it.wrapped_key,
        )
    });
    let unwrapped = unwrap_base64_dek(
        envelopes,
        device_encapsulation_secret_key,
        "invalid base64 keyEnvelope",
        "failed to unwrap head user key epoch",
    )?;
    let head_secret_arr: [u8; 32] = unwrapped
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::crypto("unwrapped user key epoch secret is not 32 bytes"))?;
    Ok(Zeroizing::new(head_secret_arr))
}

#[cfg(test)]
#[path = "device_keys_tests.rs"]
mod tests;
