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

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::org_read_model::load_directory_key_epochs;
use tearleads_core::canonical::{StringMap, sort_stable, sort_stable_by_key};

use crate::sync::SyncError;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::UserEncryptionTarget;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;
use crate::sync::transport::realtime::AnnouncedOrganization;
use crate::sync::trust::parse::trust_projection_parse::{
    FolderStateRef, VerifiedPaths, for_each_document_linked_path, for_each_verified_path_state,
    named_states_on_path, path_other_users, verified_path_leaf_id, verified_path_leaf_org_id,
    verified_path_org_id, verified_path_prefix_allows_write,
};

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

/// Compares the user keys that a verified folder `state` names with the `newest` of each user.
fn people_with_newer_keys(
    state: FolderStateRef<'_>,
    newest: impl Fn(&str) -> Option<u32>,
) -> NewerUserKeys {
    let mut out = NewerUserKeys::new();
    state.for_each_named_key(|user_id, wrapped_for| {
        if let Some(epoch) = newest(user_id)
            && wrapped_for < u64::from(epoch)
        {
            let _ = out.insert(user_id.to_owned(), epoch);
        }
        true
    });
    out
}

/// Whether a folder `state` names an older key of `user` than this one.
pub(in crate::sync) fn names_older_key(
    state: FolderStateRef<'_>,
    user: &UserEncryptionTarget,
) -> bool {
    let mut older = false;
    state.for_each_named_key(|user_id, wrapped_for| {
        if user_id == user.user_id && wrapped_for < u64::from(user.user_key_epoch) {
            older = true;
            return false;
        }
        true
    });
    older
}

/// Whether `access_level` is less than what `user_id` has in a folder `state` by name.
pub(in crate::sync) fn lowers_access(
    state: FolderStateRef<'_>,
    user_id: &str,
    access_level: &str,
) -> bool {
    state.lowers_access(user_id, access_level)
}

/// Refuses to share a verified folder `state` with `user` if that hides that the folder's
/// key is wrapped for an older one of theirs. Less access is never refused for that.
///
/// # Errors
/// Returns [`SyncError::ContainerKekRepairRequired`] then.
pub(in crate::sync) fn check_named_key(
    state: FolderStateRef<'_>,
    user: &UserEncryptionTarget,
    access_level: &str,
) -> Result<(), SyncError> {
    if !names_older_key(state, user) || lowers_access(state, &user.user_id, access_level) {
        return Ok(());
    }
    Err(SyncError::ContainerKekRepairRequired {
        container_id: state.container_id().unwrap_or_default().to_owned(),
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
    pub(in crate::sync) fn folder_keys_owed_to_people(
        &self,
        path: VerifiedContainerProjectionRef<'_>,
    ) -> Vec<OwedFolderKey> {
        let target = verified_path_leaf_id(path).unwrap_or_default();
        let org_id = verified_path_org_id(path).unwrap_or_default();
        let mut owed = Vec::new();
        for_each_verified_path_state(path, |state, depth| {
            let people = people_with_newer_keys(state, |id| self.verified_key_epoch(org_id, id));
            let Some(container_id) = state.container_id().filter(|_| !people.is_empty()) else {
                return;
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
        });
        owed
    }

    /// Whether this user may give the folder at `depth` of a verified `path` a new key. The
    /// root is at 1.
    fn may_renew(&self, path: VerifiedContainerProjectionRef<'_>, depth: usize) -> bool {
        let user_id = &self.author().signer_user_id;
        verified_path_prefix_allows_write(path, depth, user_id, self.group_policies())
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
    pub(in crate::sync) fn people_to_read<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        paths: VerifiedPaths<'_>,
        now_ms: u64,
    ) -> Result<Vec<PersonToRead>, SyncError> {
        let mut found: Vec<PersonToRead> = Vec::new();
        paths.try_for_each(|path| {
            self.collect_people_to_read_for_path(storage, path, now_ms, &mut found)
        })?;
        sort_stable_by_key(&mut found, |person| person.named_epoch.is_none());
        Ok(found)
    }

    #[inline(never)]
    fn collect_people_to_read_for_path<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        path: VerifiedContainerProjectionRef<'_>,
        now_ms: u64,
        found: &mut Vec<PersonToRead>,
    ) -> Result<(), SyncError> {
        let own_id = self.author().signer_user_id.as_str();
        let organization_id = verified_path_leaf_org_id(path);
        let mut others = path_other_users(path, own_id);
        sort_stable(&mut others);
        others.dedup();
        let Some(organization_id) = organization_id.filter(|_| !others.is_empty()) else {
            return Ok(());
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
        for_each_verified_path_state(path, |state, depth| {
            let mut due = Vec::new();
            state.for_each_named_key(|user_id, wrapped_for| {
                if user_id != own_id {
                    let epoch = named_epoch(user_id, wrapped_for);
                    if self
                        .asked_people
                        .is_due(user_id, organization_id, epoch, now_ms)
                    {
                        due.push((user_id, epoch));
                    }
                }
                true
            });
            if due.is_empty() || !self.may_renew(path, depth) {
                return;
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
                    named_states: named_states_on_path(path, user_id),
                });
            }
        });
        Ok(())
    }

    /// The folders of a verified document that have such folders on their paths, and which.
    pub(in crate::sync) fn document_folders_owed_to_people(
        &self,
        document: VerifiedDocumentHeadRef<'_>,
    ) -> Vec<(String, Vec<OwedFolderKey>)> {
        let mut folders = Vec::new();
        for_each_document_linked_path(document, |path| {
            if let Some(folder) = verified_path_leaf_id(path) {
                let owed = self.folder_keys_owed_to_people(path);
                if !owed.is_empty() {
                    folders.push((folder.to_owned(), owed));
                }
            }
        });
        folders
    }
}
