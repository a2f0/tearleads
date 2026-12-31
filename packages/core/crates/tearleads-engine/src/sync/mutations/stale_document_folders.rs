//! Which of the folders that a document is in need new keys on their paths.

use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;

use super::super::SyncError;
use super::GroupPrincipalPolicyRef;
pub(crate) use super::codec::wraps_parse::linked_paths;
use super::projection_verify::DocumentProjectionWire;
use super::stale_levels::StaleLevels;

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
        doc_projection: DocumentProjectionWire<'_>,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let mut all = Self::default();
        for path in doc_projection.linked_container_paths() {
            let stale = StaleLevels::of(storage, path, groups)?;
            let Some(outdated) = stale.container_ids.into_iter().next() else {
                continue;
            };
            let folder = path.leaf_container_id().unwrap_or(&outdated).to_owned();
            if !all.linked.contains(&folder) {
                all.linked.push(folder);
            }
            all.first_outdated.get_or_insert(outdated);
            all.newer_group_keys.extend(stale.newer_group_keys);
        }
        Ok(all)
    }
}
