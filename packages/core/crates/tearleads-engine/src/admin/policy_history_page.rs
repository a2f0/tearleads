//! What each version on one page of a principal's policy history changed, and who
//! signed it, for display.

use std::collections::BTreeMap;

use serde_json::{Map, Value};
use tearleads_core::canonical::{StringMap, StringSet};

use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_org::{
    OrganizationDirectoryPayloadEvidence, OrganizationGroupHeadDiff,
    VerifiedOrganizationDirectoryPayload, bind_organization_directory_payload,
    diff_organization_group_heads, diff_principal_projection_members,
};
use super::policy_snapshot::{parse_grant_entries, parse_projection_entries};
use super::policy_types::PrincipalHeadRef;
use super::wire::{req_field, req_non_empty_str, req_obj, req_u64};
use crate::sync::SyncError;

/// Most versions on one page, as many as the server sends directories for.
const PAGE_SIZE: u64 = 32;

/// Verified history entries by state hash.
pub(super) type EntriesByHash = BTreeMap<String, Value>;

/// The versions one page shows.
pub(super) struct PageWindow {
    /// Principal and head the history was verified up to.
    pub(super) head: PrincipalHeadRef,
    /// Version after the newest one shown.
    pub(super) before_version: u64,
    /// Oldest version shown.
    pub(super) first_version: u64,
    /// Entry before the oldest one shown, which that one is compared with.
    pub(super) predecessor: Option<Value>,
    /// Entries shown, oldest first.
    pub(super) entries: Vec<Value>,
}

/// Signed group directories of a page's organization versions.
pub(super) struct PageDirectories {
    /// The Admins group's state in the newest of them.
    pub(super) admins: PrincipalHeadRef,
    /// The Members group.
    members_id: String,
    /// What each version shown changed in the directory, oldest first.
    pub(super) changes: Vec<OrganizationGroupHeadDiff>,
}

/// What a page knows of the groups its organization versions changed.
pub(super) struct PageGroups {
    pub(super) directories: PageDirectories,
    /// Entries of the group versions the page compares.
    pub(super) states: EntriesByHash,
    /// Groups whose verified history has not yet been fetched locally.
    pub(super) pending: StringSet,
    /// Deleted groups whose history the server no longer gives out.
    pub(super) unavailable: StringSet,
}

impl PageGroups {
    pub(super) fn is_admins(&self, group_id: &str) -> bool {
        self.directories.admins.principal_id == group_id
    }

    /// Whether `group_id` exists for as long as its organization does.
    pub(super) fn is_built_in(&self, group_id: &str) -> bool {
        self.is_admins(group_id) || self.directories.members_id == group_id
    }

    /// Where the details of a change to `group_id` come from.
    fn details_of(&self, group_id: &str) -> GroupDetails<'_> {
        if self.unavailable.contains(group_id) {
            GroupDetails::Unavailable
        } else if self.pending.contains(group_id) {
            GroupDetails::Pending
        } else {
            GroupDetails::Held(&self.states)
        }
    }
}

/// What a change to a group is described with.
#[derive(Clone, Copy)]
enum GroupDetails<'a> {
    /// The directory dropped the group, whose own policy did not change.
    Dropped,
    /// Verified group history is not cached on this device yet.
    Pending,
    /// The server no longer gives out the group's history.
    Unavailable,
    Held(&'a EntriesByHash),
}

/// The newest page of a history the server gave no answer about.
pub(super) fn encode_unavailable(principal_type: &str, principal_id: &str) -> Value {
    encode_page(principal_type, principal_id, None, &Value::Null)
}

fn encode_page(
    principal_type: &str,
    principal_id: &str,
    next_before_version: Option<u64>,
    entries: &Value,
) -> Value {
    crate::json_obj! {
        "principalType": principal_type,
        "principalId": principal_id,
        "nextBeforeVersion": next_before_version,
        "entries": entries,
    }
}

impl PageWindow {
    /// Selects the page of `summary` that ends before `before_version`, or the
    /// newest page.
    pub(super) fn new(
        summary: &VerifiedPrincipalHistorySummary,
        before_version: Option<u64>,
    ) -> Result<Self, SyncError> {
        let end = summary.head.version + 1;
        let before_version = before_version.unwrap_or(end);
        if before_version < 2 || before_version > end {
            return Err(SyncError::protocol(
                "policy history cursor is outside the history",
            ));
        }
        let first_version = before_version.saturating_sub(PAGE_SIZE).max(1);
        let entry_at = |version: u64| {
            usize::try_from(version - 1)
                .ok()
                .and_then(|index| summary.entries.get(index))
                .filter(|entry| {
                    entry.pointer("/state/version").and_then(Value::as_u64) == Some(version)
                })
                .cloned()
                .ok_or_else(|| SyncError::protocol("policy history is missing a version"))
        };
        Ok(Self {
            head: summary.head.clone(),
            before_version,
            first_version,
            predecessor: (first_version > 1)
                .then(|| entry_at(first_version - 1))
                .transpose()?,
            entries: (first_version..before_version)
                .map(entry_at)
                .collect::<Result<_, _>>()?,
        })
    }

    /// Combines an already cryptographically bound contiguous cached prefix with
    /// newly fetched delta `payloads`, returning the full [`PageDirectories`] and
    /// ONLY the newly verified delta payloads to persist.
    pub(super) fn bind_directory_payloads_with_prefix(
        &self,
        cached_prefix: &[VerifiedOrganizationDirectoryPayload],
        delta_payloads: &[OrganizationDirectoryPayloadEvidence],
    ) -> Result<(PageDirectories, Vec<VerifiedOrganizationDirectoryPayload>), SyncError> {
        let signed: Vec<&Value> = self.predecessor.iter().chain(&self.entries).collect();
        if cached_prefix.len().saturating_add(delta_payloads.len()) != signed.len() {
            return Err(SyncError::protocol(
                "organization policy history is missing a directory",
            ));
        }
        // Genesis is compared with an organization that had no groups.
        let mut previous = self.predecessor.is_none().then(Vec::new);
        let mut admin_group_id = String::new();
        let mut members_id = String::new();
        let mut changes = Vec::with_capacity(self.entries.len());
        let mut newly_verified = Vec::with_capacity(delta_payloads.len());
        for (index, entry) in signed.into_iter().enumerate() {
            let bound = if let Some(cached) = cached_prefix.get(index) {
                let expected_hash = entry
                    .pointer("/state/stateHash")
                    .and_then(Value::as_str)
                    .ok_or_else(|| SyncError::protocol("verified history entry missing state"))?;
                let expected_version = entry
                    .pointer("/state/version")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| SyncError::protocol("verified history entry missing version"))?;
                if cached.reference.state_hash != expected_hash
                    || cached.reference.version != expected_version
                {
                    return Err(SyncError::protocol(
                        "cached directory prefix names another version",
                    ));
                }
                cached
            } else {
                let delta_idx = index - cached_prefix.len();
                let verified = bind_organization_directory_payload(
                    delta_payloads.get(delta_idx).ok_or_else(|| {
                        SyncError::protocol("organization policy history is missing a directory")
                    })?,
                    entry,
                )?;
                newly_verified.push(verified);
                newly_verified.last().ok_or_else(|| {
                    SyncError::protocol("organization policy history is missing a directory")
                })?
            };
            if let Some(previous) = previous {
                changes.push(diff_organization_group_heads(
                    &previous,
                    &bound.descriptor.group_heads,
                ));
            }
            previous = Some(bound.descriptor.group_heads.clone());
            admin_group_id.clone_from(&bound.descriptor.admin_group_id);
            members_id.clone_from(&bound.descriptor.member_group_id);
        }
        let mut heads = previous.into_iter().flatten();
        let admins = heads.find(|head| head.principal_id == admin_group_id);
        let directories = PageDirectories {
            admins: admins.ok_or_else(|| {
                SyncError::protocol("organization policy history names no Admins head")
            })?,
            members_id,
            changes,
        };
        Ok((directories, newly_verified))
    }

    /// Computes [`PageDirectories`] directly from already cryptographically bound
    /// directory payloads covering the entire window (`predecessor` + `entries`).
    pub(super) fn directories_from_bound(
        &self,
        bound: &[VerifiedOrganizationDirectoryPayload],
    ) -> Result<PageDirectories, SyncError> {
        let (directories, _) = self.bind_directory_payloads_with_prefix(bound, &[])?;
        Ok(directories)
    }

    /// Diffs for a non-empty contiguous bound prefix starting at `directory_version_range().0`.
    pub(super) fn prefix_group_head_diffs(
        &self,
        cached_prefix: &[VerifiedOrganizationDirectoryPayload],
    ) -> Vec<OrganizationGroupHeadDiff> {
        let mut previous = self.predecessor.is_none().then(Vec::new);
        let mut changes = Vec::new();
        for bound in cached_prefix {
            if let Some(previous) = previous {
                changes.push(diff_organization_group_heads(
                    &previous,
                    &bound.descriptor.group_heads,
                ));
            }
            previous = Some(bound.descriptor.group_heads.clone());
        }
        changes
    }

    /// Inclusive version range covered by this window (including predecessor if any).
    pub(super) const fn directory_version_range(&self) -> (u64, u64) {
        let min_version = if self.predecessor.is_some() {
            self.first_version.saturating_sub(1)
        } else {
            self.first_version
        };
        let max_version = self.before_version.saturating_sub(1);
        (min_version, max_version)
    }

    /// Signed entries covered by this window (predecessor first, then oldest..newest).
    pub(super) fn signed_entries(&self) -> impl Iterator<Item = &Value> {
        self.predecessor.iter().chain(&self.entries)
    }

    /// The page as the client shows it, newest version first.
    pub(super) fn encode(&self) -> Result<Value, SyncError> {
        self.encode_entries(|_, _| Ok(()))
    }

    /// The page of an organization. `groups` holds what its versions changed in
    /// their groups, or `None` if that could not be loaded.
    pub(super) fn encode_organization(
        &self,
        groups: Option<&PageGroups>,
    ) -> Result<Value, SyncError> {
        self.encode_entries(|index, described| {
            let group_changes = match groups {
                Some(groups) => groups
                    .directories
                    .changes
                    .get(index)
                    .ok_or_else(|| SyncError::protocol("policy history is missing a directory"))
                    .and_then(|diff| describe_group_changes(diff, groups))?,
                None => Value::Null,
            };
            described.insert("groupChanges".to_owned(), group_changes);
            Ok(())
        })
    }

    fn encode_entries(
        &self,
        extend: impl Fn(usize, &mut Map<String, Value>) -> Result<(), SyncError>,
    ) -> Result<Value, SyncError> {
        let mut entries = Vec::with_capacity(self.entries.len());
        let mut previous = self.predecessor.as_ref();
        for (index, entry) in self.entries.iter().enumerate() {
            let mut described = describe_entry(previous, entry)?;
            extend(index, &mut described)?;
            entries.push(Value::Object(described));
            previous = Some(entry);
        }
        entries.reverse();
        Ok(encode_page(
            &self.head.principal_type,
            &self.head.principal_id,
            (self.first_version > 1).then_some(self.first_version),
            &Value::Array(entries),
        ))
    }
}

fn describe_entry(
    previous: Option<&Value>,
    entry: &Value,
) -> Result<Map<String, Value>, SyncError> {
    let ctx = "policy_history_entry";
    let state = req_obj(req_field(req_obj(entry, ctx)?, "state", ctx)?, ctx)?;
    let members = parse_projection_entries(entry.get("projection"))?;
    let signed_at = req_non_empty_str(state, "signedAt", ctx)?;
    let mut described = Map::new();
    let mut put = |key: &str, value: Value| {
        described.insert(key.to_owned(), value);
    };
    put("changes", describe_member_changes(previous, entry)?);
    // A state this device committed itself has no server timestamp.
    put(
        "createdAt",
        state
            .get("createdAt")
            .filter(|at| at.is_string())
            .cloned()
            .unwrap_or_else(|| Value::String(signed_at.clone())),
    );
    put("keyEpoch", Value::from(req_u64(state, "keyEpoch", ctx)?));
    put("memberCount", Value::from(members.len()));
    put("signedAt", Value::String(signed_at.clone()));
    for key in ["signerUserId", "signerUserKeyFingerprint", "stateHash"] {
        put(
            key,
            Value::String(req_non_empty_str(state, key, ctx)?.clone()),
        );
    }
    put("version", Value::from(req_u64(state, "version", ctx)?));
    Ok(described)
}

fn describe_member_changes(previous: Option<&Value>, entry: &Value) -> Result<Value, SyncError> {
    let before = match previous {
        Some(entry) => parse_projection_entries(entry.get("projection"))?,
        None => Vec::new(),
    };
    let after = parse_projection_entries(entry.get("projection"))?;
    let diff = diff_principal_projection_members(&before, &after);
    let mut changes = BTreeMap::new();
    let mut put = |user_id: &str, kind: &str, previous: Option<&str>, next: Option<&str>| {
        let change = crate::json_obj! {
            "changeType": kind,
            "userId": user_id,
            "previousRole": previous,
            "nextRole": next,
        };
        changes.insert(user_id.to_owned(), change);
    };
    for member in &diff.added {
        put(&member.user_id, "added", None, Some(&member.role));
    }
    for member in &diff.removed {
        put(&member.user_id, "removed", Some(&member.role), None);
    }
    for (user_id, previous, next) in &diff.role_changed {
        put(user_id, "role_changed", Some(previous), Some(next));
    }
    Ok(Value::Array(changes.into_values().collect()))
}

fn describe_grant_changes(previous: Option<&Value>, entry: &Value) -> Result<Value, SyncError> {
    let mut access: StringMap<(Option<String>, Option<String>)> = StringMap::new();
    if let Some(previous) = previous {
        for grant in parse_grant_entries(previous.get("grants"))? {
            if let Some(slot) = access.get_or_insert_default(&grant.container_id) {
                slot.0 = Some(grant.access_level);
            }
        }
    }
    for grant in parse_grant_entries(entry.get("grants"))? {
        if let Some(slot) = access.get_or_insert_default(&grant.container_id) {
            slot.1 = Some(grant.access_level);
        }
    }
    let changes = access
        .into_sorted_vec()
        .into_iter()
        .filter(|(_, (previous, next))| previous != next)
        .map(|(container_id, (previous, next))| {
            crate::json_obj! {
                "containerId": container_id,
                "previousAccess": previous,
                "nextAccess": next,
            }
        })
        .collect();
    Ok(Value::Array(changes))
}

fn describe_group_changes(
    diff: &OrganizationGroupHeadDiff,
    groups: &PageGroups,
) -> Result<Value, SyncError> {
    let mut changes = BTreeMap::new();
    for head in &diff.added {
        let details = groups.details_of(&head.principal_id);
        let change = describe_group_change("created", None, head, details)?;
        changes.insert(head.principal_id.clone(), change);
    }
    for (previous, head) in &diff.updated {
        let details = groups.details_of(&head.principal_id);
        let change = describe_group_change("updated", Some(previous), head, details)?;
        changes.insert(head.principal_id.clone(), change);
    }
    for head in &diff.removed {
        let change = describe_group_change("deleted", Some(head), head, GroupDetails::Dropped)?;
        changes.insert(head.principal_id.clone(), change);
    }
    Ok(Value::Array(changes.into_values().collect()))
}

fn describe_group_change(
    kind: &str,
    previous: Option<&PrincipalHeadRef>,
    head: &PrincipalHeadRef,
    details: GroupDetails<'_>,
) -> Result<Value, SyncError> {
    let (status, changes, grant_changes) = match details {
        GroupDetails::Held(states) => {
            let entry_of = |head: &PrincipalHeadRef| {
                states
                    .get(&head.state_hash)
                    .ok_or_else(|| SyncError::protocol("group policy history is missing a version"))
            };
            let before = previous.map(entry_of).transpose()?;
            let after = entry_of(head)?;
            (
                "ready",
                describe_member_changes(before, after)?,
                describe_grant_changes(before, after)?,
            )
        }
        GroupDetails::Dropped => ("ready", crate::json_arr![], crate::json_arr![]),
        GroupDetails::Pending => ("pending", Value::Null, Value::Null),
        GroupDetails::Unavailable => ("unavailable", Value::Null, Value::Null),
    };
    Ok(crate::json_obj! {
        "groupId": &head.principal_id,
        "changeType": kind,
        "previousVersion": previous.map(|head| head.version),
        "version": head.version,
        "previousKeyEpoch": previous.map(|head| head.key_epoch),
        "keyEpoch": head.key_epoch,
        "groupDetailsStatus": status,
        "changes": changes,
        "grantChanges": grant_changes,
    })
}
