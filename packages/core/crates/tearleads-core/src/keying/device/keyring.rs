//! The sealed keyring a user device state commits to: `userKeyring.ts` of
//! `@tearleads/crypto`. It holds every predecessor key epoch's secret, sealed
//! under the current epoch; this module reads its envelope and never opens it.

use super::fields::{read_base64_of_length, read_uuid};
use super::state::UserDeviceState;
use crate::canonical::KeyingHashDomain;
use crate::keying::limits::{
    MAX_USER_KEY_EPOCH, SEALED_USER_KEYRING_AEAD_OVERHEAD_BYTES, SEALED_USER_KEYRING_ENTRY_BYTES,
    SEALED_USER_KEYRING_HEADER_BYTES, USER_KEYRING_SEAL_SUITE,
};
use crate::keying::reader::{assert_exact_keys, read_hash_string, read_positive_integer};
use crate::keying::{Draft, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse};

const LABEL: &str = "sealed user keyring";
/// The length of an AES-GCM IV.
const IV_BYTES: usize = 12;

/// Every predecessor key epoch's secret, sealed under the current epoch.
#[derive(Debug, Clone, PartialEq)]
pub struct SealedUserKeyring {
    /// The user the keyring belongs to.
    pub user_id: String,
    /// The key epoch it is sealed under, from 2.
    pub key_epoch: f64,
    /// The fingerprint of that epoch's user encryption key.
    pub user_encryption_key_fingerprint: String,
    /// The AES-GCM IV, in canonical base64.
    pub iv: String,
    /// The sealed entries, in canonical base64.
    pub sealed: String,
}

/// `sealedUserKeyringBytes`: the length of a keyring sealed under `key_epoch`.
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the key epoch is an integer from 2 to MAX_USER_KEY_EPOCH"
)]
fn sealed_bytes(key_epoch: f64) -> usize {
    SEALED_USER_KEYRING_HEADER_BYTES
        + (key_epoch as usize - 1) * SEALED_USER_KEYRING_ENTRY_BYTES
        + SEALED_USER_KEYRING_AEAD_OVERHEAD_BYTES
}

impl SealedUserKeyring {
    /// `normalizeSealedUserKeyring`: the keyring `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a keyring requires,
    /// in the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'_>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "iv",
                "keyEpoch",
                "sealed",
                "sealingSuite",
                "userEncryptionKeyFingerprint",
                "userId",
                "version",
            ],
            LABEL,
        )?;
        if record.get("version").as_number() != Some(1.0)
            || record.get("sealingSuite").well_formed_str() != Some(USER_KEYRING_SEAL_SUITE)
        {
            return refuse(
                KeyingVerificationCode::InvalidDomain,
                format!("{LABEL} version or suite is unsupported"),
            );
        }
        let key_epoch = read_positive_integer(record, "keyEpoch", LABEL)?;
        if key_epoch < 2.0 || key_epoch > f64::from(MAX_USER_KEY_EPOCH) {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                format!("{LABEL}.keyEpoch must be in [2, {MAX_USER_KEY_EPOCH}]"),
            );
        }
        Ok(Self {
            user_id: read_uuid(record, "userId", LABEL)?.to_owned(),
            key_epoch,
            user_encryption_key_fingerprint: read_hash_string(
                record,
                "userEncryptionKeyFingerprint",
                LABEL,
            )?
            .to_owned(),
            iv: read_base64_of_length(record, "iv", LABEL, IV_BYTES)?.to_owned(),
            sealed: read_base64_of_length(record, "sealed", LABEL, sealed_bytes(key_epoch))?
                .to_owned(),
        })
    }

    pub(super) fn draft(&self) -> Draft<'_> {
        Draft::object([
            ("version", 1_u32.into()),
            ("sealingSuite", USER_KEYRING_SEAL_SUITE.into()),
            ("userId", self.user_id.as_str().into()),
            ("keyEpoch", self.key_epoch.into()),
            (
                "userEncryptionKeyFingerprint",
                self.user_encryption_key_fingerprint.as_str().into(),
            ),
            ("iv", self.iv.as_str().into()),
            ("sealed", self.sealed.as_str().into()),
        ])
    }

    /// `computeSealedUserKeyringHash`: the hash a state commits to as its
    /// `sealedUserKeyringHash`.
    ///
    /// # Errors
    ///
    /// None for a keyring [`normalize`](Self::normalize) returned.
    pub fn hash(&self) -> KeyingResult<[u8; 32]> {
        domain_hash(KeyingHashDomain::UserKeyring, self.draft())
    }

    /// `assertSealedUserKeyringMatchesState`: a state at key epoch 1 has no
    /// keyring; any later state commits to one sealed for exactly its user,
    /// key epoch, and user encryption key.
    ///
    /// # Errors
    ///
    /// `missing_dependency` unless a keyring is present exactly when `state`
    /// commits to one; the keyring's own refusal; `hash_mismatch` for one the
    /// state does not sign; and `object_mismatch` for one sealed for another
    /// user or key epoch.
    pub fn matching_state(
        state: &UserDeviceState,
        value: JsValue<'_>,
    ) -> KeyingResult<Option<Self>> {
        let Some(signed_hash) = state
            .sealed_user_keyring_hash
            .as_ref()
            .filter(|_| !value.is_null())
        else {
            if !value.is_null() || state.sealed_user_keyring_hash.is_some() {
                return refuse(
                    KeyingVerificationCode::MissingDependency,
                    format!("{LABEL} must be present exactly when its state commits to one"),
                );
            }
            return Ok(None);
        };
        let keyring = Self::normalize(value)?;
        if crate::encode_lower_hex(&keyring.hash()?) != *signed_hash {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                format!("{LABEL} does not match the hash its state signs"),
            );
        }
        #[expect(
            clippy::float_cmp,
            reason = "JavaScript compares these numbers exactly"
        )]
        let same_epoch = keyring.key_epoch == state.key_epoch;
        if keyring.user_id != state.user_id
            || !same_epoch
            || keyring.user_encryption_key_fingerprint != state.user_encryption_key_fingerprint
        {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                format!("{LABEL} is sealed for a different user or key epoch than its state"),
            );
        }
        Ok(Some(keyring))
    }
}
