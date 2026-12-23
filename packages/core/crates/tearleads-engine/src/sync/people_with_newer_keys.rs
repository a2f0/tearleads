//! Folders whose key is wrapped for a key that a person has replaced since.
//!
//! Whoever removes a device gets a new key, and the removed device keeps the earlier ones.
//! Unlike the change of a group, that carries no new folder keys, and those who write
//! further down may not be able to make one. So nothing is ever refused over this. A device
//! that can give the folder a new key does so before it writes, and writes anyway if that
//! fails.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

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

/// A folder that this user may give a new key, for people who have a newer one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct OwedFolderKey {
    pub(super) container_id: String,
    pub(super) people: NewerUserKeys,
}

/// Compares the user keys that a verified folder `state` names with those in `known`.
fn people_with_newer_keys(state: &Value, known: &StringMap<UserEncryptionTarget>) -> NewerUserKeys {
    let named = state.get("referencedUserDeviceHeads");
    let named = named.and_then(Value::as_array).into_iter().flatten();
    StringMap::from_pairs(named.filter_map(|head| {
        let user_id = head.get("userId").and_then(Value::as_str)?;
        let wrapped_for = head.get("userKeyEpoch").and_then(Value::as_u64)?;
        let newest = known.get(user_id)?.user_key_epoch;
        (wrapped_for < u64::from(newest)).then(|| (user_id.to_owned(), newest))
    }))
}

impl DefaultSyncLaneExecutor {
    /// The folders of a verified `path`, root first, that this device can give a new key
    /// for people who replaced theirs. It leaves out those that it failed to give one.
    pub(super) fn folder_keys_owed_to_people(&self, path: &Value) -> Vec<OwedFolderKey> {
        let levels = path.get("path").and_then(Value::as_array);
        let levels = levels.map_or(&[][..], Vec::as_slice);
        let user_id = &self.author().signer_user_id;
        let target = path_states(path).last().and_then(container_id);
        let target = target.unwrap_or_default();
        let mut owed = Vec::new();
        for (state, depth) in path_states(path).zip(1..) {
            let people = people_with_newer_keys(state, self.user_targets());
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
            if !self.kept_folder_keys.covers(target, container_id, &people)
                && may_write().is_ok_and(|may| may)
            {
                owed.push(OwedFolderKey {
                    container_id: container_id.to_owned(),
                    people,
                });
            }
        }
        owed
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
