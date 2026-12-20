//! Which folders of a path need a new key before anything is sealed below them.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::SyncError;
use super::super::folder_group_keys::groups_with_a_newer_key;
use super::super::recipient_checkpoints::RecipientCheckpoints;
use super::super::step_projection_checkpoints::record_keying_security_incident;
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
    /// of a group than the one in `groups`, or than the one that a folder cites if
    /// `groups` does not have it: after a restart nothing has been read yet. Returns
    /// [`SyncError::Protocol`] if a folder does not say which group keys it has.
    pub fn of<S: StoragePort + ?Sized>(
        storage: &mut S,
        projection: &Value,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let cited = || path_states(projection).flat_map(cited_heads);
        let ids = cited().filter_map(principal_id).collect();
        let verified = RecipientCheckpoints::of_groups(storage, &ids)?;
        for head in cited() {
            let Some(id) = principal_id(head) else {
                continue;
            };
            if let Some(group) = groups.get(id) {
                verified.check_group(group)?;
            } else {
                let version = head.get("version").and_then(Value::as_u64);
                let state_hash = head.get("stateHash").and_then(Value::as_str);
                verified.check_principal(
                    "group",
                    id,
                    version.unwrap_or_default(),
                    state_hash.unwrap_or_default(),
                )?;
            }
        }
        Self::compared_with(projection, groups)
    }

    /// [`Self::of`] with `groups` that were just compared with what this device has
    /// verified.
    pub(crate) fn compared_with(
        projection: &Value,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let mut stale = BTreeSet::new();
        let mut newer_group_keys = StringMap::new();
        for state in path_states(projection) {
            let outdated = groups_with_a_newer_key(state, groups)?.outdated;
            if !outdated.is_empty() {
                stale.extend(container_id(state));
            }
            let epoch = |id: &str| Some((id.to_owned(), groups.get(id)?.key_epoch));
            newer_group_keys.extend(outdated.into_iter().filter_map(epoch));
        }
        let keks = projection.get("containerKeks").and_then(Value::as_array);
        let keks = keks.map_or(&[][..], Vec::as_slice);
        for (parent, level) in keks.iter().zip(keks.iter().skip(1)) {
            let parent = parent.get("containerKeyEpochId").and_then(Value::as_str);
            let wrapped_for = level.get("parentContainerKeyEpochId");
            if parent.is_some() && wrapped_for.and_then(Value::as_str) != parent {
                stale.extend(container_id(level));
            }
        }
        let levels = path_states(projection).chain(keks);
        let container_ids = levels
            .filter_map(container_id)
            .filter(|id| stale.remove(id));
        Ok(Self {
            container_ids: container_ids.map(str::to_owned).collect(),
            newer_group_keys,
        })
    }
}

fn container_id(level: &Value) -> Option<&str> {
    level.get("containerId").and_then(Value::as_str)
}

fn path_states(projection: &Value) -> impl Iterator<Item = &Value> {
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
        record_keying_security_incident(
            storage,
            Some(api_origin),
            "container.destination.verify",
            "container",
            Some(container_id),
            organization_id,
            &SyncError::Keying(refusal),
            now_iso,
        );
    }
}

/// [`StaleLevels::of`] for every folder that a document's keys are wrapped for, path by
/// path: also one that this user cannot open.
///
/// # Errors
/// Returns the errors of [`StaleLevels::of`].
pub(crate) fn stale_document_levels<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc_projection: &Value,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<StaleLevels, SyncError> {
    levels_of_paths(doc_projection, &mut |path| {
        StaleLevels::of(storage, path, groups)
    })
}

fn levels_of_paths(
    doc_projection: &Value,
    levels_of: &mut dyn FnMut(&Value) -> Result<StaleLevels, SyncError>,
) -> Result<StaleLevels, SyncError> {
    let mut all = StaleLevels::default();
    for path in linked_paths(doc_projection) {
        let stale = levels_of(path)?;
        for id in stale.container_ids {
            if !all.container_ids.contains(&id) {
                all.container_ids.push(id);
            }
        }
        all.newer_group_keys.extend(stale.newer_group_keys);
    }
    Ok(all)
}

/// Refuses to give a document a new key for a folder that needs a new key itself.
pub(crate) fn assert_no_stale_document_level(
    doc_projection: &Value,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let stale = levels_of_paths(doc_projection, &mut |path| {
        StaleLevels::compared_with(path, groups)
    })?;
    let Some(container_id) = stale.container_ids.first() else {
        return Ok(());
    };
    Err(SyncError::Protocol(format!(
        "cannot heal document content-key bundle while container {container_id} has a stale KEK path"
    )))
}

pub(crate) fn linked_paths(doc_projection: &Value) -> impl Iterator<Item = &Value> {
    let paths = ["authorizingContainerPaths", "linkedContainerPublicPaths"].into_iter();
    let paths = paths.filter_map(|field| doc_projection.get(field)?.as_array());
    paths.flatten()
}
