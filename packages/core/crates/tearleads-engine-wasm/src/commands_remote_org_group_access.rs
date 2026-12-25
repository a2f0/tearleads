//! A group, before its policy is changed: whether the user means this one, and whether there
//! is anything to change.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::group_change_reads::GroupNow;
use tearleads_engine::admin::group_choice::is_chosen_group;
use tearleads_engine::admin::group_commit::GroupCommitChange;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_mutations::PrincipalGrantEntry;
use tearleads_engine::sync::current_folder::access_by_name;
use tearleads_engine::sync::mutations::{CallerUnwrapKeys, UserEncryptionTarget};
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::{SyncError, WriterKeyMap};

use crate::commands_remote_containers::share::share_with_group;
use crate::commands_remote_containers::{HostMutationPorts, merge_caller_keys};
use crate::commands_remote_containers_parse::{ContainerMutationOp, ContainerMutationSpec};
use crate::commands_remote_containers_rotate::already_so;
use crate::commands_remote_org_admission::refuse_unless_vouched_for;
use crate::commands_remote_org_group_keys::{open_container_keys, warm_executor_group};
use crate::commands_remote_org_groups_parse::{GroupCommitSpec, RequestedGroupChange};
use crate::commands_sync_creds::SyncAuthorInputCore;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort};
use crate::sync_effects::StepHttpPort;

type Answer = (Value, Vec<&'static str>);

/// How a security incident names the change that adds a person to a group.
const ADD_USER: &str = "organization.group.add_user";

fn is_in(group: &GroupNow, user_id: &String) -> bool {
    group.summary.member_user_ids.contains(user_id)
}

/// The answer to a change that would let somebody into the group for whom nobody vouches.
/// Whoever is in it already gets nothing by the change, and the user knows who they are.
///
/// # Errors
/// Returns [`SyncError`] if the members of the organization could not be read.
pub(super) fn refuse_unknown_newcomer<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &GroupCommitSpec,
    group: &GroupNow,
    now_iso: &str,
) -> Result<Option<Answer>, SyncError> {
    let RequestedGroupChange::AddUser { user_id } = &spec.change else {
        return Ok(None);
    };
    if *user_id == spec.scope.user_id || is_in(group, user_id) {
        return Ok(None);
    }
    let person = (spec.scope.organization_id.as_str(), user_id.as_str());
    refuse_unless_vouched_for(storage, client, person, ADD_USER, now_iso)
}

/// Adds a person under the identity that this device has verified, with the devices whose
/// key opens the group for them. If this device knows newer ones, those have to be read.
pub(super) fn joining<S: StoragePort + ?Sized>(
    storage: &mut S,
    spec: &GroupCommitSpec,
    user_id: &str,
    user_targets: &StringMap<UserEncryptionTarget>,
) -> Result<GroupCommitChange, SyncError> {
    let trust_domain = &spec.scope.identity_trust_domain;
    let known = RecipientCheckpoints::load_with_identities(storage)?;
    let key = user_targets.get(user_id);
    if let Some(key) = key {
        known.check_target(key)?;
    }
    let identity = key.and_then(|key| known.identity_behind(key, trust_domain));
    Ok(GroupCommitChange::AddUser {
        user_id: user_id.to_owned(),
        identity_bundle_fingerprint: identity.ok_or_else(|| {
            SyncError::Protocol(format!(
                "this device has not verified the devices of user {user_id}"
            ))
        })?,
    })
}

/// The answer to a change that signs no new policy of the group: the user means another
/// group, there is nothing to change, or only the folder has to name the group.
pub(super) fn answer_without_commit<H: EngineHostCallbacks>(
    ports: &mut HostMutationPorts<'_, '_, '_, '_, H>,
    spec: &GroupCommitSpec,
    group: &GroupNow,
    now_iso: &str,
) -> Result<Option<Answer>, SyncError> {
    match &spec.change {
        RequestedGroupChange::Edit(GroupCommitChange::RevokeGrant { container_id })
            if !group.grants.contains_key(container_id) =>
        {
            // A folder can name a group whose policy does not list it any more.
            let folder = ports.current_folder(container_id, now_iso)?;
            let access = access_by_name(&folder, "group", &spec.group_id);
            Ok(access.is_none().then(already_so))
        }
        RequestedGroupChange::AddUser { user_id } => {
            if !is_the_chosen_one(ports, spec, group)? {
                let about = (ADD_USER, "principal", &spec.group_id);
                return Ok(Some(refuse_other_name(ports, spec, about, now_iso)));
            }
            Ok(is_in(group, user_id).then(already_so))
        }
        RequestedGroupChange::Edit(GroupCommitChange::RemoveUser { user_id }) => {
            if !is_the_chosen_one(ports, spec, group)? {
                let about = (
                    "organization.group.remove_user",
                    "principal",
                    &spec.group_id,
                );
                return Ok(Some(refuse_other_name(ports, spec, about, now_iso)));
            }
            Ok((!is_in(group, user_id)).then(already_so))
        }
        RequestedGroupChange::Edit(GroupCommitChange::SetGrant(grant)) => {
            if !is_the_chosen_one(ports, spec, group)? {
                let about = ("container.share.group", "container", &grant.container_id);
                return Ok(Some(refuse_other_name(ports, spec, about, now_iso)));
            }
            if group.grants.get(&grant.container_id) != Some(&grant.access_level) {
                return Ok(None);
            }
            share_listed_folder(ports, spec, group, grant, now_iso).map(Some)
        }
        _ => Ok(None),
    }
}

fn is_the_chosen_one<H: EngineHostCallbacks>(
    ports: &mut HostMutationPorts<'_, '_, '_, '_, H>,
    spec: &GroupCommitSpec,
    group: &GroupNow,
) -> Result<bool, SyncError> {
    let chosen = spec.chosen_group_name.as_ref();
    let chosen = chosen.ok_or_else(|| {
        SyncError::protocol("this change needs the name that the user chose the group by")
    })?;
    let keys = merge_caller_keys(&spec.caller_keys, Some(ports.exec.caller_keys()));
    is_chosen_group(ports, group, chosen, |storage, projection| {
        open_container_keys(storage, None, &spec.scope.organization_id, projection, keys)
    })
}

/// Nothing is sent. The workflow succeeds, so that the incident is kept, which names the
/// operation and the kind and ID of what it was to change.
fn refuse_other_name<H: EngineHostCallbacks>(
    ports: &mut HostMutationPorts<'_, '_, '_, '_, H>,
    spec: &GroupCommitSpec,
    (operation, object_kind, object_id): (&str, &str, &String),
    now_iso: &str,
) -> Answer {
    let incident = SecurityIncidentWrite {
        trust_domain: Some(spec.scope.identity_trust_domain.clone()),
        code: "object_mismatch".to_owned(),
        operation: operation.to_owned(),
        object_kind: object_kind.to_owned(),
        object_id: Some(object_id.clone()),
        organization_id: Some(spec.scope.organization_id.clone()),
        evidence_hashes: StringMap::new(),
        detected_at: now_iso.to_owned(),
        last_detected_at: now_iso.to_owned(),
        occurrence_count: 1,
    };
    // Even if it cannot be kept, the user has to hear that the group has another name.
    let _ = append_security_incident(ports.storage, &incident);
    let answer = tearleads_engine::json_obj! { "outcome": "other_group_name" };
    (answer, vec!["system-monitor"])
}

/// The group's policy lists the folder with this access already, so only the folder is
/// shared, unless it names the group as well.
fn share_listed_folder<H: EngineHostCallbacks>(
    ports: &mut HostMutationPorts<'_, '_, '_, '_, H>,
    spec: &GroupCommitSpec,
    group: &GroupNow,
    grant: &PrincipalGrantEntry,
    now_iso: &str,
) -> Result<Answer, SyncError> {
    warm_executor_group(ports.exec, None, &group.summary);
    let share = ContainerMutationSpec {
        author: SyncAuthorInputCore::Explicit(spec.author.loaded()?.clone()),
        caller_keys: CallerUnwrapKeys::default(),
        user_targets: StringMap::new(),
        group_policies: StringMap::new(),
        signer_public_keys: WriterKeyMap::default(),
        known_keks: StringMap::new(),
        op: ContainerMutationOp::ShareWithGroup {
            container_id: grant.container_id.clone(),
            folder: None,
            group_id: spec.group_id.clone(),
            access_level: grant.access_level.clone(),
            read_model_cursor: spec.read_model_cursor.clone(),
        },
    };
    let (answer, slices) = share_with_group(ports, &share, now_iso)?;
    if answer.get("ack").is_none() {
        return Ok((answer, slices));
    }
    let answer = tearleads_engine::json_obj! {
        "outcome": "committed",
        "groupId": &spec.group_id,
        "groupHead": Value::Null,
        "response": tearleads_engine::json_obj! {},
        "readModelApplied": false,
    };
    Ok((answer, slices))
}
