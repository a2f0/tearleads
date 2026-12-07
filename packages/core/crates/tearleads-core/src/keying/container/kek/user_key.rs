//! The key of a user that a container's key is wrapped to:
//! `containerUserRecipientKey.ts` of `@tearleads/crypto`.

use super::evidence::fault;
use crate::keying::limits::MAX_USER_KEY_EPOCH;
use crate::keying::reader::{
    SortKey, assert_exact_keys, read_hash_string, read_positive_integer, read_string,
};
use crate::keying::{JsString, JsValue, KeyingResult, KeyingVerificationCode, refuse};

const USER_KEY: &str = "container user recipient key";

/// The key of a user that a container's key is wrapped to.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ContainerUserRecipientKey<'t> {
    /// The user.
    pub user_id: JsString<'t>,
    /// The state of the user's device chain the key is read from.
    pub user_device_state_hash: &'t str,
    /// The user's key epoch: 1 to `MAX_USER_KEY_EPOCH`.
    pub user_key_epoch: f64,
    /// The id of that key epoch, which names the three fields above.
    pub recipient_key_epoch_id: JsString<'t>,
    /// The fingerprint of the user's encryption key at that epoch.
    pub recipient_key_fingerprint: &'t str,
}

/// `number` as the `u32` it is, for an integer from one to `max`.
fn count_within(number: f64, max: u32) -> Option<u32> {
    let (mut low, mut high) = (1_u32, max);
    while low < high {
        let middle = low + (high - low) / 2;
        if f64::from(middle) < number {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    (f64::from(low) >= number).then_some(low)
}

impl<'t> ContainerUserRecipientKey<'t> {
    /// `normalizeContainerUserRecipientKey`: the key `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a key requires, in
    /// the order the TypeScript reads them; then `invalid_shape` for an
    /// epoch id that is not the one its user, epoch, and state derive.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "recipientKeyEpochId",
                "recipientKeyFingerprint",
                "userDeviceStateHash",
                "userId",
                "userKeyEpoch",
            ],
            USER_KEY,
        )?;
        let user_key_epoch = read_positive_integer(record, "userKeyEpoch", USER_KEY)?;
        let Some(epoch) = count_within(user_key_epoch, MAX_USER_KEY_EPOCH) else {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "container user recipient key.userKeyEpoch exceeds maximum",
            );
        };
        let key = Self {
            user_id: read_string(record, "userId", USER_KEY)?,
            user_device_state_hash: read_hash_string(record, "userDeviceStateHash", USER_KEY)?,
            user_key_epoch,
            recipient_key_epoch_id: read_string(record, "recipientKeyEpochId", USER_KEY)?,
            recipient_key_fingerprint: read_hash_string(
                record,
                "recipientKeyFingerprint",
                USER_KEY,
            )?,
        };
        if !key.derives_its_epoch_id(epoch) {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "Container user recipient key epoch must match its user, epoch, and device state hash",
            );
        }
        Ok(key)
    }

    /// Whether the key's epoch id is `deriveUserRecipientKeyEpochId` of its
    /// user, `epoch`, and state.
    fn derives_its_epoch_id(&self, epoch: u32) -> bool {
        let rest = [":", &epoch.to_string(), ":", self.user_device_state_hash].concat();
        match (
            self.recipient_key_epoch_id.well_formed(),
            self.user_id.well_formed(),
        ) {
            (Some(id), Some(user_id)) => id
                .strip_prefix("user:")
                .and_then(|id| id.strip_prefix(user_id))
                .is_some_and(|id| id == rest),
            // A user id may hold a lone surrogate: compared by code units.
            _ => {
                SortKey::from("user:")
                    .then(self.user_id)
                    .then(rest.as_str())
                    == SortKey::from(self.recipient_key_epoch_id)
            }
        }
    }
}

/// `buildContainerUserRecipientKeyMap`: every key of `values`, of which no
/// two are one user's. A list the caller left out is empty.
pub(super) fn user_recipient_keys(
    values: JsValue<'_>,
) -> KeyingResult<Vec<ContainerUserRecipientKey<'_>>> {
    if values.is_undefined() {
        return Ok(Vec::new());
    }
    let Some(values) = values.as_array() else {
        return Err(fault("holds user recipient keys that are no list"));
    };
    let keys = values
        .iter()
        .map(ContainerUserRecipientKey::normalize)
        .collect::<KeyingResult<Vec<_>>>()?;
    let repeats = keys.iter().enumerate().any(|(index, key)| {
        keys.iter()
            .take(index)
            .any(|held| held.user_id == key.user_id)
    });
    if repeats {
        return refuse(
            KeyingVerificationCode::DuplicateEntry,
            "container user recipient keys contain a duplicate user",
        );
    }
    Ok(keys)
}
