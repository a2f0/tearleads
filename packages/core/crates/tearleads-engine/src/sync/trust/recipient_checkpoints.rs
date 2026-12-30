//! The newest state this device has verified of each user, group and
//! organization, compared right before a key is wrapped for one.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyCheckpoint, PrincipalPolicyPin, get_principal_policy_checkpoint,
    list_principal_policy_checkpoints,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, VerifiedUserIdentity, list_user_device_chain_heads,
    list_verified_user_identities,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::admin::policy_types::PrincipalProjectionEntry;
use crate::sync::SyncError;
use crate::sync::mutations::{GroupPrincipalPolicyRef, UserEncryptionTarget};
use crate::sync::runner::executor_chains::TrustedUserChainHistory;
use crate::sync::trust::principal_sync::ExpectedPrincipalHead;

/// Someone a key is wrapped for, or whose policy the next one follows.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Recipient {
    /// A user, by `userId`.
    User(String),
    /// A group, by `principalId`.
    Group(String),
    /// A group, by the state in which a folder cites it.
    CitedGroup(Box<ExpectedPrincipalHead>),
    /// An organization, by `principalId`.
    Organization(String),
    /// A folder, by `containerId`, that this device has not verified yet, or has
    /// verified a later state of.
    Folder(String),
}

impl fmt::Display for Recipient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (kind, id) = match self {
            Self::User(id) => ("user", id),
            Self::Group(id) => ("group", id),
            Self::CitedGroup(head) => ("group", &head.principal_id),
            Self::Organization(id) => ("organization", id),
            Self::Folder(id) => ("folder", id),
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
    identities: Identities,
    user_histories: Option<StringMap<Vec<(u64, String)>>>,
}

/// What is known of the identities behind the users' devices.
#[derive(Debug, Clone)]
enum Identities {
    /// They were not read, so no member can be checked.
    NotLoaded,
    /// The identities this device has pinned, with the devices each has signed.
    Verified(Vec<VerifiedUserIdentity>),
    /// Tests whose policies commit to made-up identities.
    #[cfg(test)]
    Unchecked,
}

impl RecipientCheckpoints {
    /// Loads every checkpoint of a user or a principal.
    ///
    /// # Errors
    /// Returns [`SyncError::Repo`] if the database cannot be read.
    #[inline(never)]
    pub fn load<S: StoragePort + ?Sized>(storage: &mut S) -> Result<Self, SyncError> {
        let mut loaded = Self::empty(Identities::NotLoaded);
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

    /// Loads the checkpoints of the groups `ids` and of nobody else, so it cannot check a
    /// member.
    pub(crate) fn of_groups<S: StoragePort + ?Sized>(
        storage: &mut S,
        ids: &tearleads_core::canonical::StringSet,
    ) -> Result<Self, SyncError> {
        let mut loaded = Self::empty(Identities::NotLoaded);
        for id in ids {
            if let Some(row) = get_principal_policy_checkpoint(storage, "group", id)? {
                loaded.add_principal(row);
            }
        }
        Ok(loaded)
    }

    /// [`Self::load`], with global verified identities (`trusted_user_identity_pins`)
    /// only. Use [`Self::load_with_identities_for_org`] when signing a policy inside
    /// a specific organization so that organization's observed pins apply without
    /// leaking pins from other organizations.
    ///
    /// # Errors
    /// Returns [`SyncError::Repo`] if the database cannot be read.
    pub fn load_with_identities<S: StoragePort + ?Sized>(
        storage: &mut S,
    ) -> Result<Self, SyncError> {
        Self::load_with_identities_inner(storage, None)
    }

    /// [`Self::load`], with global verified identities plus organization-scoped
    /// observed identities belonging strictly to `organization_id`.
    ///
    /// # Errors
    /// Returns [`SyncError::Repo`] if the database cannot be read.
    pub fn load_with_identities_for_org<S: StoragePort + ?Sized>(
        storage: &mut S,
        organization_id: &str,
    ) -> Result<Self, SyncError> {
        Self::load_with_identities_inner(storage, Some(organization_id))
    }

    #[inline(never)]
    fn load_with_identities_inner<S: StoragePort + ?Sized>(
        storage: &mut S,
        organization_id: Option<&str>,
    ) -> Result<Self, SyncError> {
        let mut loaded = Self::load(storage)?;
        let identities = list_verified_user_identities(storage)?
            .into_iter()
            .filter(|id| match organization_id {
                Some(org_id) => id.organization_id.as_deref().is_none_or(|o| o == org_id),
                None => id.organization_id.is_none(),
            })
            .collect();
        loaded.identities = Identities::Verified(identities);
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

    const fn empty(identities: Identities) -> Self {
        Self {
            users: StringMap::new(),
            principals: StringMap::new(),
            identities,
            user_histories: None,
        }
    }

    /// Attaches the executor's verified device-chain histories so rotation planners can
    /// check that a folder's cited `userDeviceStateHash` lies on the held target's chain
    /// at or before the target's verified version.
    #[must_use]
    pub fn with_user_histories(mut self, histories: &StringMap<TrustedUserChainHistory>) -> Self {
        let mut map = StringMap::new();
        for (uid, history) in histories {
            let _ = map.insert(uid.clone(), history.versioned_state_hashes().to_vec());
        }
        self.user_histories = Some(map);
        self
    }

    /// Whether `target` for `user_id` is at or past the folder's cited `named_epoch` and
    /// proven to include `named_hash` at or before `target`'s own verified chain version.
    #[must_use]
    pub(crate) fn target_has_named_state(
        &self,
        user_id: &str,
        author_user_id: &str,
        target: &UserEncryptionTarget,
        named_epoch: Option<u64>,
        named_hash: Option<&str>,
    ) -> bool {
        if named_epoch > Some(target.user_key_epoch.into()) {
            return false;
        }
        let Some(hash) = named_hash else {
            return true;
        };
        if user_id == author_user_id || target.user_device_state_hash == hash {
            return true;
        }
        match &self.user_histories {
            Some(histories) => histories.get(user_id).is_some_and(|states| {
                let version_of = |wanted: &str| {
                    states
                        .iter()
                        .find(|(_, state)| state == wanted)
                        .map(|(ver, _)| *ver)
                };
                let Some(named_ver) = version_of(hash) else {
                    return false;
                };
                version_of(&target.user_device_state_hash)
                    .is_some_and(|target_ver| target_ver >= named_ver)
            }),
            None => named_epoch.is_some_and(|ep| ep < u64::from(target.user_key_epoch)),
        }
    }

    /// A device that has verified nothing yet, and checks no member's identity.
    #[cfg(test)]
    #[must_use]
    pub const fn none() -> Self {
        Self::empty(Identities::Unchecked)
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

    /// [`Self::check_user`] for a member of a policy, whose devices must also belong to
    /// the identity that the member's signed entry commits to.
    ///
    /// The server answers for a user's keys until this device has pinned them, and
    /// can sign a chain of devices with keys it made up. Only the entry, which an
    /// admin signed, tells such an identity from the member's own.
    ///
    /// # Errors
    /// Returns [`SyncError::RecipientBehind`] if there is a newer state,
    /// [`SyncError::Protocol`] if this device has not verified the user's devices, and
    /// [`SyncError::Keying`] if they belong to another identity.
    pub(crate) fn check_member(
        &self,
        member: &PrincipalProjectionEntry,
        device_state_hash: &str,
    ) -> Result<(), SyncError> {
        self.check_user(&member.user_id, device_state_hash)?;
        let identities = match &self.identities {
            Identities::Verified(identities) => identities,
            Identities::NotLoaded => {
                return Err(SyncError::protocol(
                    "the members' identities were not loaded before wrapping a key",
                ));
            }
            #[cfg(test)]
            Identities::Unchecked => return Ok(()),
        };
        let mut verified = identities
            .iter()
            .filter(|identity| {
                identity.user_id == member.user_id
                    && identity.device_state_hash == device_state_hash
            })
            .peekable();
        if verified.peek().is_none() {
            return Err(SyncError::Protocol(format!(
                "this device has not verified the devices of user {}",
                member.user_id
            )));
        }
        if verified.any(|identity| {
            bundle_fingerprint(identity)
                .is_some_and(|bundle| bundle == member.identity_bundle_fingerprint)
        }) {
            return Ok(());
        }
        Err(another_identity(&member.user_id))
    }

    /// The identity bundle under which this device has verified the devices that `key` was
    /// read from, at the server of `trust_domain`.
    #[must_use]
    pub fn identity_behind(
        &self,
        key: &UserEncryptionTarget,
        trust_domain: &str,
    ) -> Option<String> {
        let Identities::Verified(identities) = &self.identities else {
            return None;
        };
        let mut verified = identities.iter().filter(|identity| {
            identity.user_id == key.user_id
                && identity.identity_trust_domain == trust_domain
                && identity.device_state_hash == key.user_device_state_hash
        });
        verified.find_map(bundle_fingerprint)
    }

    /// Whether this device proved by itself that the user has this identity: it is
    /// their own account, or an identity link named it. What the server says of a user,
    /// or another member, is no such proof.
    pub(crate) fn has_proved(&self, user_id: &str, identity_bundle_fingerprint: &str) -> bool {
        match &self.identities {
            Identities::Verified(identities) => identities.iter().any(|identity| {
                identity.user_id == user_id
                    && identity.provenance >= IdentityPinProvenance::Link
                    && bundle_fingerprint(identity).as_deref() == Some(identity_bundle_fingerprint)
            }),
            Identities::NotLoaded => false,
            #[cfg(test)]
            Identities::Unchecked => true,
        }
    }

    /// Adds an identity that this process registered or signed in with itself, so
    /// that its devices need no other proof.
    pub(crate) fn remember_identity(&mut self, identity: VerifiedUserIdentity) {
        if let Identities::Verified(identities) = &mut self.identities {
            identities.push(identity);
        }
    }

    /// A device that has verified these identities, and nothing else.
    #[cfg(test)]
    #[must_use]
    pub(crate) const fn knowing(identities: Vec<VerifiedUserIdentity>) -> Self {
        Self::empty(Identities::Verified(identities))
    }

    /// These checkpoints, without a check of the members' identities.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn trusting_any_identity(mut self) -> Self {
        self.identities = Identities::Unchecked;
        self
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

    /// Whether the state with `state_hash` is the recorded one of the group, or none is.
    pub(crate) fn is_at(&self, group_id: &str, state_hash: Option<&str>) -> bool {
        let recorded = self.principals.get(&principal_key("group", group_id));
        recorded.is_none_or(|(_, hash)| Some(hash.as_str()) == state_hash)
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

/// What a policy's signed `projection` names as each member's identity, by user ID.
pub(crate) fn extract_member_identities(projection: Option<&Value>) -> StringMap<String> {
    let members = projection.and_then(Value::as_array).into_iter().flatten();
    let named = members.filter_map(|member| {
        let text = |field: &str| member.get(field)?.as_str().map(str::to_owned);
        Some((text("userId")?, text("identityBundleFingerprint")?))
    });
    StringMap::from_pairs(named)
}

/// The refusal of a user whose keys differ from the ones their signed entry names.
pub(crate) fn another_identity(user_id: &str) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::HashMismatch,
        format!(
            "the keys held for user {user_id} are not the ones that the signed policy names, \
             so nothing was changed and no key was renewed"
        ),
    ))
}

fn bundle_fingerprint(identity: &VerifiedUserIdentity) -> Option<String> {
    Some(user_identity_bundle_fingerprint(
        &identity.identity_trust_domain,
        &identity.user_id,
        &decode_canonical_base64(&identity.signing_public_key)?,
        &decode_canonical_base64(&identity.encapsulation_public_key)?,
    ))
}

fn principal_key(principal_type: &str, principal_id: &str) -> String {
    format!("{principal_type}:{principal_id}")
}

#[cfg(test)]
#[path = "recipient_checkpoints_tests.rs"]
mod recipient_checkpoints_tests;
