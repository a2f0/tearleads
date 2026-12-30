//! One run of a confirmed deletion, and what this device showed during it.

use std::cell::RefCell;
use std::sync::Arc;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, get_document_projection, list_document_container_links,
};
use tearleads_client::repos::listed_places::list_folders_in_doubt;
use tearleads_client::repos::tombstone_holds::list_shown_document_container_links;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::deletions::purge_placement::{
    ExpectedPurgePlacement, PlacementLinks, enclosing_trash,
};
use crate::sync::deletions::purge_selection::PurgeSelection;
use crate::sync::mutations::{collect_subtree_containers_leaf_first, local_container_content};

/// One run of a confirmed deletion.
///
/// A move made on this device that is not sent yet is in no signed path, so only
/// the local rows tell that the user has taken something out. They can change
/// while the server answers, and a workflow starts over after every answer. So
/// what they said is remembered by how many requests the run had sent: a move
/// counts for every request after it, and changes none that was sent before it.
/// What is removed here without a request is removed again each time the workflow
/// starts over, so there the rows decide as they are: see [`Self::place_now`].
#[derive(Debug, Clone)]
pub struct PurgeRun {
    selection: PurgeSelection,
    places: RefCell<Vec<(usize, Arc<ExpectedPurgePlacement>)>>,
    documents: RefCell<StringMap<Option<ShownDocument>>>,
    sent: RefCell<StringMap<Option<bool>>>,
    deletable: RefCell<StringMap<Option<bool>>>,
}

/// Where this device shows a document of the selection.
#[derive(Debug, Clone)]
pub(in crate::sync) struct ShownDocument {
    /// The expected place with only the folders that are still shown in it.
    pub(in crate::sync) expected: Arc<ExpectedPurgePlacement>,
    /// `None` for a document that was never sent.
    pub(in crate::sync) document_id: Option<String>,
    /// Where it is, or the folder that decides for that one if it was never sent.
    pub(in crate::sync) folder: Option<String>,
    /// None of the folders that are left to delete from shows it.
    pub(in crate::sync) is_taken_out: bool,
    /// It is in a folder outside the selection, perhaps besides one inside. One that a
    /// listing hides it in counts as well: in doubt, nothing is purged.
    pub(in crate::sync) is_elsewhere: bool,
    pub(in crate::sync) has_several_links: bool,
}

/// What `known` holds for this number of requests and this item, or what `read`
/// finds now, which is remembered from then on.
fn remembered<V: Clone>(
    known: &RefCell<StringMap<V>>,
    (requests, item): (usize, &str),
    read: impl FnOnce() -> Result<V, SyncError>,
) -> Result<V, SyncError> {
    let key = format!("{requests}:{item}");
    if let Some(value) = known.borrow().get(&key) {
        return Ok(value.clone());
    }
    let value = read()?;
    let _ = known.borrow_mut().insert(key, value.clone());
    Ok(value)
}

impl PurgeRun {
    /// Starts a run over everything that is left of `selection`.
    #[must_use]
    pub const fn new(selection: PurgeSelection) -> Self {
        Self {
            selection,
            places: RefCell::new(Vec::new()),
            documents: RefCell::new(StringMap::new()),
            sent: RefCell::new(StringMap::new()),
            deletable: RefCell::new(StringMap::new()),
        }
    }

    /// What this run was started with.
    #[must_use]
    pub const fn selection(&self) -> &PurgeSelection {
        &self.selection
    }

    /// The expected place, with only the folders that this device showed in it
    /// when `requests` requests were sent.
    pub(in crate::sync) fn place_at<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        requests: usize,
    ) -> Result<Arc<ExpectedPurgePlacement>, SyncError> {
        let mut places = self.places.borrow_mut();
        if let Some((_, known)) = places.iter().find(|(at, _)| *at == requests) {
            return Ok(Arc::clone(known));
        }
        let now = self.place_now(storage)?;
        let place = match places.last() {
            Some((_, last)) if **last == now => Arc::clone(last),
            _ => Arc::new(now),
        };
        places.push((requests, Arc::clone(&place)));
        Ok(place)
    }

    /// Where this device showed a document when `requests` requests were sent, or
    /// `None` if its rows were gone.
    pub(in crate::sync) fn document_at<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        requests: usize,
        local_id: &str,
    ) -> Result<Option<ShownDocument>, SyncError> {
        remembered(&self.documents, (requests, local_id), || {
            let Some(row) = get_document_projection(storage, local_id)? else {
                return Ok(None);
            };
            let expected = self.place_at(storage, requests)?;
            ShownDocument::of(storage, row, expected).map(Some)
        })
    }

    /// Whether a folder had been sent when `requests` requests were sent, or
    /// `None` if its row was gone.
    pub(in crate::sync) fn was_sent_at<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        requests: usize,
        folder: &str,
    ) -> Result<Option<bool>, SyncError> {
        remembered(&self.sent, (requests, folder), || {
            Ok(get_container(storage, folder)?.map(|row| row.server_created_at.is_some()))
        })
    }

    /// Whether a folder was in its place and held nothing when `requests` requests
    /// were sent. To be asked only once the folders in it had their turn: deleting
    /// one that was never sent takes no request.
    pub(in crate::sync) fn is_deletable_at<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        requests: usize,
        folder: &str,
    ) -> Result<bool, SyncError> {
        let is_deletable = remembered(&self.deletable, (requests, folder), || {
            let is_in_place = self.place_at(storage, requests)?.folders().contains(folder);
            Ok(Some(
                is_in_place && local_container_content(storage, folder)?.is_none(),
            ))
        })?;
        Ok(is_deletable == Some(true))
    }

    /// Whether a document that was never sent may still go: it is in `now`, where
    /// `folder` still decides for it, and no copy of it is on the server. One whose
    /// rows are gone needs nothing.
    pub(in crate::sync) fn is_unsent_in<S: StoragePort + ?Sized>(
        storage: &mut S,
        local_id: &str,
        folder: &str,
        now: &Arc<ExpectedPurgePlacement>,
    ) -> Result<bool, SyncError> {
        let Some(row) = get_document_projection(storage, local_id)? else {
            return Ok(true);
        };
        let shown = ShownDocument::of(storage, row, Arc::clone(now))?;
        let is_there = !shown.is_taken_out && shown.folder.as_deref() == Some(folder);
        Ok(is_there && shown.document_id.is_none())
    }

    /// The expected place, with only the folders that this device shows in it now.
    pub(in crate::sync) fn place_now<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<ExpectedPurgePlacement, SyncError> {
        let PurgeSelection {
            root_id, expected, ..
        } = &self.selection;
        let mut folders = StringSet::new();
        let root = get_container(storage, root_id)?;
        // A folder around the selected one can have been restored as well.
        if root.is_some_and(|root| root.parent_id.as_deref() == expected.root_parent_id())
            && enclosing_trash(storage, root_id)?.as_deref() == expected.trash_id()
        {
            let (_, shown) = collect_subtree_containers_leaf_first(storage, root_id, false)?;
            let in_doubt = list_folders_in_doubt(storage)?;
            let mut shown: Vec<String> = shown.into_iter().map(|folder| folder.id).collect();
            shown.retain(|id| expected.folders().contains(id) && !in_doubt.contains(id));
            folders = tearleads_core::canonical::StringSet::from_iter(shown);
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
        let (links, shown) = match &document_id {
            Some(id) => (
                list_document_container_links(storage, id)?,
                list_shown_document_container_links(storage, id)?,
            ),
            None => (Vec::new(), Vec::new()),
        };
        let is_inside = |folder: &String| expected.folders().contains(folder);
        let is_taken_out = !row.container_id.iter().chain(&shown).any(is_inside);
        let folder = match row.container_id {
            Some(folder) if document_id.is_none() => {
                Some(expected.nearest_sent_folder(storage, folder)?)
            }
            folder => folder,
        };
        Ok(Self {
            is_taken_out,
            is_elsewhere: !links.iter().all(is_inside),
            has_several_links: links.len() > 1,
            folder,
            document_id,
            expected,
        })
    }

    /// Whether the document was shown elsewhere and `links`, its signed ones, are
    /// in no selected folder, not even in one below the wrong parent.
    pub(in crate::sync) fn is_signed_elsewhere_only(&self, links: &PlacementLinks) -> bool {
        let stays = links
            .outside
            .iter()
            .any(|id| self.expected.folders().contains(id));
        self.is_elsewhere && !links.outside.is_empty() && !stays
    }
}
