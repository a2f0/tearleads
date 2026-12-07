//! A verified chain as the chain's rules read it, and what a run of links adds
//! to one: the `UserDeviceChainProgress` of `@tearleads/crypto`, without the
//! public keys it holds.

use super::state::UserDeviceState;

/// The signing key a chain holds for a device, for the signature of a state
/// that device signs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HeldSigningKey {
    /// The caller gave no key: the device signs nothing the chain reads.
    Absent,
    /// The key's bytes.
    Bytes(Vec<u8>),
    /// The chain's spelling of the key does not decode. The text is what
    /// decoding it threw, which is the refusal of a state the device signs.
    Undecodable(String),
}

/// A device a verified chain has held, as the chain's rules read it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChainDevice {
    /// The device's id.
    pub device_id: String,
    /// The fingerprint of its signing key.
    pub signing_key_fingerprint: String,
    /// The fingerprint of its encapsulation key.
    pub encapsulation_key_fingerprint: String,
    /// The `signedAt` of the state that added it.
    pub added_at: String,
    /// Whether the head holds it: no state has removed it.
    pub active: bool,
    /// Its signing key.
    pub signing_public_key: HeldSigningKey,
}

/// A chain verified from genesis to its head, as the chain's rules read it.
/// Whoever restores one vouches for it: it is not verified again.
#[derive(Debug, Clone, PartialEq)]
pub struct UserDeviceChain {
    /// The user the chain belongs to.
    pub user_id: String,
    /// The fingerprint of the root signing key.
    pub root_signing_key_fingerprint: String,
    /// The fingerprint of the root recovery key.
    pub root_recovery_key_fingerprint: String,
    /// The head's version.
    pub head_version: f64,
    /// The head's key epoch.
    pub head_key_epoch: f64,
    /// The fingerprint of the head's user encryption key.
    pub head_user_encryption_key_fingerprint: String,
    /// The head's state hash; `None` for a chain that records none.
    pub head_state_hash: Option<String>,
    /// Every device the chain has held, by the version that added it and
    /// then by device id.
    pub devices: Vec<ChainDevice>,
    /// The fingerprint of each key epoch's user encryption key, oldest first.
    pub key_epoch_fingerprints: Vec<String>,
}

/// A device a link adds, with keys proven against their signed fingerprints.
#[derive(Debug, Clone, PartialEq)]
pub struct AddedDevice {
    /// The device's id.
    pub device_id: String,
    /// Its signing key in canonical base64.
    pub signing_public_key: String,
    /// The fingerprint of its signing key.
    pub signing_key_fingerprint: String,
    /// Its encapsulation key in canonical base64.
    pub encapsulation_public_key: String,
    /// The fingerprint of its encapsulation key.
    pub encapsulation_key_fingerprint: String,
    /// The `signedAt` of the state that added it.
    pub added_at: String,
    /// The version that added it.
    pub added_version: f64,
    /// The version that removed it, if a later link of the run did.
    pub removed_version: Option<f64>,
}

/// A key epoch a link opens.
#[derive(Debug, Clone, PartialEq)]
pub struct OpenedKeyEpoch {
    /// The key epoch.
    pub key_epoch: f64,
    /// Its user encryption key in canonical base64.
    pub user_encryption_public_key: String,
    /// The fingerprint of that key.
    pub user_encryption_key_fingerprint: String,
    /// The version that opened it.
    pub opened_version: f64,
}

/// What the links of one run add to the chain they were read against.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ChainAdvance {
    /// The new head; `None` if the run read no link.
    pub head: Option<UserDeviceState>,
    /// The state hash of each link, in order.
    pub state_hashes: Vec<[u8; 32]>,
    /// The devices of the chain the run started from that its links removed:
    /// the device's position in that chain, and the version that removed it.
    pub removals: Vec<(usize, f64)>,
    /// The devices the links added, in order.
    pub added_devices: Vec<AddedDevice>,
    /// The key epochs the links opened, in order.
    pub opened_key_epochs: Vec<OpenedKeyEpoch>,
}
