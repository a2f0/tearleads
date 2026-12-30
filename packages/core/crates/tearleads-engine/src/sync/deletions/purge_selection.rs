//! What the user confirmed for permanent deletion, and what of it is left to do.
//!
//! One workflow has too few requests for a large folder, so a deletion can take
//! several runs. Nothing about it is stored: a run hands back what it has not
//! reached, and the caller starts the next one with that.

use serde_json::Value;

use crate::sync::SyncError;
use crate::sync::deletions::purge_placement::ExpectedPurgePlacement;

/// A confirmed deletion of a folder, or of what is in the Trash. It is read once,
/// so that no replay and no later run takes in what was moved there since, or
/// follows a move of the folder itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PurgeSelection {
    pub(in crate::sync) root_id: String,
    pub(in crate::sync) keep_root: bool,
    pub(in crate::sync) expected: ExpectedPurgePlacement,
    /// Local ids of the documents that no run has reached.
    pub(in crate::sync) documents: Vec<String>,
    /// The folders that no run has reached, leaf first.
    pub(in crate::sync) folders: Vec<String>,
    /// How many folders documents that are still left were taken out of. A run that
    /// does nothing else hands back a different continuation by it.
    pub(in crate::sync) unlink_count: usize,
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
    pub(in crate::sync) fn required_ancestor(&self, folder: &str) -> Option<&str> {
        if folder == self.root_id {
            self.expected.root_parent_id()
        } else {
            Some(&self.root_id)
        }
    }

    /// The same deletion with only these items left, or `None` without any, after a
    /// run that took documents among them out of `unlink_count` folders.
    pub(in crate::sync) fn left_with(
        &self,
        documents: Vec<String>,
        folders: Vec<String>,
        unlink_count: usize,
    ) -> Option<Box<Self>> {
        let rest = Self {
            documents,
            folders,
            unlink_count: self.unlink_count.saturating_add(unlink_count),
            ..self.clone()
        };
        (rest.remaining_count() > 0).then(|| Box::new(rest))
    }

    /// Text for the caller to hand back unchanged to [`Self::resume`]. A run that
    /// hands back what it was started with got no further.
    #[must_use]
    pub fn continuation(&self) -> String {
        let payload = crate::json_obj! {
            "rootId": &self.root_id,
            "keepRoot": self.keep_root,
            "parentId": self.expected.root_parent_id(),
            "trashId": self.expected.trash_id(),
            "scope": self.expected.folders(),
            "documents": &self.documents,
            "folders": &self.folders,
            "unlinkCount": self.unlink_count,
        };
        serde_json::to_string(&payload).unwrap_or_default()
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
            Some(Value::String(id)) if !id.is_empty() => Ok(Some(id.clone())),
            _ => Err(invalid()),
        };
        let parent_id = optional_id("parentId")?;
        let trash_id = optional_id("trashId")?;
        let folders = ids("folders")?;
        let unlink_count = value.get("unlinkCount").and_then(Value::as_u64);
        // What a selection of this kind always has: only a Trash is emptied, it
        // stays itself, and a folder without a parent is never deleted.
        let is_whole = if keep_root {
            trash_id.as_deref() == Some(root_id) && !folders.iter().any(|id| id == root_id)
        } else {
            parent_id.is_some()
        };
        if !is_whole {
            return Err(invalid());
        }
        Ok(Self {
            root_id: root_id.to_owned(),
            keep_root,
            expected: ExpectedPurgePlacement::resumed(
                root_id.to_owned(),
                parent_id,
                trash_id,
                tearleads_core::canonical::StringSet::from_iter(ids("scope")?),
            ),
            documents: ids("documents")?,
            folders,
            unlink_count: unlink_count
                .and_then(|count| usize::try_from(count).ok())
                .ok_or_else(invalid)?,
        })
    }
}

fn ids(value: &Value, field: &str) -> Option<Vec<String>> {
    value
        .get(field)?
        .as_array()?
        .iter()
        .map(|id| id.as_str().filter(|id| !id.is_empty()).map(str::to_owned))
        .collect()
}
