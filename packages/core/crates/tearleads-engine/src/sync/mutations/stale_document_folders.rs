//! Which of the folders that a document is in need new keys on their paths.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;

use super::super::SyncError;
use super::GroupPrincipalPolicyRef;
use super::stale_levels::{StaleLevels, container_id, path_states};

/// The folders of a document that a repair starts from.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct StaleDocumentFolders {
    /// The folders that the document is in, if a key on their path is outdated. They are
    /// repaired from the root down: a new key above leaves every folder below outdated.
    pub(crate) linked: Vec<String>,
    /// The topmost folder with an outdated key on the first of those paths.
    pub(crate) first_outdated: Option<String>,
    /// [`StaleLevels::newer_group_keys`] of all paths.
    pub(crate) newer_group_keys: StringMap<u64>,
}

impl StaleDocumentFolders {
    /// [`StaleLevels::of`] for every path of a verified document projection: also one that
    /// this user cannot open.
    ///
    /// # Errors
    /// Returns the errors of [`StaleLevels::of`].
    pub(crate) fn of<S: StoragePort + ?Sized>(
        storage: &mut S,
        doc_projection: &Value,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        Self::on_paths(doc_projection, &mut |path| {
            StaleLevels::of(storage, path, groups)
        })
    }

    /// [`Self::of`] with `groups` that were just compared with what this device has
    /// verified.
    #[cfg(test)]
    pub(crate) fn compared_with(
        doc_projection: &Value,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        Self::on_paths(doc_projection, &mut |path| {
            StaleLevels::compared_with(path, groups)
        })
    }

    fn on_paths(
        doc_projection: &Value,
        levels_of: &mut dyn FnMut(&Value) -> Result<StaleLevels, SyncError>,
    ) -> Result<Self, SyncError> {
        let mut all = Self::default();
        for path in linked_paths(doc_projection) {
            let stale = levels_of(path)?;
            let Some(outdated) = stale.container_ids.into_iter().next() else {
                continue;
            };
            let folder = path_states(path).last().and_then(container_id);
            let folder = folder.unwrap_or(&outdated).to_owned();
            if !all.linked.contains(&folder) {
                all.linked.push(folder);
            }
            all.first_outdated.get_or_insert(outdated);
            all.newer_group_keys.extend(stale.newer_group_keys);
        }
        Ok(all)
    }
}

/// The paths that a document's keys are wrapped for.
pub(crate) fn linked_paths(doc_projection: &Value) -> impl Iterator<Item = &Value> {
    let paths = ["authorizingContainerPaths", "linkedContainerPublicPaths"].into_iter();
    let paths = paths.filter_map(|field| doc_projection.get(field)?.as_array());
    paths.flatten()
}
