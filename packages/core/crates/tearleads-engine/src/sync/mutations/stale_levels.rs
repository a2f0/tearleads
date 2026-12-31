//! Which folders of a path need a new key before anything is sealed below them.

use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::SyncError;
use super::super::recipient_checkpoints::{Recipient, RecipientCheckpoints};
use super::super::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};
use super::GroupPrincipalPolicyRef;
use super::codec::wraps_parse::{CitedGroupHeadWire, StalePathStateWire};
pub(crate) use super::codec::wraps_parse::{container_id, path_states};
use super::projection_verify::ContainerProjectionWire;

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
        projection: ContainerProjectionWire<'_>,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let cited = || {
            projection
                .path_states_wire()
                .flat_map(StalePathStateWire::cited_heads)
        };
        let ids: tearleads_core::canonical::StringSet =
            cited().filter_map(|head| head.principal_id).collect();
        let verified = RecipientCheckpoints::of_groups(storage, &ids)?;
        for head in cited() {
            let Some(id) = head.principal_id else {
                continue;
            };
            let is_current = match groups.get(id) {
                Some(group) => verified.check_group(group).is_ok(),
                None => verified.is_at(id, head.state_hash),
            };
            if !is_current {
                let cited = head.parse_cited_group().map(Box::new);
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
        projection: ContainerProjectionWire<'_>,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let mut stale: Vec<&str> = Vec::new();
        let mut newer_group_keys = StringMap::new();
        for state in projection.path_states_wire() {
            let outdated = state.groups_with_a_newer_key(groups)?.outdated;
            if !outdated.is_empty() {
                stale.extend(state.container_id());
            }
            let epoch = |id: &str| Some((id.to_owned(), groups.get(id)?.key_epoch));
            newer_group_keys.extend(outdated.into_iter().filter_map(epoch));
        }
        stale.extend(projection.outdated_kek_level_ids());
        let mut container_ids: Vec<String> = Vec::new();
        for id in projection.path_and_kek_container_ids() {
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
        projection: ContainerProjectionWire<'_>,
        groups: &StringMap<GroupPrincipalPolicyRef>,
        except_group_id: Option<&str>,
    ) -> Result<bool, SyncError> {
        let stale = Self::of(storage, projection, groups)?;
        if stale.newer_group_keys.is_empty() {
            return Ok(false);
        }
        let Some(leaf) = projection.path_states_wire().last() else {
            return Ok(false);
        };
        let outdated = leaf.groups_with_a_newer_key(groups)?.outdated;
        Ok(outdated.into_iter().any(|id| except_group_id != Some(id)))
    }
}

/// Records a security incident for every folder of `projection` whose key is older than
/// one of `known`, the group keys that this device knew before it asked for the folder.
///
/// A group and its folders get their new keys together, so an honest server has no such
/// answer. The folder may still get a new key here, which is the way out if the server
/// lost it and has it back.
pub(crate) fn report_older_group_keys<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: ContainerProjectionWire<'_>,
    known: &StringMap<u64>,
    api_origin: &str,
    now_iso: &str,
) {
    for state in projection.path_states_wire() {
        let is_older = |head: CitedGroupHeadWire<'_>| {
            let known = head.principal_id.and_then(|id| known.get(id)).copied();
            known > head.key_epoch
        };
        if !state.cited_heads().any(is_older) {
            continue;
        }
        let container_id = state.container_id().unwrap_or_default();
        let organization_id = state.organization_id();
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
