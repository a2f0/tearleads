//! The groups that [`super::shared_org_rotation`] gives no new key, and why.

use std::sync::Arc;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::get_principal_policy_checkpoint;
use tearleads_client::repos::org_read_model::load_org_groups;
use tearleads_core::canonical::{StringMap, StringSet};

use super::member_key_look::{UnfinishedKeyLook, WrappedMember};
use super::personal_org_rotation::PersonalOrgRotationEffects;
use super::personal_org_rotation_trust::{ResolvedRotationTrust, find_group_head_hash};
use super::policy_types::OrganizationAuthorityDescriptor;
use super::shared_org_rotation::{
    KeyLookState, ROTATION_OPERATION, RotationRun, SharedOrgRotationOutcome, has_outdated_member,
};
use super::shared_org_rotation_direct::DirectFolder;
use super::shared_org_rotation_policies::LoadOrganizationError;
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::sync::step_projection_checkpoints::{
    keying_incident_code, record_keying_security_incident,
};
use crate::sync::{
    SyncError, check_stored_group_owners, collect_projection_group_refs, f64_to_u64,
};

/// What keeps its key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyHolder {
    /// A group, by its id.
    Group(String),
    /// A folder that is shared with a user by name, by its id.
    Folder(String),
}

/// A group or folder that keeps its key, although a member's key may have changed.
#[derive(Debug, Clone)]
pub struct KeyRefusal {
    /// The group or folder.
    pub holder: KeyHolder,
    /// The member whose keys were refused, if the error is about one.
    pub user_id: Option<String>,
    /// What was wrong.
    pub error: Arc<SyncError>,
}

impl KeyRefusal {
    /// The group that keeps its key, if it is one.
    #[must_use]
    pub const fn group_id(&self) -> Option<&str> {
        match &self.holder {
            KeyHolder::Group(id) => Some(id.as_str()),
            KeyHolder::Folder(_) => None,
        }
    }

    /// The folder that keeps its key, if it is one.
    #[must_use]
    pub const fn folder_id(&self) -> Option<&str> {
        match &self.holder {
            KeyHolder::Group(_) => None,
            KeyHolder::Folder(id) => Some(id.as_str()),
        }
    }
}

/// The refusals as the client gets them. Each has either a `groupId` or a
/// `containerId`.
#[must_use]
pub fn encode_key_refusals(refusals: &[KeyRefusal]) -> Vec<Value> {
    refusals
        .iter()
        .map(|refusal| {
            crate::json_obj! {
                "groupId": refusal.group_id(),
                "containerId": refusal.folder_id(),
                "userId": &refusal.user_id,
                "reason": refusal.error.to_string(),
            }
        })
        .collect()
}

/// Whether the failure says nothing about what was read or sent.
pub(super) fn is_temporary(err: &SyncError) -> bool {
    #[cfg(feature = "billing")]
    if matches!(err, SyncError::PaymentRequired { .. }) {
        return true;
    }
    if matches!(err, SyncError::Repo(RepoError::FalseGroupPolicy { .. })) {
        return false;
    }
    err.is_transient_failure()
        || err.is_unreadable_answer()
        || matches!(
            err,
            SyncError::Port(_)
                | SyncError::Repo(_)
                | SyncError::TwoFactorRequired { .. }
                | SyncError::AccountSuspended(_)
                | SyncError::SessionActorChanged { .. }
                | SyncError::HttpStatus {
                    status: 401 | 402 | 409 | 429,
                    ..
                }
        )
}

/// Records any keying incident when the organization or `Admins` policy could
/// not be verified and turns the failure into a refusal outcome so the look
/// backs off and surfaces the refusal instead of retrying on transient cadence.
pub(super) fn refuse_org_outcome<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: &str,
    err: LoadOrganizationError,
    now_iso: &str,
    rotated_group_ids: Vec<String>,
    effects: PersonalOrgRotationEffects,
) -> SharedOrgRotationOutcome {
    record_keying_security_incident(
        storage,
        Some(api_origin),
        ROTATION_OPERATION,
        "principal",
        err.admin_group_id.as_deref().or(Some(organization_id)),
        Some(organization_id),
        &err.error,
        now_iso,
    );
    let group_id = err
        .admin_group_id
        .or_else(|| {
            load_org_groups(storage, organization_id)
                .ok()?
                .into_iter()
                .find(|group| group.is_builtin && group.name == "Admins")
                .map(|group| group.group_id)
        })
        .unwrap_or_else(|| organization_id.to_owned());
    let refusal = KeyRefusal {
        holder: KeyHolder::Group(group_id),
        user_id: None,
        error: Arc::new(err.error),
    };
    SharedOrgRotationOutcome {
        rotated_group_ids,
        renewed_folder_ids: Vec::new(),
        state: KeyLookState::Refused(vec![refusal]),
        refused_now: true,
        effects,
    }
}

/// Closes one run of a look and summarizes its outcome.
pub(super) fn finish_look_outcome(
    look: &mut UnfinishedKeyLook,
    trust: &ResolvedRotationTrust,
    descriptor: &OrganizationAuthorityDescriptor,
    more_to_rotate: bool,
    rotated_group_ids: Vec<String>,
    renewed_folder_ids: Vec<String>,
    effects: PersonalOrgRotationEffects,
) -> SharedOrgRotationOutcome {
    let refused_now = look.end_run();
    let state = if more_to_rotate {
        KeyLookState::Unfinished
    } else {
        let refusals = list_refusals(look, trust, descriptor);
        look.finish(!refusals.is_empty());
        if refusals.is_empty() {
            KeyLookState::Finished
        } else {
            KeyLookState::Refused(refusals)
        }
    };
    SharedOrgRotationOutcome {
        rotated_group_ids,
        renewed_folder_ids,
        state,
        refused_now,
        effects,
    }
}

/// Leaves out the group in the state `state_hash`, so that the others go on.
pub(super) fn refuse_group<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    look: &mut UnfinishedKeyLook,
    run: &RotationRun<'_>,
    group: (&str, &str),
    err: SyncError,
) {
    let (group_id, state_hash) = group;
    record_keying_security_incident(
        storage,
        Some(api_origin),
        ROTATION_OPERATION,
        "principal",
        Some(group_id),
        Some(run.organization_id),
        &err,
        run.now_iso,
    );
    let user_id = named_member(look, state_hash, &err);
    let refusal = KeyRefusal {
        holder: KeyHolder::Group(group_id.to_owned()),
        user_id,
        error: Arc::new(err),
    };
    look.refuse_group(state_hash, refusal);
}

/// Leaves out a folder that is shared with a user by name, so that the others go on.
pub(super) fn refuse_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    look: &mut UnfinishedKeyLook,
    run: &RotationRun<'_>,
    folder_id: &str,
    user_id: Option<String>,
    err: SyncError,
) {
    record_keying_security_incident(
        storage,
        Some(api_origin),
        ROTATION_OPERATION,
        "container",
        Some(folder_id),
        Some(run.organization_id),
        &err,
        run.now_iso,
    );
    let refusal = KeyRefusal {
        holder: KeyHolder::Folder(folder_id.to_owned()),
        user_id,
        error: Arc::new(err),
    };
    look.refuse_folder(folder_id, refusal);
}

/// Why a rotation cannot accept `folder`. A signer who has access only through a
/// group that this look could not read looks like one without access. That is no
/// incident if the folder, or one above it in its path, grants write or admin
/// access to such a group. It stays an incident if any group referenced on the
/// projection fails ownership verification or belongs to another organization.
///
/// The folder failed its check, so the server may have made up the grants. That
/// decides only whether an incident is recorded: the folder is refused either
/// way, and the group keeps its key.
pub(crate) fn explain_refused_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    err: SyncError,
    folder: &Value,
    organization_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    unread_groups: &StringSet,
) -> SyncError {
    if keying_incident_code(&err) != Some("unauthorized") {
        return err;
    }
    if check_stored_group_owners(storage, folder, group_policies).is_err() {
        return err;
    }
    let mut group_refs = Vec::new();
    collect_projection_group_refs(folder, &mut group_refs);
    if group_refs
        .iter()
        .any(|target| target.organization_id != organization_id)
    {
        return err;
    }
    for group_id in direct_group_grants(folder).filter_map(|grant| grant.get("subjectId")?.as_str())
    {
        let Ok(known) = get_principal_policy_checkpoint(storage, "group", group_id) else {
            return err;
        };
        if known.is_some_and(|known| known.organization_id != organization_id) {
            return err;
        }
    }
    let unread = named_groups(folder).find(|group_id| unread_groups.contains(group_id));
    match unread {
        Some(group_id) => SyncError::Protocol(format!(
            "a folder cannot be checked without the group {group_id}, which could not be read: {err}"
        )),
        None => err,
    }
}

/// Why a change failed that also gives folders above or below a new key. As in
/// [`explain_refused_folder`], a signer who has access only through a group that this look
/// could not read is no incident. It is not known here which folder it was, so any such
/// group counts. The folder keeps its key either way.
pub(super) fn explain_refused_change(err: SyncError, unread_groups: &StringSet) -> SyncError {
    match unread_groups.iter().next() {
        Some(group_id) if keying_incident_code(&err) == Some("unauthorized") => {
            SyncError::Protocol(format!(
                "the folders that get new keys together cannot be checked without the group {group_id}, which could not be read: {err}"
            ))
        }
        _ => err,
    }
}

/// Every group grant on `folder` or on a folder above it.
fn direct_group_grants(folder: &Value) -> impl Iterator<Item = &Value> {
    let path = folder.get("path").and_then(Value::as_array);
    path.into_iter()
        .flatten()
        .filter_map(|above| above.pointer("/state/directGrants")?.as_array())
        .flatten()
        .filter(|grant| grant.get("subjectType").and_then(Value::as_str) == Some("group"))
}

/// The groups that have write or admin access to `folder` or to a folder above
/// it. A path or grants that cannot be read name none.
fn named_groups(folder: &Value) -> impl Iterator<Item = &str> {
    direct_group_grants(folder)
        .filter(|grant| {
            matches!(
                grant.get("accessLevel").and_then(Value::as_str),
                Some("write" | "admin")
            )
        })
        .filter_map(|grant| grant.get("subjectId")?.as_str())
}

/// The member of the refused group that a member-key error names. Folder,
/// container, and HTTP failures are never attributed to a member's keys.
fn named_member(look: &UnfinishedKeyLook, state_hash: &str, err: &SyncError) -> Option<String> {
    let text = match err {
        SyncError::Protocol(msg) => {
            if msg.starts_with("a folder cannot be checked without the group ") {
                return None;
            }
            msg.as_str()
        }
        SyncError::Keying(_) => {
            return named_member_in_text(look, state_hash, &err.to_string());
        }
        _ => return None,
    };
    named_member_in_text(look, state_hash, text)
}

fn named_member_in_text(look: &UnfinishedKeyLook, state_hash: &str, text: &str) -> Option<String> {
    if !text.contains("member ") && !text.contains("identity") && !text.contains("recipient") {
        return None;
    }
    for wrap in look.wraps_of(state_hash).unwrap_or_default() {
        if text.contains(&wrap.user_id) {
            return Some(wrap.user_id.clone());
        }
    }
    None
}

/// Whether the group may be wrapped for a key that a member has replaced. Nobody
/// knows that for a refused member whose chain could not be read.
fn may_be_outdated(
    look: &UnfinishedKeyLook,
    trust: &ResolvedRotationTrust,
    wraps: &[WrappedMember],
) -> bool {
    let is_known_to_be_current = |wrap: &WrappedMember| {
        look.chain_of(&wrap.user_id).is_some_and(|chain| {
            f64_to_u64(chain.synced.chain.head_key_epoch).is_ok_and(|current| {
                current < wrap.user_key_epoch
                    || (current == wrap.user_key_epoch
                        && chain.synced.chain.head_user_encryption_key_fingerprint
                            == wrap.member_key_fingerprint)
            })
        })
    };
    has_outdated_member(wraps, trust)
        || wraps
            .iter()
            .any(|wrap| look.refused.contains_key(&wrap.user_id) && !is_known_to_be_current(wrap))
}

/// Every group and folder that keeps an old key because of a refusal. An administrator whose
/// keys were refused stops all outdated groups, see
/// [`super::shared_org_rotation`].
pub(super) fn list_refusals(
    look: &UnfinishedKeyLook,
    trust: &ResolvedRotationTrust,
    descriptor: &OrganizationAuthorityDescriptor,
) -> Vec<KeyRefusal> {
    let admins = find_group_head_hash(descriptor, &descriptor.admin_group_id)
        .and_then(|state_hash| look.wraps_of(state_hash))
        .unwrap_or_default();
    let mut refusals = Vec::new();
    for head in &descriptor.group_heads {
        if let Some(refusal) = look.refused_groups.get(&head.state_hash) {
            refusals.push(refusal.clone());
            continue;
        }
        let wraps = look.wraps_of(&head.state_hash).unwrap_or_default();
        if !may_be_outdated(look, trust, wraps) {
            continue;
        }
        let mut named = StringSet::new();
        for wrap in wraps.iter().chain(admins) {
            if let Some(error) = look.refused.get(&wrap.user_id)
                && named.insert(wrap.user_id.clone())
            {
                refusals.push(KeyRefusal {
                    holder: KeyHolder::Group(head.principal_id.clone()),
                    user_id: Some(wrap.user_id.clone()),
                    error: Arc::clone(error),
                });
            }
        }
    }
    for folder in look.direct_folders.values() {
        if let DirectFolder::Refused(refusal) = folder {
            refusals.push(refusal.clone());
        }
    }
    refusals
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unread_group_folder_refusal_never_blames_a_member() {
        const USER: &str = "11111111-1111-4111-8111-111111111111";
        let mut look = UnfinishedKeyLook::default();
        let wraps: Arc<[WrappedMember]> = Arc::from([WrappedMember {
            user_id: USER.to_owned(),
            user_key_epoch: 1,
            member_key_fingerprint: "fp".to_owned(),
        }]);
        let _ = look.groups.insert("state-1".to_owned(), wraps);

        let folder_err = SyncError::Protocol(format!(
            "a folder cannot be checked without the group grp-1, which could not be read: recipient {USER} unauthorized"
        ));
        assert_eq!(named_member(&look, "state-1", &folder_err), None);

        let member_err =
            SyncError::Protocol(format!("missing trusted identity pin for member {USER}"));
        assert_eq!(
            named_member(&look, "state-1", &member_err).as_deref(),
            Some(USER)
        );
    }
}
