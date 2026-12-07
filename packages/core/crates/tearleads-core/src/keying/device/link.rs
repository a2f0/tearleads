//! One link of a user's device chain: a signed state with exactly the public
//! keys it introduces.

use super::fields::read_uuid;
use super::state::UserDeviceState;
use crate::keying::limits::MAX_USER_DEVICES;
use crate::keying::reader::{SortKey, assert_exact_keys, normalize_sorted_unique_array};
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode, refuse};

const LABEL: &str = "user device state link";
const KEYS_LABEL: &str = "user device state link.addedDeviceKeys[]";

/// The public keys a link carries for one device its state adds. The keys
/// are as the link holds them: nothing has judged them yet.
#[derive(Debug, Clone, Copy)]
pub struct AddedDeviceKeys<'t> {
    /// The device's id.
    pub device_id: &'t str,
    /// What the link holds as the device's signing key.
    pub signing_public_key: JsValue<'t>,
    /// What the link holds as the device's encapsulation key.
    pub encapsulation_public_key: JsValue<'t>,
    /// Where the link listed these keys, before they were ordered.
    pub listed_at: usize,
}

/// `normalizeUserDeviceStateLink`: a link in canonical form, with exact keys,
/// a state in canonical form, and its added keys ordered by device.
#[derive(Debug, Clone)]
pub struct UserDeviceStateLink<'t> {
    /// The link's state.
    pub state: UserDeviceState,
    /// The state's signature, which is any string that is not empty.
    pub signature: JsValue<'t>,
    /// The keys of the devices the state adds, ordered by device id.
    pub added_device_keys: Vec<AddedDeviceKeys<'t>>,
    /// What the link holds as the user encryption key its state opens.
    pub user_encryption_public_key: JsValue<'t>,
}

impl<'t> UserDeviceStateLink<'t> {
    /// The link `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first part that is not what a link requires, in the
    /// order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &["addedDeviceKeys", "state", "userEncryptionPublicKey"],
            LABEL,
        )?;
        let listed = record
            .get("addedDeviceKeys")
            .as_array()
            .filter(|listed| listed.len() <= MAX_USER_DEVICES as usize);
        let Some(listed) = listed else {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                format!(
                    "{LABEL}.addedDeviceKeys must be an array of at most {MAX_USER_DEVICES} devices"
                ),
            );
        };
        let (state, signature) = UserDeviceState::normalize_signed(record.get("state"))?;
        let mut listed_at = 0_usize;
        let added_device_keys = normalize_sorted_unique_array(
            listed.iter(),
            |entry| {
                let position = listed_at;
                listed_at += 1;
                let keys = assert_exact_keys(
                    entry,
                    &["deviceId", "encapsulationPublicKey", "signingPublicKey"],
                    KEYS_LABEL,
                )?;
                Ok(AddedDeviceKeys {
                    device_id: read_uuid(keys, "deviceId", KEYS_LABEL)?,
                    signing_public_key: keys.get("signingPublicKey"),
                    encapsulation_public_key: keys.get("encapsulationPublicKey"),
                    listed_at: position,
                })
            },
            |keys| SortKey::from(keys.device_id),
            &format!("{LABEL}.addedDeviceKeys"),
        )?;
        Ok(Self {
            state,
            signature,
            added_device_keys,
            user_encryption_public_key: record.get("userEncryptionPublicKey"),
        })
    }
}
