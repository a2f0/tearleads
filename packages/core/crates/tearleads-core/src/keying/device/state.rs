//! A user's signed device state: `userDeviceState.ts` of `@tearleads/crypto`.
//!
//! The state is the append-only, hash-chained record of which per-device keys
//! act for a root identity, and of the user encryption key that container and
//! group wraps target. This module reads one state in canonical form, hashes
//! it, and names the signature it carries; whether a state may follow a chain
//! is [`transition`](super::transition)'s question.

use super::entry::{SignerKind, UserDeviceEntry};
use super::fields::{fingerprint, read_uuid};
use crate::canonical::KeyingHashDomain;
use crate::keying::limits::{
    MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION, MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
    MAX_USER_DEVICE_STATE_VERSION, MAX_USER_DEVICES, MAX_USER_KEY_EPOCH, USER_DEVICE_STATE_SUITE,
};
use crate::keying::reader::{
    SortKey, assert_exact_keys, normalize_sorted_unique_array, read_hash_string,
    read_nullable_hash_string, read_positive_integer, read_signed_at,
};
use crate::keying::{
    Draft, JsRecord, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations,
    decode_canonical_signature, domain_frame, domain_hash, refuse,
};

pub(super) const LABEL: &str = "user device state";
const UNSIGNED_KEYS: [&str; 15] = [
    "devices",
    "keyEnvelopesHash",
    "keyEpoch",
    "prevStateHash",
    "rootRecoveryKeyFingerprint",
    "rootSigningKeyFingerprint",
    "sealedUserKeyringHash",
    "signedAt",
    "signerDeviceId",
    "signerKeyFingerprint",
    "signerKind",
    "suite",
    "userEncryptionKeyFingerprint",
    "userId",
    "version",
];
const SIGNED_KEYS: [&str; 16] = [
    "devices",
    "keyEnvelopesHash",
    "keyEpoch",
    "prevStateHash",
    "rootRecoveryKeyFingerprint",
    "rootSigningKeyFingerprint",
    "sealedUserKeyringHash",
    "signature",
    "signedAt",
    "signerDeviceId",
    "signerKeyFingerprint",
    "signerKind",
    "suite",
    "userEncryptionKeyFingerprint",
    "userId",
    "version",
];

/// A user device state without its signature, in canonical form: every field
/// read, its devices ordered by id.
///
/// A version and a key epoch are the numbers JavaScript holds. One read from
/// an artifact is a positive integer within its limit; one of a chain a caller
/// restored is whatever the caller vouches for.
#[derive(Debug, Clone, PartialEq)]
pub struct UserDeviceState {
    /// The user the state belongs to.
    pub user_id: String,
    /// The state's position in its chain, from 1.
    pub version: f64,
    /// The hash of the state before it; `None` exactly at version 1.
    pub prev_state_hash: Option<String>,
    /// The key epoch, from 1.
    pub key_epoch: f64,
    /// The fingerprint of the root signing key.
    pub root_signing_key_fingerprint: String,
    /// The fingerprint of the root recovery key.
    pub root_recovery_key_fingerprint: String,
    /// The fingerprint of the key epoch's user encryption key.
    pub user_encryption_key_fingerprint: String,
    /// Every active device, ordered by device id.
    pub devices: Vec<UserDeviceEntry>,
    /// The hash of the key envelopes the state commits to.
    pub key_envelopes_hash: String,
    /// The hash of the sealed keyring; `None` exactly at key epoch 1.
    pub sealed_user_keyring_hash: Option<String>,
    /// When the state was signed.
    pub signed_at: String,
    /// Who signed it.
    pub signer_kind: SignerKind,
    /// The signing device; `None` when the root identity signed.
    pub signer_device_id: Option<String>,
    /// The fingerprint of the key that signed.
    pub signer_key_fingerprint: String,
}

/// `=== 1` for a version or a key epoch.
#[expect(
    clippy::float_cmp,
    reason = "JavaScript compares these numbers exactly"
)]
fn is_one(number: f64) -> bool {
    number == 1.0
}

fn read_devices(value: JsValue<'_>) -> KeyingResult<Vec<UserDeviceEntry>> {
    let devices = value
        .as_array()
        .filter(|devices| devices.len() <= MAX_USER_DEVICES as usize);
    let Some(devices) = devices else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{LABEL}.devices must be an array of at most {MAX_USER_DEVICES} devices"),
        );
    };
    normalize_sorted_unique_array(
        devices.iter(),
        UserDeviceEntry::normalize,
        |device| SortKey::from(device.device_id.as_str()),
        &format!("{LABEL}.devices"),
    )
}

impl UserDeviceState {
    /// `normalizeUnsignedUserDeviceState`: the state `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a state requires, in
    /// the order the TypeScript reads them, then of the first rule between
    /// fields the state breaks.
    pub fn normalize(value: JsValue<'_>) -> KeyingResult<Self> {
        Self::read(assert_exact_keys(value, &UNSIGNED_KEYS, LABEL)?)
    }

    /// `normalizeSignedUserDeviceState`: the state `value` holds, and the
    /// signature beside it, which is any string that is not empty. The
    /// signature is returned as the value it is: it may hold a lone surrogate,
    /// which nothing here reads.
    ///
    /// # Errors
    ///
    /// As [`normalize`](Self::normalize), then `invalid_shape` for a
    /// signature that is no such string.
    pub fn normalize_signed(value: JsValue<'_>) -> KeyingResult<(Self, JsValue<'_>)> {
        let record = assert_exact_keys(value, &SIGNED_KEYS, LABEL)?;
        let state = Self::read(record)?;
        let signature = record.get("signature");
        if !signature.is_string() || signature.well_formed_str() == Some("") {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                format!("{LABEL}.signature must be a string"),
            );
        }
        Ok((state, signature))
    }

    fn read(record: JsRecord<'_>) -> KeyingResult<Self> {
        if record.get("suite").well_formed_str() != Some(USER_DEVICE_STATE_SUITE) {
            return refuse(
                KeyingVerificationCode::InvalidDomain,
                format!("{LABEL}.suite is unsupported"),
            );
        }
        let version = read_positive_integer(record, "version", LABEL)?;
        let key_epoch = read_positive_integer(record, "keyEpoch", LABEL)?;
        // A key epoch opens at version 1 and advances by at most one per version.
        if version > f64::from(MAX_USER_DEVICE_STATE_VERSION)
            || key_epoch > version
            || key_epoch > f64::from(MAX_USER_KEY_EPOCH)
        {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                format!("{LABEL} version or key epoch is out of range"),
            );
        }
        let signer_kind = record
            .get("signerKind")
            .well_formed_str()
            .and_then(SignerKind::parse);
        let Some(signer_kind) = signer_kind else {
            return refuse(
                KeyingVerificationCode::InvalidDomain,
                format!("{LABEL}.signerKind is unsupported"),
            );
        };
        let hash = |key: &str| read_hash_string(record, key, LABEL).map(str::to_owned);
        let nullable_hash = |key: &str| {
            read_nullable_hash_string(record, key, LABEL).map(|hash| hash.map(str::to_owned))
        };
        let state = Self {
            user_id: read_uuid(record, "userId", LABEL)?.to_owned(),
            version,
            prev_state_hash: nullable_hash("prevStateHash")?,
            key_epoch,
            root_signing_key_fingerprint: hash("rootSigningKeyFingerprint")?,
            root_recovery_key_fingerprint: hash("rootRecoveryKeyFingerprint")?,
            user_encryption_key_fingerprint: hash("userEncryptionKeyFingerprint")?,
            devices: read_devices(record.get("devices"))?,
            key_envelopes_hash: hash("keyEnvelopesHash")?,
            sealed_user_keyring_hash: nullable_hash("sealedUserKeyringHash")?,
            signed_at: read_signed_at(record, "signedAt", LABEL)?.to_owned(),
            signer_kind,
            signer_device_id: if record.get("signerDeviceId").is_null() {
                None
            } else {
                Some(read_uuid(record, "signerDeviceId", LABEL)?.to_owned())
            },
            signer_key_fingerprint: hash("signerKeyFingerprint")?,
        };
        if state.prev_state_hash.is_none() != is_one(state.version) {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                format!("{LABEL}.prevStateHash must be null exactly at version 1"),
            );
        }
        if state.sealed_user_keyring_hash.is_none() != is_one(state.key_epoch) {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                format!("{LABEL}.sealedUserKeyringHash must be null exactly at key epoch 1"),
            );
        }
        state.assert_distinct_keys()?;
        state.assert_signer()?;
        Ok(state)
    }

    /// Every key a state names must be a different key.
    fn assert_distinct_keys(&self) -> KeyingResult<()> {
        if self.root_recovery_key_fingerprint == self.user_encryption_key_fingerprint {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                format!("{LABEL} reuses the recovery key as the user encryption key"),
            );
        }
        let mut signing = vec![self.root_signing_key_fingerprint.as_str()];
        let mut encapsulation = vec![
            self.root_recovery_key_fingerprint.as_str(),
            self.user_encryption_key_fingerprint.as_str(),
        ];
        for device in &self.devices {
            if signing.contains(&device.signing_key_fingerprint.as_str())
                || encapsulation.contains(&device.encapsulation_key_fingerprint.as_str())
            {
                return refuse(
                    KeyingVerificationCode::DuplicateEntry,
                    format!("{LABEL}.devices reuses a key another entry or the root holds"),
                );
            }
            signing.push(&device.signing_key_fingerprint);
            encapsulation.push(&device.encapsulation_key_fingerprint);
        }
        Ok(())
    }

    fn assert_signer(&self) -> KeyingResult<()> {
        let signer_mismatch = |problem: &str| {
            refuse(
                KeyingVerificationCode::SignerMismatch,
                format!("{LABEL} names a {problem}"),
            )
        };
        if self.signer_kind == SignerKind::Root {
            if self.signer_device_id.is_some()
                || self.signer_key_fingerprint != self.root_signing_key_fingerprint
            {
                return signer_mismatch("root signer that is not the root signing key");
            }
            return Ok(());
        }
        // A device may sign its own removal, so it need not be in `devices`.
        // The signer's key is its entry's when it has one, and no other
        // entry's ever.
        let consistent = self.signer_device_id.as_ref().is_some_and(|signer| {
            self.signer_key_fingerprint != self.root_signing_key_fingerprint
                && self.devices.iter().all(|device| {
                    (device.device_id == *signer)
                        == (device.signing_key_fingerprint == self.signer_key_fingerprint)
                })
        });
        if !consistent {
            return signer_mismatch("device signer inconsistent with its devices");
        }
        if self.version > f64::from(MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION)
            || self.key_epoch > f64::from(MAX_DEVICE_SIGNED_USER_KEY_EPOCH)
        {
            return refuse(
                KeyingVerificationCode::Unauthorized,
                format!("{LABEL} version or key epoch is reserved for the root identity"),
            );
        }
        Ok(())
    }

    /// The state as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft<'t>(&self) -> Draft<'t> {
        Draft::object([
            ("suite", USER_DEVICE_STATE_SUITE.into()),
            ("userId", self.user_id.clone().into()),
            ("version", self.version.into()),
            ("prevStateHash", self.prev_state_hash.clone().into()),
            ("keyEpoch", self.key_epoch.into()),
            (
                "rootSigningKeyFingerprint",
                self.root_signing_key_fingerprint.clone().into(),
            ),
            (
                "rootRecoveryKeyFingerprint",
                self.root_recovery_key_fingerprint.clone().into(),
            ),
            (
                "userEncryptionKeyFingerprint",
                self.user_encryption_key_fingerprint.clone().into(),
            ),
            (
                "devices",
                Draft::Array(self.devices.iter().map(UserDeviceEntry::draft).collect()),
            ),
            ("keyEnvelopesHash", self.key_envelopes_hash.clone().into()),
            (
                "sealedUserKeyringHash",
                self.sealed_user_keyring_hash.clone().into(),
            ),
            ("signedAt", self.signed_at.clone().into()),
            ("signerKind", self.signer_kind.as_str().into()),
            ("signerDeviceId", self.signer_device_id.clone().into()),
            (
                "signerKeyFingerprint",
                self.signer_key_fingerprint.clone().into(),
            ),
        ])
    }

    /// `computeUserDeviceStateHash`: the hash a successor's `prevStateHash`
    /// and every citation name. It covers the signed fields and not the
    /// signature, so a state has one hash however many times it is signed.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of a version or key epoch that is no finite
    /// number, which no state read from an artifact has.
    pub fn hash(&self) -> KeyingResult<[u8; 32]> {
        domain_hash(KeyingHashDomain::UserDeviceState, self.draft())
    }

    /// The bytes a state's signature covers.
    ///
    /// # Errors
    ///
    /// As [`hash`](Self::hash).
    pub fn signing_bytes(&self) -> KeyingResult<Vec<u8>> {
        domain_frame(KeyingHashDomain::UserDeviceStateSigning, self.draft())
    }

    /// `assertUserDeviceStateSignature`, without the signature mathematics:
    /// refuses what needs none, then records the signature as an obligation.
    /// Whether `signer_public_key` may sign is the chain's question.
    ///
    /// # Errors
    ///
    /// `signer_mismatch` for a key the state's signer fingerprint does not
    /// name, and `signature_mismatch` for a signature that is not canonical
    /// base64 of an ML-DSA-87 signature.
    pub fn require_signature(
        &self,
        signature: JsValue<'_>,
        signer_public_key: &[u8],
        obligations: &mut Obligations,
    ) -> KeyingResult<()> {
        if fingerprint(signer_public_key) != self.signer_key_fingerprint {
            return refuse(
                KeyingVerificationCode::SignerMismatch,
                format!("{LABEL} signer fingerprint does not match the signer public key"),
            );
        }
        let invalid = || {
            KeyingRefusal::verification(
                KeyingVerificationCode::SignatureMismatch,
                format!("{LABEL} signature is invalid"),
            )
        };
        let signature = signature
            .well_formed_str()
            .and_then(decode_canonical_signature)
            .ok_or_else(invalid)?;
        obligations.require(
            signature,
            self.signing_bytes()?,
            signer_public_key,
            invalid(),
        );
        Ok(())
    }
}
