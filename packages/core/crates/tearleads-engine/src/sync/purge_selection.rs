//! What the user confirmed for permanent deletion, and what of it is left to do.
//!
//! One workflow has too few requests for a large folder, so a deletion can take
//! several runs. Nothing about it is stored: a run hands back what it has not
//! reached, and the caller starts the next one with that.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{DocumentProjectionRecord, list_document_container_links};

use super::SyncError;
use super::mutations::collect_subtree_containers_leaf_first;
use super::purge_placement::ExpectedPurgePlacement;

/// A confirmed deletion of a folder, or of what is in the Trash. It is read once,
/// so that no replay and no later run takes in what was moved there since, or
/// follows a move of the folder itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PurgeSelection {
    pub(super) root_id: String,
    pub(super) keep_root: bool,
    pub(super) expected: ExpectedPurgePlacement,
    /// Local ids of the documents that no run has reached.
    pub(super) documents: Vec<String>,
    /// The folders that no run has reached, leaf first.
    pub(super) folders: Vec<String>,
}

impl PurgeSelection {
    /// Whether only the content goes, as when the Trash is emptied.
    #[must_use]
    pub const fn keeps_root(&self) -> bool {
        self.keep_root
    }

    /// How many documents and folders no run has reached.
    #[must_use]
    pub const fn remaining_count(&self) -> usize {
        self.documents.len() + self.folders.len()
    }

    /// The folder that the API has to find above this one to delete it.
    pub(super) fn required_ancestor(&self, folder: &str) -> Option<&str> {
        if folder == self.root_id {
            self.expected.root_parent_id()
        } else {
            Some(&self.root_id)
        }
    }

    /// The selected folders that this device still shows where they were selected.
    /// A move made here that is not sent yet is in no signed path, so only the
    /// local rows can tell that the user has taken something out since.
    pub(super) fn folders_still_shown<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<BTreeSet<String>, SyncError> {
        let root = get_container(storage, &self.root_id)?;
        if root.is_none_or(|root| root.parent_id.as_deref() != self.expected.root_parent_id()) {
            return Ok(BTreeSet::new());
        }
        let (_, shown) = collect_subtree_containers_leaf_first(storage, &self.root_id, false)?;
        let mut ids = tearleads_core::canonical::collect_btree_set(shown.into_iter().map(|c| c.id));
        ids.retain(|id| self.expected.folders().contains(id));
        Ok(ids)
    }

    /// The same deletion with only these items left, or `None` without any.
    pub(super) fn left_with(&self, documents: Vec<String>, folders: Vec<String>) -> Option<Self> {
        let rest = Self {
            documents,
            folders,
            ..self.clone()
        };
        (rest.remaining_count() > 0).then_some(rest)
    }

    /// Text for the caller to hand back unchanged to [`Self::resume`].
    #[must_use]
    pub fn continuation(&self) -> String {
        json!({
            "rootId": self.root_id,
            "keepRoot": self.keep_root,
            "parentId": self.expected.root_parent_id(),
            "trashId": self.expected.trash_id(),
            "scope": self.expected.folders(),
            "documents": self.documents,
            "folders": self.folders,
        })
        .to_string()
    }

    /// Reads what [`Self::continuation`] wrote for the same command.
    ///
    /// # Errors
    /// Returns [`SyncError`] if it is malformed or belongs to another deletion.
    pub fn resume(continuation: &str, root_id: &str, keep_root: bool) -> Result<Self, SyncError> {
        let invalid = || SyncError::protocol("continuation does not belong to this deletion");
        let value: Value = serde_json::from_str(continuation).map_err(|_| invalid())?;
        let from = value.get("rootId").and_then(Value::as_str);
        let kept = value.get("keepRoot").and_then(Value::as_bool);
        if from != Some(root_id) || kept != Some(keep_root) {
            return Err(invalid());
        }
        let ids = |field: &str| ids(&value, field).ok_or_else(invalid);
        let optional_id = |field: &str| match value.get(field) {
            Some(Value::Null) => Ok(None),
            Some(Value::String(id)) => Ok(Some(id.clone())),
            _ => Err(invalid()),
        };
        Ok(Self {
            root_id: root_id.to_owned(),
            keep_root,
            expected: ExpectedPurgePlacement::resumed(
                root_id.to_owned(),
                optional_id("parentId")?,
                optional_id("trashId")?,
                tearleads_core::canonical::collect_btree_set(ids("scope")?),
            ),
            documents: ids("documents")?,
            folders: ids("folders")?,
        })
    }
}

/// Where this device shows a document.
#[derive(Debug, Clone, Copy)]
pub(super) struct ShownPlace {
    /// Whether one of its folders is not in the selection, or not any more.
    pub(super) elsewhere: bool,
    /// Whether it is in more than one folder.
    pub(super) linked: bool,
}

impl ShownPlace {
    pub(super) fn of<S: StoragePort + ?Sized>(
        storage: &mut S,
        document: &DocumentProjectionRecord,
        selected: &BTreeSet<String>,
    ) -> Result<Self, SyncError> {
        let mut folders = match document.document_id.as_deref() {
            Some(id) => list_document_container_links(storage, id)?,
            None => Vec::new(),
        };
        if folders.is_empty() {
            folders.extend(document.container_id.clone());
        }
        Ok(Self {
            elsewhere: folders.iter().any(|id| !selected.contains(id)),
            linked: folders.len() > 1,
        })
    }
}

fn ids(value: &Value, field: &str) -> Option<Vec<String>> {
    value
        .get(field)?
        .as_array()?
        .iter()
        .map(|id| id.as_str().map(str::to_owned))
        .collect()
}
