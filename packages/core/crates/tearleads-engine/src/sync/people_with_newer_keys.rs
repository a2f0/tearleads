//! Folders whose key is wrapped for a key that a person has replaced since.
//!
//! Whoever removes a device gets a new key, and the removed device keeps the earlier ones.
//! Unlike the change of a group, that carries no new folder keys, and those who write
//! further down may not be able to make one. So nothing is ever refused over this. A device
//! that can give the folder a new key does so before it writes, and writes anyway if that
//! fails.
//!
//! The directory of the organization says who has a newer key. The server signs none of that,
//! so it is only a reason to read their devices, once for each number that it names.
//!
//! Sharing a folder with somebody who is in it already is different. It names their newest
//! key, so afterwards nobody can tell that a removed device opens the folder's key. See
//! [`check_named_key`].

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::org_read_model::load_directory_key_epochs;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::container::grants::container_access_level_rank;
use tearleads_core::keying::enums::ContainerAccessLevel;

use super::SyncError;
use super::container_path_access::container_path_allows_write;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_authz::extract_verified_container_path_json;
use super::mutations::UserEncryptionTarget;
use super::mutations::stale_document_folders::linked_paths;
use super::mutations::stale_levels::{container_id, path_states};

/// The people of a folder who have a newer key than it is wrapped for, and that key's
/// epoch.
pub(super) type NewerUserKeys = StringMap<u32>;

/// Folders, and for whose keys each could not be given a new one.
type KeptKeys = StringMap<NewerUserKeys>;

/// The folders that could not be given a new key. They are tried again once somebody has a
/// newer one, or after a restart.
#[derive(Debug, Clone, Default)]
pub(super) struct KeptFolderKeys {
    everywhere: KeptKeys,
    /// By the folder that this device was writing in. That one was in the way, so the folders
    /// above it may still get a key when it writes somewhere else.
    only_in: StringMap<KeptKeys>,
}

impl KeptFolderKeys {
    pub(super) fn keep(&mut self, only_in: Option<&str>, folder: OwedFolderKey) {
        let kept = match only_in {
            Some(target) => self.only_in.get_or_insert_default(target),
            None => Some(&mut self.everywhere),
        };
        if let Some(kept) = kept {
            let _ = kept.insert(folder.container_id, folder.people);
        }
    }

    /// Has the folder tried again, wherever something is written.
    pub(super) fn forget(&mut self, container_id: &str) {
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

/// The key epoch that a directory named last for each person whom this device has read since.
#[derive(Debug, Clone, Default)]
pub(super) struct FollowedDirectory(NewerUserKeys);

impl FollowedDirectory {
    pub(super) fn followed(&mut self, person: AnnouncedKey) {
        let _ = self.0.insert(person.user_id, person.key_epoch);
    }
}

/// Somebody for whom a directory names a newer key than this device knows of.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct AnnouncedKey {
    pub(super) user_id: String,
    key_epoch: u32,
    /// The states of their devices that the folders name.
    pub(super) named_states: Vec<String>,
}

/// A folder that this user may give a new key, for people who have a newer one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct OwedFolderKey {
    pub(super) container_id: String,
    pub(super) people: NewerUserKeys,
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
pub(super) fn names_older_key(state: &Value, user: &UserEncryptionTarget) -> bool {
    named_keys(state).any(|(user_id, wrapped_for)| {
        user_id == user.user_id && wrapped_for < u64::from(user.user_key_epoch)
    })
}

/// Whether `access_level` is less than what `user_id` has in a folder `state` by name.
pub(super) fn lowers_access(state: &Value, user_id: &str, access_level: &str) -> bool {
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
pub(super) fn check_named_key(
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

impl DefaultSyncLaneExecutor {
    /// The epoch of the newest key of `user_id` that this device has verified.
    fn verified_key_epoch(&self, user_id: &str) -> Option<u32> {
        let target = self.user_targets().get(user_id)?;
        Some(target.user_key_epoch)
    }

    /// The folders of a verified `path`, root first, that this device can give a new key
    /// for people who replaced theirs. It leaves out those that it failed to give one.
    pub(super) fn folder_keys_owed_to_people(&self, path: &Value) -> Vec<OwedFolderKey> {
        let target = path_states(path).last().and_then(container_id);
        let target = target.unwrap_or_default();
        self.folders_to_renew(path, |state| {
            let people = people_with_newer_keys(state, |id| self.verified_key_epoch(id));
            let is_kept = container_id(state)
                .is_some_and(|id| self.kept_folder_keys.covers(target, id, &people));
            if is_kept {
                NewerUserKeys::new()
            } else {
                people
            }
        })
    }

    /// The folders of a verified `path`, root first, that have such `people` and that this
    /// user may give a new key.
    fn folders_to_renew(
        &self,
        path: &Value,
        people: impl Fn(&Value) -> NewerUserKeys,
    ) -> Vec<OwedFolderKey> {
        let levels = path.get("path").and_then(Value::as_array);
        let levels = levels.map_or(&[][..], Vec::as_slice);
        let user_id = &self.author().signer_user_id;
        let mut owed = Vec::new();
        for (state, depth) in path_states(path).zip(1..) {
            let people = people(state);
            let Some(container_id) = container_id(state).filter(|_| !people.is_empty()) else {
                continue;
            };
            let may_write = || {
                let above = levels.get(..depth).unwrap_or(levels);
                let above =
                    extract_verified_container_path_json(&crate::json_obj! { "path": above })?;
                let above = above.as_array().map_or(&[][..], Vec::as_slice);
                container_path_allows_write(above, user_id, self.group_policies())
            };
            if may_write().is_ok_and(|may| may) {
                owed.push(OwedFolderKey {
                    container_id: container_id.to_owned(),
                    people,
                });
            }
        }
        owed
    }

    /// Whom to read before something is written in the folders of the verified `paths`: a
    /// directory says that they have a newer key than such a folder names, and this user may
    /// give it a new one. Nobody is read again for a number that was followed.
    ///
    /// # Errors
    /// Returns [`SyncError::Repo`] if the directory cannot be loaded.
    pub(super) fn people_to_read<'p, S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        paths: impl IntoIterator<Item = &'p Value>,
    ) -> Result<Vec<AnnouncedKey>, SyncError> {
        let own_id = self.author().signer_user_id.as_str();
        let mut found: Vec<AnnouncedKey> = Vec::new();
        for path in paths {
            let leaf = path_states(path).last();
            let organization_id = leaf.and_then(|state| state.get("organizationId")?.as_str());
            let mut others: Vec<&str> = path_states(path)
                .flat_map(named_keys)
                .map(|(user_id, _)| user_id)
                .filter(|&user_id| user_id != own_id)
                .collect();
            others.sort_unstable();
            others.dedup();
            let Some(organization_id) = organization_id.filter(|_| !others.is_empty()) else {
                continue;
            };
            let directory = load_directory_key_epochs(storage, organization_id, &others)?;
            let news = |user_id: &str| {
                let epoch = u32::try_from(*directory.get(user_id)?).ok()?;
                let is_known = self.verified_key_epoch(user_id) >= Some(epoch);
                let is_followed = self.followed_directory.0.get(user_id) == Some(&epoch);
                (!is_known && !is_followed).then_some(epoch)
            };
            for folder in self.folders_to_renew(path, |state| people_with_newer_keys(state, news)) {
                for (user_id, key_epoch) in folder.people.iter() {
                    if !found.iter().any(|person| person.user_id == *user_id) {
                        found.push(AnnouncedKey {
                            user_id: user_id.clone(),
                            key_epoch: *key_epoch,
                            named_states: named_states(path, user_id),
                        });
                    }
                }
            }
        }
        Ok(found)
    }

    /// The folders of a verified document that have such folders on their paths, and which.
    pub(super) fn document_folders_owed_to_people(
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
