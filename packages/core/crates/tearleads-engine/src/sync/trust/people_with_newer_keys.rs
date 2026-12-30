//! Folders whose key is wrapped for a key that a person has replaced since.
//!
//! Whoever removes a device gets a new key, and the removed device keeps the earlier ones.
//! Unlike the change of a group, that carries no new folder keys, and those who write
//! further down may not be able to make one. So nothing is ever refused over this. A device
//! that can give the folder a new key does so before it writes, and writes anyway if that
//! fails.
//!
//! Before a write this device asks the people whom such a folder names for their devices, see
//! [`AskedPeople`]. The directory of the organization or a `user_key_epoch_changed` realtime hint
//! may name a newer key of somebody too. The server signs none of that, so it is only a reason to
//! ask again, once for each number.
//!
//! Sharing a folder with somebody who is in it already is different. It names their newest
//! key, so afterwards nobody can tell that a removed device opens the folder's key. See
//! [`check_named_key`].

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::org_read_model::load_directory_key_epochs;
use tearleads_core::canonical::{StringMap, sort_stable, sort_stable_by_key};
use tearleads_core::keying::container::grants::container_access_level_rank;
use tearleads_core::keying::enums::ContainerAccessLevel;

use crate::sync::SyncError;
use crate::sync::crawl::container_path_access::container_path_allows_write;
use crate::sync::mutations::UserEncryptionTarget;
use crate::sync::mutations::stale_document_folders::linked_paths;
use crate::sync::mutations::stale_levels::{container_id, path_states};
use crate::sync::runner::executor::{DefaultSyncLaneExecutor, projection_org_id};
use crate::sync::runner::executor_authz::extract_verified_container_path_json;
use crate::sync::transport::realtime::AnnouncedOrganization;

#[path = "asked_people.rs"]
mod asked_people;
pub use asked_people::MAX_WORKFLOW_HTTP_STEPS;
pub(in crate::sync) use asked_people::{
    AskedPeople, AskedPeopleEvent, Outcome, Question, RESERVED_WORKFLOW_STEPS_AFTER_REPAIR,
    SpentOnKeys,
};

/// The people of a folder who have a newer key than it is wrapped for, and that key's
/// epoch.
pub(in crate::sync) type NewerUserKeys = StringMap<u32>;

/// Folders, and for whose keys each could not be given a new one.
type KeptKeys = StringMap<NewerUserKeys>;

/// The folders that could not be given a new key. They are tried again once somebody has a
/// newer one, or after a restart.
#[derive(Debug, Clone, Default)]
pub(in crate::sync) struct KeptFolderKeys {
    everywhere: KeptKeys,
    /// By the folder that this device was writing in. That one was in the way, so the folders
    /// above it may still get a key when it writes somewhere else.
    only_in: StringMap<KeptKeys>,
}

impl KeptFolderKeys {
    pub(in crate::sync) fn keep(&mut self, only_in: Option<&str>, folder: OwedFolderKey) {
        let kept = match only_in {
            Some(target) => self.only_in.get_or_insert_default(target),
            None => Some(&mut self.everywhere),
        };
        if let Some(kept) = kept {
            let _ = kept.insert(folder.container_id, folder.people);
        }
    }

    /// Has the folder tried again, wherever something is written.
    pub(in crate::sync) fn forget(&mut self, container_id: &str) {
        let _ = self.everywhere.remove(container_id);
        for kept in self.only_in.values_mut_unordered() {
            let _ = kept.remove(container_id);
        }
    }

    fn covers(&self, target: &str, container_id: &str, people: &NewerUserKeys) -> bool {
        let kept = [Some(&self.everywhere), self.only_in.get(target)];
        kept.into_iter().flatten().any(|kept| {
            kept.get(container_id).is_some_and(|kept| {
                people
                    .iter()
                    .all(|(user_id, epoch)| kept.get(user_id).is_some_and(|known| known >= epoch))
            })
        })
    }
}

/// Somebody to ask for their devices before something is written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) struct PersonToRead {
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) user_id: String,
    /// The epoch of a key that a directory names and this device has not verified.
    pub(in crate::sync) named_epoch: Option<u32>,
    /// The states of their devices that the folders name.
    pub(in crate::sync) named_states: Vec<String>,
}

/// A folder that this user may give a new key, for people who have a newer one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) struct OwedFolderKey {
    pub(in crate::sync) container_id: String,
    pub(in crate::sync) people: NewerUserKeys,
}

/// What a folder `state` names of the devices of each of its people.
fn named_heads(state: &Value) -> impl Iterator<Item = &Value> {
    let named = state.get("referencedUserDeviceHeads");
    named.and_then(Value::as_array).into_iter().flatten()
}

/// The people of a folder `state`, and the epoch of the key that it names of each.
fn named_keys(state: &Value) -> impl Iterator<Item = (&str, u64)> {
    named_heads(state).filter_map(|head| {
        let user_id = head.get("userId").and_then(Value::as_str)?;
        Some((user_id, head.get("userKeyEpoch").and_then(Value::as_u64)?))
    })
}

/// Compares the user keys that a verified folder `state` names with the `newest` of each user.
fn people_with_newer_keys(state: &Value, newest: impl Fn(&str) -> Option<u32>) -> NewerUserKeys {
    StringMap::from_pairs(named_keys(state).filter_map(|(user_id, wrapped_for)| {
        let newest = newest(user_id)?;
        (wrapped_for < u64::from(newest)).then(|| (user_id.to_owned(), newest))
    }))
}

/// The states of the devices of `user_id` that the folders of a verified `path` name.
fn named_states(path: &Value, user_id: &str) -> Vec<String> {
    let field =
        |head: &Value, name: &str| head.get(name).and_then(Value::as_str).map(str::to_owned);
    let heads = path_states(path).flat_map(named_heads);
    let theirs = heads.filter(|head| field(head, "userId").as_deref() == Some(user_id));
    theirs
        .filter_map(|head| field(head, "userDeviceStateHash"))
        .collect()
}

/// Whether a folder `state` names an older key of `user` than this one.
pub(in crate::sync) fn names_older_key(state: &Value, user: &UserEncryptionTarget) -> bool {
    named_keys(state).any(|(user_id, wrapped_for)| {
        user_id == user.user_id && wrapped_for < u64::from(user.user_key_epoch)
    })
}

/// Whether `access_level` is less than what `user_id` has in a folder `state` by name.
pub(in crate::sync) fn lowers_access(state: &Value, user_id: &str, access_level: &str) -> bool {
    let rank = |level| ContainerAccessLevel::parse(level).map_or(0, container_access_level_rank);
    let grants = state.get("directGrants").and_then(Value::as_array);
    grants.into_iter().flatten().any(|grant| {
        let field = |name| grant.get(name).and_then(Value::as_str);
        field("subjectType") == Some("user")
            && field("subjectId") == Some(user_id)
            && rank(field("accessLevel").unwrap_or_default()) > rank(access_level)
    })
}

/// Refuses to share a verified folder `state` with `user` if that hides that the folder's
/// key is wrapped for an older one of theirs. Less access is never refused for that.
///
/// # Errors
/// Returns [`SyncError::ContainerKekRepairRequired`] then.
pub(in crate::sync) fn check_named_key(
    state: &Value,
    user: &UserEncryptionTarget,
    access_level: &str,
) -> Result<(), SyncError> {
    if !names_older_key(state, user) || lowers_access(state, &user.user_id, access_level) {
        return Ok(());
    }
    Err(SyncError::ContainerKekRepairRequired {
        container_id: container_id(state).unwrap_or_default().to_owned(),
    })
}

/// Maximum distinct users tracked in-memory for untrusted realtime key-epoch hints.
pub const MAX_HINTED_USER_KEY_EPOCHS: usize = 2_048;

/// Monotonically records an untrusted key-epoch hint into `map`, evicting one
/// entry when at [`MAX_HINTED_USER_KEY_EPOCHS`]. Returns `true` only when the
/// recorded epoch for `user_id` strictly advances.
pub fn insert_hinted_user_key_epoch(
    map: &mut StringMap<u32>,
    user_id: &str,
    key_epoch: u32,
) -> bool {
    if key_epoch == 0 || user_id.is_empty() {
        return false;
    }
    if let Some(existing) = map.get_mut(user_id) {
        if key_epoch > *existing {
            *existing = key_epoch;
            return true;
        }
        return false;
    }
    if map.len() >= MAX_HINTED_USER_KEY_EPOCHS {
        let evict = map.keys().next().cloned();
        if let Some(evict) = evict {
            let _ = map.remove(&evict);
        }
    }
    let _ = map.insert(user_id.to_owned(), key_epoch);
    true
}

impl DefaultSyncLaneExecutor {
    /// Records an untrusted realtime wake-up hint that `user_id` opened
    /// `key_epoch`, monotonically keeping the highest epoch per user within
    /// [`MAX_HINTED_USER_KEY_EPOCHS`]. Never trusted without chain verification.
    pub fn note_hinted_user_key_epoch(&mut self, user_id: &str, key_epoch: u32) {
        let _ = insert_hinted_user_key_epoch(&mut self.hinted_user_key_epochs, user_id, key_epoch);
    }

    /// Replaces this executor's in-memory key-epoch hint snapshot (used to pin
    /// hints for deterministic tape replay and re-sync live hints on commit).
    pub fn replace_hinted_user_key_epochs(&mut self, epochs: StringMap<u32>) {
        self.hinted_user_key_epochs = epochs;
    }

    /// Clears all untrusted realtime key-epoch hints (for example on disconnect).
    pub fn clear_hinted_user_key_epochs(&mut self) {
        self.hinted_user_key_epochs.clear();
    }

    /// Returns the highest untrusted realtime key-epoch hint observed on the
    /// active connection for `user_id`, if any.
    #[must_use]
    pub fn hinted_user_key_epoch(&self, user_id: &str) -> Option<u32> {
        self.hinted_user_key_epochs.get(user_id).copied()
    }

    /// The epoch of the newest key of `user_id` that this device has verified
    /// for `organization_id`.
    fn verified_key_epoch(&self, organization_id: &str, user_id: &str) -> Option<u32> {
        let target = self.user_target_for_org(Some(organization_id), user_id)?;
        Some(target.user_key_epoch)
    }

    /// The folders of a verified `path`, root first, that this device can give a new key
    /// for people who replaced theirs. It leaves out those that it failed to give one, and
    /// those for somebody whose devices it refused.
    pub(in crate::sync) fn folder_keys_owed_to_people(&self, path: &Value) -> Vec<OwedFolderKey> {
        let target = path_states(path).last().and_then(container_id);
        let target = target.unwrap_or_default();
        let org_id = projection_org_id(path).unwrap_or_default();
        let mut owed = Vec::new();
        for (state, depth) in path_states(path).zip(1..) {
            let people = people_with_newer_keys(state, |id| self.verified_key_epoch(org_id, id));
            let Some(container_id) = container_id(state).filter(|_| !people.is_empty()) else {
                continue;
            };
            let is_kept = self.kept_folder_keys.covers(target, container_id, &people);
            let mut ids = people.iter().map(|(user_id, _)| user_id);
            let is_refused = ids.any(|user_id| self.asked_people.has_refused(org_id, user_id));
            if !is_kept && !is_refused && self.may_renew(path, depth) {
                owed.push(OwedFolderKey {
                    container_id: container_id.to_owned(),
                    people,
                });
            }
        }
        owed
    }

    /// Whether this user may give the folder at `depth` of a verified `path` a new key. The
    /// root is at 1.
    fn may_renew(&self, path: &Value, depth: usize) -> bool {
        let levels = path.get("path").and_then(Value::as_array);
        let levels = levels.map_or(&[][..], Vec::as_slice);
        let above = levels.get(..depth).unwrap_or(levels);
        let user_id = &self.author().signer_user_id;
        extract_verified_container_path_json(&crate::json_obj! { "path": above })
            .and_then(|above| {
                let above = above.as_array().map_or(&[][..], Vec::as_slice);
                container_path_allows_write(above, user_id, self.group_policies())
            })
            .is_ok_and(|may| may)
    }

    /// The server announces the changes of this organization now, or of none.
    pub fn follow_announcements(&mut self, now: Option<AnnouncedOrganization>) {
        self.change_asked_people(
            now.map_or(AskedPeopleEvent::Disconnected, AskedPeopleEvent::Connected),
        );
    }

    pub(in crate::sync) fn change_asked_people(&mut self, event: AskedPeopleEvent) {
        self.asked_people = std::mem::take(&mut self.asked_people).after(event);
    }

    /// The server has answered `question`. It may have said that there is no such user.
    pub(in crate::sync) fn note_answer(&mut self, question: Question) {
        let outcome = match self.verified_key_epoch(&question.organization_id, &question.user_id) {
            Some(_) => Outcome::Answered,
            None => Outcome::Failed,
        };
        self.change_asked_people(AskedPeopleEvent::Ended(question, outcome));
    }

    /// Whom to read before something is written in the folders of the verified `paths`: a
    /// folder that this user may give a new key names them, and [`AskedPeople`] says that
    /// they are due. Those of whom a directory names a newer key come first.
    ///
    /// # Errors
    /// Returns [`SyncError::Repo`] if the directory cannot be loaded.
    pub(in crate::sync) fn people_to_read<'p, S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        paths: impl IntoIterator<Item = &'p Value>,
        now_ms: u64,
    ) -> Result<Vec<PersonToRead>, SyncError> {
        let paths: Vec<&'p Value> = paths.into_iter().collect();
        self.people_to_read_slice(storage, &paths, now_ms)
    }

    #[inline(never)]
    fn people_to_read_slice<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        paths: &[&Value],
        now_ms: u64,
    ) -> Result<Vec<PersonToRead>, SyncError> {
        let own_id = self.author().signer_user_id.as_str();
        let mut found: Vec<PersonToRead> = Vec::new();
        for &path in paths {
            let leaf = path_states(path).last();
            let organization_id = leaf.and_then(|state| state.get("organizationId")?.as_str());
            let mut others: Vec<&str> = path_states(path)
                .flat_map(named_keys)
                .map(|(user_id, _)| user_id)
                .filter(|&user_id| user_id != own_id)
                .collect();
            sort_stable(&mut others);
            others.dedup();
            let Some(organization_id) = organization_id.filter(|_| !others.is_empty()) else {
                continue;
            };
            let directory = load_directory_key_epochs(storage, organization_id, &others)?;
            let named_epoch = |user_id: &str, wrapped_for: u64| {
                let dir_epoch = directory.get(user_id).and_then(|&v| u32::try_from(v).ok());
                let hint_epoch = self.hinted_user_key_epoch(user_id);
                let epoch = match (dir_epoch, hint_epoch) {
                    (Some(a), Some(b)) => Some(a.max(b)),
                    (a, b) => a.or(b),
                }?;
                let is_known = self.verified_key_epoch(organization_id, user_id) >= Some(epoch);
                (!is_known && wrapped_for < u64::from(epoch)).then_some(epoch)
            };
            for (state, depth) in path_states(path).zip(1..) {
                let people = named_keys(state).filter(|(user_id, _)| *user_id != own_id);
                let due = people.filter_map(|(user_id, wrapped_for)| {
                    let epoch = named_epoch(user_id, wrapped_for);
                    let asked = &self.asked_people;
                    let is_due = asked.is_due(user_id, organization_id, epoch, now_ms);
                    is_due.then_some((user_id, epoch))
                });
                let due: Vec<_> = due.collect();
                if due.is_empty() || !self.may_renew(path, depth) {
                    continue;
                }
                for (user_id, named_epoch) in due {
                    if let Some(known) = found
                        .iter_mut()
                        .find(|it| it.organization_id == organization_id && it.user_id == user_id)
                    {
                        known.named_epoch = known.named_epoch.max(named_epoch);
                        continue;
                    }
                    found.push(PersonToRead {
                        organization_id: organization_id.to_owned(),
                        user_id: user_id.to_owned(),
                        named_epoch,
                        named_states: named_states(path, user_id),
                    });
                }
            }
        }
        sort_stable_by_key(&mut found, |person| person.named_epoch.is_none());
        Ok(found)
    }

    /// The folders of a verified document that have such folders on their paths, and which.
    pub(in crate::sync) fn document_folders_owed_to_people(
        &self,
        document: &Value,
    ) -> Vec<(String, Vec<OwedFolderKey>)> {
        let paths = linked_paths(document);
        let folders = paths.filter_map(|path| {
            let folder = path_states(path).last().and_then(container_id)?;
            let owed = self.folder_keys_owed_to_people(path);
            (!owed.is_empty()).then(|| (folder.to_owned(), owed))
        });
        folders.collect()
    }
}
