//! The newest state this device has verified of each user, group and
//! organization, compared right before a key is wrapped for one.

use std::fmt;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyCheckpoint, PrincipalPolicyPin, get_principal_policy_checkpoint,
    list_principal_policy_checkpoints,
};
use tearleads_client::repos::identity_pins::list_user_device_chain_heads;
use tearleads_core::canonical::StringMap;

use super::SyncError;
use super::mutations::{GroupPrincipalPolicyRef, UserEncryptionTarget};

/// Someone a key is wrapped for, or whose policy the next one follows.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Recipient {
    /// A user, by `userId`.
    User(String),
    /// A group, by `principalId`.
    Group(String),
    /// An organization, by `principalId`.
    Organization(String),
}

impl fmt::Display for Recipient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (kind, id) = match self {
            Self::User(id) => ("user", id),
            Self::Group(id) => ("group", id),
            Self::Organization(id) => ("organization", id),
        };
        write!(f, "{kind} {id}")
    }
}

/// The newest states that this device has verified.
///
/// A removed member, or a removed device, keeps the keys from before its removal.
/// A key wrapped for an older state than the one recorded here can be opened with
/// those, so every function that wraps a key for a user or a group takes this and
/// refuses such a state. Nothing recorded means nothing to compare with.
///
/// It is a copy. Load it just before planning a request, not before waiting for
/// an answer.
#[derive(Debug, Clone)]
pub struct RecipientCheckpoints {
    users: StringMap<Vec<String>>,
    principals: StringMap<(u64, String)>,
}

impl RecipientCheckpoints {
    /// Loads every checkpoint of a user or a principal.
    ///
    /// # Errors
    /// Returns [`SyncError::Repo`] if the database cannot be read.
    #[inline(never)]
    pub fn load<S: StoragePort + ?Sized>(storage: &mut S) -> Result<Self, SyncError> {
        let mut loaded = Self::empty();
        for (user_id, state_hash) in list_user_device_chain_heads(storage)? {
            if let Some(heads) = loaded.users.get_or_insert_default(&user_id) {
                heads.push(state_hash);
            }
        }
        for row in list_principal_policy_checkpoints(storage)? {
            loaded.add_principal(row);
        }
        Ok(loaded)
    }

    /// Loads the checkpoints of `groups` and of nobody else.
    pub(crate) fn of_groups<S: StoragePort + ?Sized>(
        storage: &mut S,
        groups: &[&GroupPrincipalPolicyRef],
    ) -> Result<Self, SyncError> {
        let mut loaded = Self::empty();
        for group in groups {
            let row = get_principal_policy_checkpoint(storage, "group", &group.principal_id)?;
            if let Some(row) = row {
                loaded.add_principal(row);
            }
        }
        Ok(loaded)
    }

    fn add_principal(&mut self, row: PrincipalPolicyCheckpoint) {
        if let PrincipalPolicyPin::Pinned {
            version,
            state_hash,
            ..
        } = row.pin
        {
            let version = u64::try_from(version).unwrap_or(u64::MAX);
            let key = principal_key(&row.principal_type, &row.principal_id);
            let _ = self.principals.insert(key, (version, state_hash));
        }
    }

    const fn empty() -> Self {
        Self {
            users: StringMap::new(),
            principals: StringMap::new(),
        }
    }

    /// A device that has verified nothing yet.
    #[cfg(test)]
    #[must_use]
    pub const fn none() -> Self {
        Self::empty()
    }

    /// Refuses a user whose device chain has moved past `device_state_hash`.
    ///
    /// The state carries no version here, so any state but the recorded one counts
    /// as older. Reading the chain again settles it.
    ///
    /// # Errors
    /// Returns [`SyncError::RecipientBehind`] if there is a newer one.
    pub fn check_user(&self, user_id: &str, device_state_hash: &str) -> Result<(), SyncError> {
        match self.users.get(user_id) {
            Some(heads) if heads.iter().all(|head| head != device_state_hash) => Err(
                SyncError::RecipientBehind(Recipient::User(user_id.to_owned())),
            ),
            _ => Ok(()),
        }
    }

    /// [`Self::check_user`] for the state that `target` was read from.
    ///
    /// # Errors
    /// Returns [`SyncError::RecipientBehind`] if there is a newer one.
    pub fn check_target(&self, target: &UserEncryptionTarget) -> Result<(), SyncError> {
        self.check_user(&target.user_id, &target.user_device_state_hash)
    }

    pub(crate) fn check_group(&self, policy: &GroupPrincipalPolicyRef) -> Result<(), SyncError> {
        self.check_principal(
            "group",
            &policy.principal_id,
            policy.version,
            &policy.state_hash,
        )
    }

    /// Refuses a state older than the recorded one, or another state of the same
    /// version.
    pub(crate) fn check_principal(
        &self,
        principal_type: &str,
        principal_id: &str,
        version: u64,
        state_hash: &str,
    ) -> Result<(), SyncError> {
        let key = principal_key(principal_type, principal_id);
        match self.principals.get(&key) {
            Some((newest, hash))
                if version < *newest || (version == *newest && hash != state_hash) =>
            {
                let id = principal_id.to_owned();
                Err(SyncError::RecipientBehind(match principal_type {
                    "group" => Recipient::Group(id),
                    _ => Recipient::Organization(id),
                }))
            }
            _ => Ok(()),
        }
    }
}

fn principal_key(principal_type: &str, principal_id: &str) -> String {
    format!("{principal_type}:{principal_id}")
}
