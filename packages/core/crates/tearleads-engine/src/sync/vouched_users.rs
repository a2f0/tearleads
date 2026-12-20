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

use super::document_stale_heal_support::req_field;
use super::executor_chains::TrustedUserChainHistory;
use super::group_owners::check_stored_group_owners;
use super::mutations::GroupPrincipalPolicyRef;
use super::mutations::projection_signers::list_in;
use super::mutations::projection_verify::signers_of_container_projection;
use super::named_identity::have_had;
use super::recipient_checkpoints::Recipient;
use super::root_founders::{Founders, check_organization};
use super::step_projection::ProjectionTarget;
use super::step_projection_checkpoints::{
    accept_extra_projections, collect_container_projection_links, collect_manifest_links,
    enforce_and_advance_projection_checkpoints, enforce_container_projection_checkpoint,
    manifest_descends_from_checkpoint,
};
use super::step_projection_codec::verify_served;
use super::{SyncError, WriterKeyMap};

/// The IDs of users whom something that this device has accepted vouches for.
#[must_use]
#[derive(Default)]
pub(super) struct VouchedUsers(BTreeSet<String>);

impl VouchedUsers {
    pub(super) fn contains(&self, user_id: &str) -> bool {
        self.0.contains(user_id)
    }

    pub(super) fn extend(&mut self, others: Self) {
        self.0.extend(others.0);
    }

    /// The one exception: the signers of a group's policy are stored before it is verified.
    pub(super) fn signers_of_unverified_policy(user_ids: &[String]) -> Self {
        Self(user_ids.iter().cloned().collect())
    }
}

/// Accepts a container as [`super::step_projection_checkpoints::accept_container_projection`]
/// does. It vouches for the users whose signatures that took.
pub(super) fn accept_signed_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    founders: &Founders,
    projection: &Value,
    signer_public_keys: &WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<VouchedUsers, SyncError> {
    let signers = signers_of_container_projection(projection, signer_public_keys, group_policies)?;
    check_stored_group_owners(storage, projection, group_policies)?;
    check_organization(storage, founders, projection)?;
    enforce_container_projection_checkpoint(storage, projection, now_iso)?;
    Ok(VouchedUsers(signers))
}

/// Accepts the verified `projection` and those of `extras` that this device has not seen in a
/// newer state. Returns these extras. All of them vouch for the users whose signatures they
/// took, except for a document with a folder that conflicts with what this device knows.
///
/// # Errors
/// Returns [`SyncError`] if this device has verified a newer state or another history of
/// `projection`.
pub(super) fn accept_served<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &ProjectionTarget,
    projection: &Value,
    extras: Vec<(String, Value)>,
    signers: &WriterKeyMap,
    groups: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<(Vec<(String, Value)>, VouchedUsers), SyncError> {
    enforce_and_advance_projection_checkpoints(storage, target, projection, now_iso)?;
    let extras = accept_extra_projections(storage, extras, now_iso)?;
    let along = extras.iter().map(|(_, extra)| (true, extra));
    let mut took = BTreeSet::new();
    for (is_extra, accepted) in std::iter::once((false, projection)).chain(along) {
        if public_folders_follow(storage, accepted)? {
            took.extend(verify_served(target, is_extra, accepted, signers, groups)?);
        }
    }
    Ok((extras, VouchedUsers(took)))
}

/// Whether the folders that a document comes with only in public, because this device cannot
/// open them, come after the state that it has verified of them, if it has. Accepting the
/// document compares only the folders that the device can open.
fn public_folders_follow<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
) -> Result<bool, SyncError> {
    let public = list_in(projection, "linkedContainerPublicPaths");
    if public.is_empty() {
        return Ok(true);
    }
    let mut links = StringMap::new();
    let earlier = list_in(projection, "documentContainerManifestHistory");
    collect_manifest_links(earlier, &mut links);
    for folder in list_in(projection, "authorizingContainerPaths") {
        collect_container_projection_links(folder, &mut links);
    }
    for folder in public {
        collect_manifest_links(list_in(folder, "path"), &mut links);
    }
    for folder in public.iter().flat_map(|folder| list_in(folder, "path")) {
        let hash = req_field(folder, "manifestHash", "public folder")?;
        let state = folder
            .get("state")
            .ok_or_else(|| SyncError::protocol("public folder missing state"))?;
        let organization_id = req_field(state, "organizationId", "public folder state")?;
        let id = req_field(state, "containerId", "public folder state")?;
        let known = get_access_manifest_checkpoint(storage, "container", organization_id, id)?;
        if known.is_some_and(|known| !manifest_descends_from_checkpoint(hash, &known, &links)) {
            return Ok(false);
        }
    }
    Ok(true)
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
