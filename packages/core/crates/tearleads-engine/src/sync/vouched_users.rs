//! Whom this device may store for good.
//!
//! The server says who people are, and it can make them up. An identity that is stored is
//! never replaced, so it is stored only once something that this device has accepted vouches
//! for it. [`VouchedUsers`] stands for that. Only this module can make one, so code that
//! stores somebody before the check does not compile.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_core::canonical::{StringMap, collect_btree_set};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::executor_chains::TrustedUserChainHistory;
use super::group_owners::check_stored_group_owners;
use super::held_people::HeldPeople;
use super::mutations::GroupPrincipalPolicyRef;
use super::mutations::projection_signers::Signatures;
use super::named_identity::have_had;
use super::recipient_checkpoints::Recipient;
use super::step_projection::ProjectionTarget;
use super::step_projection_checkpoints::{
    accept_extra_projections, enforce_and_advance_projection_checkpoints,
    enforce_container_projection_checkpoint,
};
use super::step_projection_codec::is_served_document;
use super::{SyncError, WriterKeyMap};

/// What the server sent along without being asked for it, by ID.
type Extras = Vec<(String, Value)>;

/// The IDs of users whom something that this device has accepted vouches for.
#[must_use]
pub(super) struct VouchedUsers(BTreeSet<String>);

impl VouchedUsers {
    pub(super) fn contains(&self, user_id: &str) -> bool {
        self.0.contains(user_id)
    }

    /// Those of `held` whose signatures are among `signatures`.
    ///
    /// Whoever may sign a folder was named before in a state that somebody else signed:
    /// with the state of their devices if it is shared with them, or with the fingerprint
    /// of their identity in a group that it is shared with. Everything that others say of
    /// them has to fit, and what they say of themselves does not count. This holds for each
    /// signer back to the first state, so nobody whom the server made up can vouch for the
    /// next one.
    ///
    /// Nobody can have named whoever made a root folder. They are accepted as they are,
    /// unless somebody says otherwise later.
    ///
    /// # Errors
    /// Returns [`SyncError::Keying`] if nobody names one of them, or names somebody else.
    pub(super) fn compared(
        signatures: &[Signatures],
        held: &HeldPeople,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let signers = collect_btree_set(signatures.iter().flat_map(Signatures::signers));
        let mut vouched = BTreeSet::new();
        for person in held.iter().filter(|it| signers.contains(it.user_id())) {
            let user_id = person.user_id();
            let named = signatures.iter();
            let named = Vec::from_iter(named.flat_map(|it| it.named_by_others(user_id, groups)));
            let is_expected =
                !named.is_empty() || signatures.iter().any(|it| it.made_a_root(user_id));
            if !is_expected || !named.into_iter().all(|it| person.matches(it)) {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    format!(
                        "the identity served for user {user_id} is not the one that folders name"
                    ),
                )));
            }
            let _ = vouched.insert(user_id.to_owned());
        }
        Ok(Self(vouched))
    }

    /// The one exception: the signers of a group's policy are stored before it is verified.
    pub(super) fn signers_of_unverified_policy(user_ids: &[String]) -> Self {
        Self(user_ids.iter().cloned().collect())
    }
}

/// Accepts a container as [`super::step_projection_checkpoints::accept_container_projection`]
/// does. Returns the signatures that it rests on.
pub(super) fn accept_signed_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    signer_public_keys: &WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<Signatures, SyncError> {
    let signatures = Signatures::of_container(projection, signer_public_keys, group_policies)?;
    check_stored_group_owners(storage, projection, group_policies)?;
    enforce_container_projection_checkpoint(storage, projection, now_iso)?;
    Ok(signatures)
}

/// Accepts the verified `projection` and those of `extras` that this device has not seen in a
/// newer state. Returns these extras, and the signatures that all of them rest on.
///
/// # Errors
/// Returns [`SyncError`] if this device has verified a newer state or another history of
/// `projection`, or of a folder that one of them comes with only in public.
pub(super) fn accept_served<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &ProjectionTarget,
    projection: &Value,
    extras: Extras,
    signers: &WriterKeyMap,
    groups: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<(Extras, Vec<Signatures>), SyncError> {
    enforce_and_advance_projection_checkpoints(storage, target, projection, now_iso)?;
    let extras = accept_extra_projections(storage, extras, now_iso)?;
    let along = extras.iter().map(|(_, extra)| (true, extra));
    let mut signatures = Vec::new();
    for (is_extra, accepted) in std::iter::once((false, projection)).chain(along) {
        let of_this = if is_served_document(target, is_extra, accepted) {
            Signatures::of_document(accepted, signers, groups)?
        } else {
            Signatures::of_container(accepted, signers, groups)?
        };
        check_public_folders(storage, &of_this)?;
        signatures.push(of_this);
    }
    Ok((extras, signatures))
}

/// Compares the folders that a document comes with only in public, because this device cannot
/// open them, with the states that it has verified of them. Accepting the document compares
/// only the folders that the device can open.
fn check_public_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    signatures: &Signatures,
) -> Result<(), SyncError> {
    for (organization_id, id, present) in signatures.public_folders() {
        let known = get_access_manifest_checkpoint(storage, "container", organization_id, id)?;
        if known.is_some_and(|known| !signatures.has_had(present, &known.manifest_hash)) {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Rollback,
                "a public folder does not come after the state that this device has verified",
            )));
        }
    }
    Ok(())
}

/// Compares the devices of `user_id` with `named_states`, the ones that folders name. The
/// folders vouch for them if they match. The caller has accepted the folders that name them:
/// the type cannot show that.
///
/// # Errors
/// Returns [`SyncError::Keying`] if the devices of `user_id` in `histories` have not had
/// every state that folders name, and [`SyncError::RecipientBehind`] if there are none.
pub(super) fn check_named_devices(
    histories: &StringMap<TrustedUserChainHistory>,
    user_id: &str,
    named_states: &[String],
) -> Result<VouchedUsers, SyncError> {
    if have_had(histories, user_id, named_states) {
        return Ok(VouchedUsers(BTreeSet::from([user_id.to_owned()])));
    }
    if !histories.contains_key(user_id) {
        return Err(SyncError::RecipientBehind(Recipient::User(
            user_id.to_owned(),
        )));
    }
    Err(SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::HashMismatch,
        format!(
            "the devices served for user {user_id} are not the ones that a folder is shared with"
        ),
    )))
}
