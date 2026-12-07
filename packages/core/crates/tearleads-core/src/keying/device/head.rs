//! The head of a user's device chain as another artifact cites it, and what a
//! verified chain answers about its own history: `userDeviceHead.ts` and the
//! lookups of `userDeviceChain.ts` in `@tearleads/crypto`.
//!
//! A container grant or wrap made to a user names the exact signed head it
//! was made against. [`ChainHistory`] is a verified chain as these lookups
//! read it; whoever restores one vouches for it.

use super::fields::read_uuid;
use crate::keying::limits::{MAX_USER_DEVICE_STATE_VERSION, MAX_USER_KEY_EPOCH};
use crate::keying::reader::{
    assert_exact_keys, read_hash_string, read_positive_integer, read_string,
};
use crate::keying::{
    Draft, JsString, JsType, JsValue, KeyingResult, KeyingVerificationCode, refuse,
};

const LABEL: &str = "referenced user device head";
const CHECKPOINT_LABEL: &str = "user device state checkpoint";
const USER_RECIPIENT_EPOCH_PREFIX: &str = "user:";

/// The exact signed head of a user's device chain that a direct-user
/// container grant or wrap cites.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ReferencedUserDeviceHead<'t> {
    /// The user. It is any string that is not empty.
    pub user_id: JsString<'t>,
    /// The hash of the cited state.
    pub user_device_state_hash: &'t str,
    /// The key epoch the grant or wrap targets.
    pub user_key_epoch: f64,
    /// The fingerprint of that epoch's user encryption key.
    pub key_fingerprint: &'t str,
}

impl<'t> ReferencedUserDeviceHead<'t> {
    /// `normalizeReferencedUserDeviceHead`: the head `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a head requires, in
    /// the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "keyFingerprint",
                "userDeviceStateHash",
                "userId",
                "userKeyEpoch",
            ],
            LABEL,
        )?;
        let user_key_epoch = read_positive_integer(record, "userKeyEpoch", LABEL)?;
        if user_key_epoch > f64::from(MAX_USER_KEY_EPOCH) {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                format!("{LABEL}.userKeyEpoch exceeds maximum"),
            );
        }
        Ok(Self {
            user_id: read_string(record, "userId", LABEL)?,
            user_device_state_hash: read_hash_string(record, "userDeviceStateHash", LABEL)?,
            user_key_epoch,
            key_fingerprint: read_hash_string(record, "keyFingerprint", LABEL)?,
        })
    }

    /// `referencedUserDeviceKey`: what a set of heads holds one of: the user.
    #[must_use]
    pub const fn key(&self) -> JsString<'t> {
        self.user_id
    }

    /// The head as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("userId", self.user_id.into()),
            ("userDeviceStateHash", self.user_device_state_hash.into()),
            ("userKeyEpoch", self.user_key_epoch.into()),
            ("keyFingerprint", self.key_fingerprint.into()),
        ])
    }
}

/// `normalizeReferencedUserDeviceHeads`: every head in canonical form, in the
/// canonical order of their users.
///
/// # Errors
///
/// The first refusal a head gives, in the order of `values`; then
/// `duplicate_entry` if two heads are one user's.
pub fn normalize_referenced_user_device_heads<'t>(
    values: impl IntoIterator<Item = JsValue<'t>>,
) -> KeyingResult<Vec<ReferencedUserDeviceHead<'t>>> {
    let mut heads = values
        .into_iter()
        .map(ReferencedUserDeviceHead::normalize)
        .collect::<KeyingResult<Vec<_>>>()?;
    heads.sort_by(|left, right| left.user_id.canonical_cmp(right.user_id));
    let repeats = heads
        .windows(2)
        .any(|pair| matches!(pair, [left, right] if left.user_id == right.user_id));
    if repeats {
        return refuse(
            KeyingVerificationCode::DuplicateEntry,
            "referencedUserDeviceHeads contains a duplicate user",
        );
    }
    Ok(heads)
}

/// `deriveUserRecipientKeyEpochId`: the id of the key epoch a wrap to a user
/// targets, which names the user, the key epoch, and the cited state.
#[must_use]
pub fn derive_user_recipient_key_epoch_id(
    user_id: &str,
    user_key_epoch: u32,
    user_device_state_hash: &str,
) -> String {
    format!("{USER_RECIPIENT_EPOCH_PREFIX}{user_id}:{user_key_epoch}:{user_device_state_hash}")
}

/// What a user recipient key epoch id names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UserRecipientKeyEpoch<'t> {
    /// The user.
    pub user_id: &'t str,
    /// The key epoch.
    pub user_key_epoch: u32,
    /// The hash of the cited state.
    pub user_device_state_hash: &'t str,
}

/// `parseUserRecipientKeyEpochId`: what `value` names, or `None` if it is no
/// such id.
#[must_use]
pub fn parse_user_recipient_key_epoch_id(value: &str) -> Option<UserRecipientKeyEpoch<'_>> {
    if !value.starts_with(USER_RECIPIENT_EPOCH_PREFIX) {
        return None;
    }
    let mut parts = value.split(':');
    let (_, user_id, epoch, hash) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || user_id.is_empty() {
        return None;
    }
    // A decimal integer with no sign and no leading zero, within the limit:
    // five digits hold every key epoch there is.
    let decimal = !epoch.starts_with('0') && epoch.bytes().all(|byte| byte.is_ascii_digit());
    let user_key_epoch = epoch
        .parse::<u32>()
        .ok()
        .filter(|epoch| decimal && (1..=MAX_USER_KEY_EPOCH).contains(epoch))?;
    crate::keying::reader::is_sha256_hex(hash).then_some(UserRecipientKeyEpoch {
        user_id,
        user_key_epoch,
        user_device_state_hash: hash,
    })
}

/// A device a verified chain has held, with the versions it was active for.
#[derive(Debug, Clone, PartialEq)]
pub struct HistoryDevice {
    /// The device's id.
    pub device_id: String,
    /// The fingerprint of its signing key.
    pub signing_key_fingerprint: String,
    /// The version that added it.
    pub added_version: f64,
    /// The version that removed it; it was active strictly before it.
    pub removed_version: Option<f64>,
}

/// A key epoch a verified chain has opened.
#[derive(Debug, Clone, PartialEq)]
pub struct HistoryKeyEpoch {
    /// The key epoch.
    pub key_epoch: f64,
    /// The fingerprint of its user encryption key.
    pub user_encryption_key_fingerprint: String,
    /// The version that opened it.
    pub opened_version: f64,
}

/// A chain verified from genesis to its head, as its lookups read it.
#[derive(Debug, Clone, PartialEq)]
pub struct ChainHistory {
    /// The user the chain belongs to.
    pub user_id: String,
    /// The head's version.
    pub head_version: f64,
    /// The head's key epoch.
    pub head_key_epoch: f64,
    /// The fingerprint of the head's user encryption key.
    pub head_user_encryption_key_fingerprint: String,
    /// Each version's state hash: version `n` is at `n - 1`.
    pub state_hashes: Vec<String>,
    /// Every device the chain has held.
    pub devices: Vec<HistoryDevice>,
    /// Every key epoch the chain has opened: epoch `n` is at `n - 1`.
    pub key_epochs: Vec<HistoryKeyEpoch>,
}

/// `items[index]` as JavaScript reads it: nothing unless `index` is a whole
/// number within the array.
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the index is a whole number from 0 below the length"
)]
fn at<T>(items: &[T], index: f64) -> Option<&T> {
    #[expect(clippy::cast_precision_loss, reason = "no array is that long")]
    let within = index >= 0.0 && index.fract() == 0.0 && index < items.len() as f64;
    within.then(|| items.get(index as usize)).flatten()
}

/// `===` for the numbers JavaScript holds a version or a key epoch in.
#[expect(
    clippy::float_cmp,
    reason = "JavaScript compares these numbers exactly"
)]
fn same_number(left: f64, right: f64) -> bool {
    left == right
}

/// The device a signature that cites a state resolves to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedSigner {
    /// The device's position among the chain's devices.
    pub device: usize,
    /// The version of the cited state.
    pub version: usize,
}

impl ChainHistory {
    /// The version of the state `state_hash` names, from 1.
    fn version_of(&self, state_hash: &str) -> Option<usize> {
        let position = self.state_hashes.iter().position(|hash| hash == state_hash);
        position.map(|position| position + 1)
    }

    /// `resolveUserDeviceSigner`: the device behind a signature that cites
    /// `state_hash`, which must have been active in that state. A device
    /// removed later still resolves for the states it was active in, so
    /// history it signed stays verifiable.
    ///
    /// # Errors
    ///
    /// `missing_dependency` for a state the chain does not hold,
    /// `signer_mismatch` for a device or key the chain never held, and
    /// `unauthorized` for a device that was not active in the cited state.
    pub fn resolve_signer(
        &self,
        state_hash: &str,
        device_id: &str,
        signing_key_fingerprint: &str,
    ) -> KeyingResult<ResolvedSigner> {
        let Some(version) = self.version_of(state_hash) else {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "cited user device state is not in the verified chain",
            );
        };
        let held = self
            .devices
            .iter()
            .enumerate()
            .find(|(_, device)| device.device_id == device_id)
            .filter(|(_, device)| device.signing_key_fingerprint == signing_key_fingerprint);
        let Some((position, device)) = held else {
            return refuse(
                KeyingVerificationCode::SignerMismatch,
                "signer is not a device key of this user",
            );
        };
        #[expect(clippy::cast_precision_loss, reason = "no chain is that long")]
        let cited = version as f64;
        if device.added_version > cited
            || device
                .removed_version
                .is_some_and(|removed| removed <= cited)
        {
            return refuse(
                KeyingVerificationCode::Unauthorized,
                "signing device was not active in the cited user device state",
            );
        }
        Ok(ResolvedSigner {
            device: position,
            version,
        })
    }

    /// `resolveUserEncryptionKey`: the key epoch `key_epoch` names, if the
    /// chain has opened it.
    #[must_use]
    pub fn key_epoch(&self, key_epoch: f64) -> Option<&HistoryKeyEpoch> {
        at(&self.key_epochs, key_epoch - 1.0)
    }

    /// `userDeviceChainMatchesReference`: whether a reference names a state
    /// of this chain in which its key epoch was the current one, under the
    /// key it names.
    #[must_use]
    pub fn matches_reference(
        &self,
        user_id: &str,
        user_device_state_hash: &str,
        user_key_epoch: f64,
        key_fingerprint: &str,
    ) -> bool {
        if self.user_id != user_id {
            return false;
        }
        let Some(cited) = self.version_of(user_device_state_hash) else {
            return false;
        };
        #[expect(clippy::cast_precision_loss, reason = "no chain is that long")]
        let cited = cited as f64;
        let Some(epoch) = self
            .key_epoch(user_key_epoch)
            .filter(|epoch| same_number(epoch.key_epoch, user_key_epoch))
        else {
            return false;
        };
        let closed =
            at(&self.key_epochs, user_key_epoch).is_some_and(|next| cited >= next.opened_version);
        cited >= epoch.opened_version
            && !closed
            && epoch.user_encryption_key_fingerprint == key_fingerprint
    }

    /// `assertUserDeviceChainExtendsCheckpoint`: the chain holds the state a
    /// device last accepted for the user. A checkpoint JavaScript reads as
    /// false is no checkpoint.
    ///
    /// # Errors
    ///
    /// The refusal of a checkpoint that is not one; `object_mismatch` for
    /// another user's; `rollback` for a chain older than the checkpoint; and
    /// `equivocation` for another state at the checkpoint's version.
    pub fn assert_extends_checkpoint(&self, checkpoint: JsValue<'_>) -> KeyingResult<()> {
        let falsy = match checkpoint.classify() {
            JsType::Undefined | JsType::Null | JsType::Bool(false) => true,
            JsType::Number(number) => number == 0.0 || number.is_nan(),
            JsType::String(text) => text.is_empty(),
            _ => false,
        };
        if falsy {
            return Ok(());
        }
        let record = assert_exact_keys(
            checkpoint,
            &["stateHash", "userId", "version"],
            CHECKPOINT_LABEL,
        )?;
        let user_id = read_uuid(record, "userId", CHECKPOINT_LABEL)?;
        let version = read_positive_integer(record, "version", CHECKPOINT_LABEL)?;
        if version > f64::from(MAX_USER_DEVICE_STATE_VERSION) {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                format!("{CHECKPOINT_LABEL}.version is out of range"),
            );
        }
        let state_hash = read_hash_string(record, "stateHash", CHECKPOINT_LABEL)?;
        if user_id != self.user_id {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "user device state checkpoint belongs to another user",
            );
        }
        if version > self.head_version {
            return refuse(
                KeyingVerificationCode::Rollback,
                "user device chain is older than the local checkpoint",
            );
        }
        if at(&self.state_hashes, version - 1.0).map(String::as_str) != Some(state_hash) {
            return refuse(
                KeyingVerificationCode::Equivocation,
                "user device chain conflicts with the local checkpoint",
            );
        }
        Ok(())
    }
}
