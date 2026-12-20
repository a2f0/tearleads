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
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::executor_chains::TrustedUserChainHistory;
use super::group_owners::check_stored_group_owners;
use super::held_people::HeldPeople;
use super::mutations::GroupPrincipalPolicyRef;
use super::mutations::projection_signers::Signatures;
use super::named_identity::have_had;
use super::recipient_checkpoints::Recipient;
use super::remote_reset::run_sync_savepoint;
use super::root_founders::{Founders, check_organization};
use super::step_http::StepHttpEnv;
use super::step_projection::{
    ProjectionTarget, is_checkpoint_conflict, record_projection_incident,
};
use super::step_projection_checkpoints::{
    accept_extra_projection, advance_document_manifest_checkpoint,
    enforce_and_advance_projection_checkpoints, enforce_container_projection_checkpoint,
};
use super::step_projection_codec::{VerifiedServedBatch, is_served_document};
use super::{SyncError, WriterKeyMap};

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
    /// next one. Each of `signatures` has to name its own signers: the server chooses what
    /// comes together, so one folder says nothing for or against another.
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
        let mut vouched = BTreeSet::new();
        for signed in signatures {
            vouched.extend(Self::compared_one(signed, held, groups)?.0);
        }
        Ok(Self(vouched))
    }

    pub(super) fn compared_one(
        signed: &Signatures,
        held: &HeldPeople,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let mut vouched = BTreeSet::new();
        if held.is_empty() {
            return Ok(Self(vouched));
        }
        let signers = signed.signers();
        for person in held.iter().filter(|it| signers.contains(it.user_id())) {
            let user_id = person.user_id();
            let named = signed.named_by_others(user_id, groups);
            let is_expected = !named.is_empty() || signed.made_a_root(user_id);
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
}

/// Accepts a container as [`super::step_projection_checkpoints::accept_container_projection`]
/// does. Returns the signatures that it rests on.
pub(super) fn accept_signed_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    founders: &Founders,
    projection: &Value,
    signer_public_keys: &WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<Signatures, SyncError> {
    let signatures = Signatures::of_container(projection, signer_public_keys, group_policies)?;
    check_stored_group_owners(storage, projection, group_policies)?;
    check_organization(storage, founders, projection)?;
    enforce_container_projection_checkpoint(storage, projection, now_iso)?;
    Ok(signatures)
}

/// Accepts a verified document projection and advances checkpoints only for the
/// document and the folders that it rests on, refusing rolled-back or
/// equivocating public folders.
pub(super) fn accept_signed_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    founders: &Founders,
    projection: &Value,
    signer_public_keys: &WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<(), SyncError> {
    let signatures = Signatures::of_document(projection, signer_public_keys, group_policies)?;
    check_stored_group_owners(storage, projection, group_policies)?;
    check_organization(storage, founders, projection)?;
    check_public_folders(storage, &signatures)?;
    advance_document_manifest_checkpoint(storage, projection, Some(&signatures), now_iso)
}

/// Outcome of accepting a verified primary projection and its batch extras.
pub(super) struct AcceptedServed {
    pub(super) extras: Vec<(String, Value)>,
    pub(super) group_refs: BTreeSet<(String, String)>,
    pub(super) vouched: VouchedUsers,
}

/// Accepts the verified `projection` and those of `verified.extras` that hold up.
/// Returns accepted extras, the `(organization_id, group_id)` pairs referenced by
/// accepted signatures, and vouched newcomers from `held`.
///
/// Each one is judged as if it had been read alone, so neither the others nor their order
/// matter. An extra that does not hold up is left out and read alone later. If it is only
/// older than what this device has verified, that read decides whether the server is at
/// fault. Otherwise an incident is recorded here.
///
/// # Errors
/// Returns [`SyncError`] if this device has verified a newer state or another history of
/// `projection`, or of a folder that it comes with only in public, or if one of its signers is
/// somebody else than others say.
pub(super) fn accept_served<S: StoragePort + ?Sized>(
    storage: &mut S,
    env: &StepHttpEnv<'_>,
    target: &ProjectionTarget,
    projection: &Value,
    verified: VerifiedServedBatch,
    held: &HeldPeople,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<AcceptedServed, SyncError> {
    let VerifiedServedBatch { primary, extras } = verified;
    enforce_and_advance_projection_checkpoints(
        storage,
        target,
        projection,
        Some(&primary),
        env.now_iso,
    )?;
    check_public_folders(storage, &primary)?;
    let mut vouched = VouchedUsers::compared_one(&primary, held, groups)?;
    let mut group_refs: BTreeSet<(String, String)> = primary
        .group_refs()
        .map(|(org, pid)| (org.to_owned(), pid.to_owned()))
        .collect();
    let mut accepted = Vec::new();
    for (id, extra, signatures) in extras {
        let compared = run_sync_savepoint(storage, "accept_extra", |tx| {
            accept_extra_projection(tx, &extra, Some(&signatures), env.now_iso)?;
            check_public_folders(tx, &signatures)?;
            VouchedUsers::compared_one(&signatures, held, groups)
        });
        match compared {
            Ok(more) => {
                vouched.0.extend(more.0);
                group_refs.extend(
                    signatures
                        .group_refs()
                        .map(|(org, pid)| (org.to_owned(), pid.to_owned())),
                );
                accepted.push((id, extra));
            }
            Err(err) if is_checkpoint_conflict(&err) => {}
            Err(err @ SyncError::Keying(_)) => {
                let of_this = if is_served_document(target, true, &extra) {
                    ProjectionTarget::Document(id)
                } else {
                    ProjectionTarget::Container(id)
                };
                record_projection_incident(storage, &of_this, env.api_origin, &err, env.now_iso);
            }
            Err(err) => return Err(err),
        }
    }
    Ok(AcceptedServed {
        extras: accepted,
        group_refs,
        vouched,
    })
}

/// Compares the folders that a document comes with only in public, because this device cannot
/// open them, with the states that it has verified of them. Accepting the document compares
/// only the folders that the device can open.
fn check_public_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    signatures: &Signatures,
) -> Result<(), SyncError> {
    for (organization_id, id, present, epoch) in signatures.public_folders() {
        let Some(known) =
            get_access_manifest_checkpoint(storage, "container", organization_id, id)?
        else {
            continue;
        };
        if !signatures.has_had(present, &known.manifest_hash) {
            let (code, message) = if epoch < known.epoch {
                (
                    KeyingVerificationCode::Rollback,
                    "a public folder is older than the state that this device has verified",
                )
            } else {
                (
                    KeyingVerificationCode::Equivocation,
                    "a public folder conflicts with the state that this device has verified",
                )
            };
            return Err(SyncError::Keying(KeyingRefusal::verification(
                code, message,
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
