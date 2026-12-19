//! One run of a confirmed deletion, and what this device showed during it.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, get_document_projection, list_document_container_links,
};

use super::SyncError;
use super::mutations::collect_subtree_containers_leaf_first;
use super::purge_placement::{ExpectedPurgePlacement, PlacementLinks, enclosing_trash};
use super::purge_selection::PurgeSelection;

/// One run of a confirmed deletion.
///
/// A move made on this device that is not sent yet is in no signed path, so only
/// the local rows tell that the user has taken something out. They can change
/// while the server answers, and a workflow starts over after every answer. So
/// what they said is remembered by how many requests the run had sent: a move
/// counts for every request after it, and changes none that was sent before it.
#[derive(Debug, Clone)]
pub struct PurgeRun {
    selection: PurgeSelection,
    places: RefCell<BTreeMap<usize, Arc<ExpectedPurgePlacement>>>,
    documents: RefCell<BTreeMap<(usize, String), Option<ShownDocument>>>,
}

/// Where this device shows a document of the selection.
#[derive(Debug, Clone)]
pub(super) struct ShownDocument {
    /// The expected place with only the folders that are still shown in it.
    pub(super) expected: Arc<ExpectedPurgePlacement>,
    /// `None` for a document that was never sent.
    pub(super) document_id: Option<String>,
    pub(super) folder: Option<String>,
    /// It is in none of the folders that are left to delete from.
    pub(super) is_taken_out: bool,
    /// It is in a folder outside the selection, perhaps besides one inside.
    pub(super) is_elsewhere: bool,
    pub(super) has_several_links: bool,
}

impl PurgeRun {
    /// Starts a run over everything that is left of `selection`.
    #[must_use]
    pub const fn new(selection: PurgeSelection) -> Self {
        Self {
            selection,
            places: RefCell::new(BTreeMap::new()),
            documents: RefCell::new(BTreeMap::new()),
        }
    }

    /// What this run was started with.
    #[must_use]
    pub const fn selection(&self) -> &PurgeSelection {
        &self.selection
    }

    /// The expected place, with only the folders that this device showed in it
    /// when `requests` requests were sent.
    pub(super) fn place_at<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        requests: usize,
    ) -> Result<Arc<ExpectedPurgePlacement>, SyncError> {
        let mut places = self.places.borrow_mut();
        if let Some(known) = places.get(&requests) {
            return Ok(Arc::clone(known));
        }
        let now = self.shown_place(storage)?;
        let place = match places.values().next_back() {
            Some(last) if **last == now => Arc::clone(last),
            _ => Arc::new(now),
        };
        let _ = places.insert(requests, Arc::clone(&place));
        Ok(place)
    }

    /// Where this device showed a document when `requests` requests were sent, or
    /// `None` if its rows were gone.
    pub(super) fn document_at<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        requests: usize,
        local_id: &str,
    ) -> Result<Option<ShownDocument>, SyncError> {
        let key = (requests, local_id.to_owned());
        if let Some(known) = self.documents.borrow().get(&key) {
            return Ok(known.clone());
        }
        let shown = match get_document_projection(storage, local_id)? {
            Some(row) => {
                let expected = self.place_at(storage, requests)?;
                Some(ShownDocument::of(storage, row, expected)?)
            }
            None => None,
        };
        let _ = self.documents.borrow_mut().insert(key, shown.clone());
        Ok(shown)
    }

    fn shown_place<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<ExpectedPurgePlacement, SyncError> {
        let PurgeSelection {
            root_id, expected, ..
        } = &self.selection;
        let mut folders = BTreeSet::new();
        let root = get_container(storage, root_id)?;
        // A folder around the selected one can have been restored as well.
        if root.is_some_and(|root| root.parent_id.as_deref() == expected.root_parent_id())
            && enclosing_trash(storage, root_id)?.as_deref() == expected.trash_id()
        {
            let (_, shown) = collect_subtree_containers_leaf_first(storage, root_id, false)?;
            folders = tearleads_core::canonical::collect_btree_set(shown.into_iter().map(|c| c.id));
            folders.retain(|id| expected.folders().contains(id));
        }
        Ok(expected.narrowed_to(folders))
    }
}

impl ShownDocument {
    fn of<S: StoragePort + ?Sized>(
        storage: &mut S,
        row: DocumentProjectionRecord,
        expected: Arc<ExpectedPurgePlacement>,
    ) -> Result<Self, SyncError> {
        let document_id = row.document_id.filter(|id| !id.is_empty());
        let links = match &document_id {
            Some(id) => list_document_container_links(storage, id)?,
            None => Vec::new(),
        };
        let is_inside = |folder: &String| expected.folders().contains(folder);
        Ok(Self {
            is_taken_out: !row.container_id.iter().chain(&links).any(is_inside),
            is_elsewhere: !links.iter().all(is_inside),
            has_several_links: links.len() > 1,
            folder: row.container_id,
            document_id,
            expected,
        })
    }

    /// Whether the document was shown elsewhere and `links`, its signed ones, are
    /// in no selected folder, not even in one below the wrong parent.
    pub(super) fn is_signed_elsewhere_only(&self, links: &PlacementLinks) -> bool {
        let stays = links
            .outside
            .iter()
            .any(|id| self.expected.folders().contains(id));
        self.is_elsewhere && !links.outside.is_empty() && !stays
    }
}
