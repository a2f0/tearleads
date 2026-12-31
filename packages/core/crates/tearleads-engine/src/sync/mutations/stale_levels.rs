//! Which folders of a path need a new key before anything is sealed below them.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::SyncError;
use super::super::folders::folder_key_parse::{
    groups_with_a_newer_key_in_state, outdated_levels_in_keks,
};
use super::super::recipient_checkpoints::{Recipient, RecipientCheckpoints};
use super::super::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};
use super::super::steps::repair::step_repair_parse::parse_group_head;
use super::GroupPrincipalPolicyRef;

/// The folders of one path that need a new key, root first.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StaleLevels {
    /// `containerId` of each: its key is wrapped for an earlier key of the folder above
    /// it, or of a group it is shared with.
    pub container_ids: Vec<String>,
    /// Groups with a newer key than one of the folders was given, and that key's epoch.
    /// Whoever left such a group can open the folder and everything below it, so
    /// nothing is written there until the folder has a new key.
    pub newer_group_keys: StringMap<u64>,
}

impl StaleLevels {
    /// Looks at every folder of `projection`: a verified container projection, or a path
    /// in a verified document projection.
    ///
    /// # Errors
    /// Returns [`SyncError::RecipientBehind`] if this device has verified a newer state
    /// of a group than the one in `groups`, or another one than a folder cites if
    /// `groups` does not have it: after a restart nothing has been read yet. Returns
    /// [`SyncError::Protocol`] if a folder does not say which group keys it has.
    pub fn of<S: StoragePort + ?Sized>(
        storage: &mut S,
        projection: &Value,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let cited = || path_states(projection).flat_map(cited_heads);
        let ids: tearleads_core::canonical::StringSet = cited().filter_map(principal_id).collect();
        let verified = RecipientCheckpoints::of_groups(storage, &ids)?;
        for head in cited() {
            let Some(id) = principal_id(head) else {
                continue;
            };
            let is_current = match groups.get(id) {
                Some(group) => verified.check_group(group).is_ok(),
                None => verified.is_at(id, head.get("stateHash").and_then(Value::as_str)),
            };
            if !is_current {
                let cited = parse_group_head(head).map(Box::new);
                return Err(SyncError::RecipientBehind(cited.map_or_else(
                    || Recipient::Group(id.to_owned()),
                    Recipient::CitedGroup,
                )));
            }
        }
        Self::compared_with(projection, groups)
    }

    /// [`Self::of`] with `groups` that were just compared with what this device has
    /// verified.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if a folder does not say which group keys it has.
    pub fn compared_with(
        projection: &Value,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let mut stale: Vec<&str> = Vec::new();
        let mut newer_group_keys = StringMap::new();
        for state in path_states(projection) {
            let outdated = groups_with_a_newer_key_in_state(state, groups)?.outdated;
            if !outdated.is_empty() {
                stale.extend(container_id(state));
            }
            let epoch = |id: &str| Some((id.to_owned(), groups.get(id)?.key_epoch));
            newer_group_keys.extend(outdated.into_iter().filter_map(epoch));
        }
        let keks = projection.get("containerKeks").and_then(Value::as_array);
        let keks = keks.map_or(&[][..], Vec::as_slice);
        stale.extend(outdated_levels_in_keks(keks).filter(|id| !id.is_empty()));
        let mut container_ids: Vec<String> = Vec::new();
        for id in path_states(projection).chain(keks).filter_map(container_id) {
            if stale.contains(&id) && !container_ids.iter().any(|it| it == id) {
                container_ids.push(id.to_owned());
            }
        }
        Ok(Self {
            container_ids,
            newer_group_keys,
        })
    }

    /// Whether the leaf folder of `projection` cites a group whose key is older than
    /// `groups`, ignoring `except_group_id` (a group being revoked from the folder).
    ///
    /// # Errors
    /// Returns the errors of [`Self::of`], including [`SyncError::RecipientBehind`] when
    /// this device has verified a newer state of a cited group than `groups` holds.
    pub fn leaf_has_newer_group_key<S: StoragePort + ?Sized>(
        storage: &mut S,
        projection: &Value,
        groups: &StringMap<GroupPrincipalPolicyRef>,
        except_group_id: Option<&str>,
    ) -> Result<bool, SyncError> {
        let stale = Self::of(storage, projection, groups)?;
        if stale.newer_group_keys.is_empty() {
            return Ok(false);
        }
        let Some(leaf) = path_states(projection).last() else {
            return Ok(false);
        };
        let outdated = groups_with_a_newer_key_in_state(leaf, groups)?.outdated;
        Ok(outdated.into_iter().any(|id| except_group_id != Some(id)))
    }
}

pub(crate) fn container_id(level: &Value) -> Option<&str> {
    level.get("containerId").and_then(Value::as_str)
}

pub(crate) fn path_states(projection: &Value) -> impl Iterator<Item = &Value> {
    let path = projection.get("path").and_then(Value::as_array);
    let path = path.into_iter().flatten();
    path.map(|bundle| bundle.get("state").unwrap_or(&Value::Null))
}

/// The groups that `state` cites, in the states that it was wrapped for.
fn cited_heads(state: &Value) -> impl Iterator<Item = &Value> {
    let cited = state.get("referencedPrincipalHeads");
    cited.and_then(Value::as_array).into_iter().flatten()
}

fn principal_id(head: &Value) -> Option<&str> {
    head.get("principalId").and_then(Value::as_str)
}

/// Records a security incident for every folder of `projection` whose key is older than
/// one of `known`, the group keys that this device knew before it asked for the folder.
///
/// A group and its folders get their new keys together, so an honest server has no such
/// answer. The folder may still get a new key here, which is the way out if the server
/// lost it and has it back.
pub(crate) fn report_older_group_keys<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    known: &StringMap<u64>,
    api_origin: &str,
    now_iso: &str,
) {
    for state in path_states(projection) {
        let is_older = |head: &Value| {
            let known = principal_id(head).and_then(|id| known.get(id)).copied();
            known > head.get("keyEpoch").and_then(Value::as_u64)
        };
        if !cited_heads(state).any(is_older) {
            continue;
        }
        let container_id = container_id(state).unwrap_or_default();
        let organization_id = state.get("organizationId").and_then(Value::as_str);
        let refusal = KeyingRefusal::verification(
            KeyingVerificationCode::Rollback,
            format!("folder {container_id} is served with a key from before a group's key change"),
        );
        let subject = KeyingIncidentSubject {
            trust_domain: Some(api_origin),
            operation: "container.destination.verify",
            object_kind: "container",
            object_id: Some(container_id),
            organization_id,
        };
        record_keying_security_incident(storage, &subject, &SyncError::Keying(refusal), now_iso);
    }
}
