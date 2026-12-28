//! Where a document must still be for its permanent deletion to go ahead.
//!
//! The local rows that start a deletion can be out of date, and nothing signs
//! the folder listings they come from. So they only say what the user chose;
//! the signed head and the signed folder path decide whether it still holds,
//! and whether the folder shown as the Trash is one.

use std::sync::OnceLock;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::{ContainerRecord, get_container};
use tearleads_client::repos::documents::get_document_projection;
use tearleads_client::repos::tombstone_holds::list_shown_document_container_links;
use tearleads_client::sync::purge_placement_decisions::{
    FolderPurgeHoldCheck, RootTrashCheckPlan, decide_folder_purge_hold, decide_root_trash_check,
    document_remains_in_purge_selection, purge_placement_path_holds,
};
use tearleads_core::canonical::StringSet;

use super::SyncError;
use super::document_link_set_bundle::parse_doc_link_state;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_trust::fetch_and_verify_container_projection;
use super::http::SyncHttpClient;
use super::mutations::{is_trash_container, is_trash_slot};
use super::projections_citations::HeldProjectionCitations;
use super::purge::CommittedDocumentPurge;
use super::step_doc_purge::RecoverDocumentPurgeStep;
use super::step_http::run_step_machine_blocking;
use super::step_projection_checkpoints::record_keying_security_incident;

/// What became of a document that the user asked to delete permanently.
#[derive(Debug, Clone)]
pub enum DocumentPurgeOutcome {
    /// Deleted, with a verified proof.
    Purged(Box<CommittedDocumentPurge>),
    /// Nothing was signed: the document is no longer where it was selected.
    Kept,
}

/// The place that the user selected for permanent deletion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedPurgePlacement {
    folders: StringSet,
    /// The selected folder and the parent it was selected under.
    root: Option<(String, Option<String>)>,
    /// The Trash that the selection is in.
    trash_id: Option<String>,
    /// How many requests a purge of one document had sent when it was let go. The
    /// workflow starts over after every answer, and must not stop then any more.
    let_go_at: OnceLock<usize>,
}

/// A document's signed links, split by [`ExpectedPurgePlacement`].
pub(super) struct PlacementLinks {
    pub(super) inside: Vec<String>,
    pub(super) outside: Vec<String>,
}

impl PlacementLinks {
    /// Every folder that the verified head names, those in the selection first.
    pub(super) fn all(&self) -> impl Iterator<Item = &String> {
        self.inside.iter().chain(&self.outside)
    }

    /// The folder to show the document in: one that this device can read, or
    /// else the first of the head, which is what ordinary sync shows.
    pub(super) fn shown_first<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<Option<&String>, RepoError> {
        for folder in self.all() {
            if get_container(storage, folder)?.is_some() {
                return Ok(Some(folder));
            }
        }
        Ok(self.all().next())
    }
}

impl ExpectedPurgePlacement {
    /// Everything below `root`, as far as this device knows.
    ///
    /// # Errors
    /// Returns [`RepoError`] on SQLite failure.
    pub(super) fn subtree<S: StoragePort + ?Sized>(
        storage: &mut S,
        root: &ContainerRecord,
        folders: StringSet,
    ) -> Result<Self, RepoError> {
        Ok(Self {
            folders,
            root: Some((root.id.clone(), root.parent_id.clone())),
            trash_id: enclosing_trash(storage, &root.id)?,
            let_go_at: OnceLock::new(),
        })
    }

    /// What [`Self::subtree`] read for an earlier run of the same deletion.
    pub(super) const fn resumed(
        root_id: String,
        parent_id: Option<String>,
        trash_id: Option<String>,
        folders: StringSet,
    ) -> Self {
        Self {
            folders,
            root: Some((root_id, parent_id)),
            trash_id,
            let_go_at: OnceLock::new(),
        }
    }

    /// One document, in the folders where this device shows it. The first folder is
    /// never one that hides it, so one in Recovery is expected nowhere, and stays.
    ///
    /// # Errors
    /// Returns [`RepoError`] on SQLite failure.
    pub fn document<S: StoragePort + ?Sized>(
        storage: &mut S,
        local_id: &str,
        document_id: &str,
    ) -> Result<Self, RepoError> {
        let mut folders = tearleads_core::canonical::StringSet::from_iter(
            list_shown_document_container_links(storage, document_id)?,
        );
        if folders.is_empty()
            && let Some(primary) =
                get_document_projection(storage, local_id)?.and_then(|p| p.container_id)
        {
            folders.insert(primary);
        }
        let mut trash_id = None;
        for folder in &folders {
            trash_id = enclosing_trash(storage, folder)?;
            if trash_id.is_some() {
                break;
            }
        }
        Ok(Self {
            folders,
            root: None,
            trash_id,
            let_go_at: OnceLock::new(),
        })
    }

    /// The same place for one document, or none if this device shows it in no expected
    /// folder or in another one by now, when `requests` requests were sent: the user or a
    /// listing can have taken it out while the server answered.
    pub(super) fn of_document_at<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        (requests, local_id, document_id): (usize, &str, &str),
    ) -> Result<Self, RepoError> {
        if self.let_go_at.get() != Some(&requests) {
            let now = Self::document(storage, local_id, document_id)?.folders;
            if !document_remains_in_purge_selection(
                now.is_empty(),
                now.iter().all(|folder| self.folders.contains(folder)),
            ) {
                return Ok(self.narrowed_to(StringSet::new()));
            }
            let _ = self.let_go_at.set(requests);
        }
        Ok(self.clone())
    }

    pub(super) const fn folders(&self) -> &StringSet {
        &self.folders
    }

    /// The parent that the selected folder was selected under.
    pub(super) fn root_parent_id(&self) -> Option<&str> {
        self.root.as_ref()?.1.as_deref()
    }

    /// The same place with only these of its folders left to delete from. The
    /// others keep their documents, as if they were never selected.
    pub(super) fn narrowed_to(&self, folders: StringSet) -> Self {
        Self {
            folders,
            ..self.clone()
        }
    }

    /// The Trash that the selection was shown in.
    pub(super) fn trash_id(&self) -> Option<&str> {
        self.trash_id.as_deref()
    }

    /// Splits the links of a verified head. A folder counts as inside only if
    /// its signed path still runs through the selection, so a folder that was
    /// restored, or only listed here, keeps its documents.
    pub(super) fn split_links(&self, projection: &Value) -> Result<PlacementLinks, SyncError> {
        let (inside, outside) = parse_doc_link_state(projection)?
            .current_linked
            .into_iter()
            .partition(|folder| {
                self.folders.contains(folder)
                    && signed_path(projection, folder).is_some_and(|path| self.holds(path))
            });
        Ok(PlacementLinks { inside, outside })
    }

    fn holds(&self, path: &[Value]) -> bool {
        let passes = |id: &str, is_expected: &dyn Fn(&Value) -> bool| {
            path.iter()
                .filter_map(|bundle| bundle.get("state"))
                .any(|state| text(state, "containerId") == Some(id) && is_expected(state))
        };
        let (expects_root, root_matches) = match &self.root {
            Some((id, parent)) => (
                true,
                passes(id, &|state| {
                    text(state, "parentContainerId") == parent.as_deref()
                }),
            ),
            None => (false, false),
        };
        let (expects_trash, trash_matches) = match &self.trash_id {
            Some(id) => (true, passes(id, &is_signed_trash)),
            None => (false, false),
        };
        purge_placement_path_holds(expects_root, root_matches, expects_trash, trash_matches)
    }

    /// The folder whose signed path decides for what is in `folder`: one that was
    /// never sent goes by the folder it is in, up to the selected one.
    pub(super) fn nearest_sent_folder<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        folder: String,
    ) -> Result<String, RepoError> {
        let mut seen = StringSet::new();
        let mut id = folder;
        while let Some(container) = get_container(storage, &id)? {
            let is_root = self.root.as_ref().is_some_and(|(root, _)| *root == id);
            if is_root || container.server_created_at.is_some() {
                break;
            }
            let Some(parent) = container.parent_id.filter(|_| seen.insert(id.clone())) else {
                break;
            };
            id = parent;
        }
        Ok(id)
    }

    /// Whether `folder` is still in the selection by its own signed path. This
    /// decides for what has no signed links: a document that was never sent. A
    /// selected folder that was never sent has no signed path and is in its place.
    /// `was_sent` is `None` if this device has no row of the folder any more.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn holds_folder<S, H, K>(
        &self,
        exec: &mut DefaultSyncLaneExecutor,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        held: &mut HeldProjectionCitations,
        folder: &str,
        was_sent: Option<bool>,
        now_iso: &str,
    ) -> Result<bool, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        match decide_folder_purge_hold(
            was_sent,
            self.root.as_ref().is_some_and(|(root, _)| root == folder),
        ) {
            FolderPurgeHoldCheck::Refuse => Ok(false),
            FolderPurgeHoldCheck::AllowUnsentRoot => Ok(true),
            FolderPurgeHoldCheck::VerifySignedProjection => {
                let current = fetch_and_verify_container_projection(
                    exec, storage, client, held, folder, now_iso,
                )?;
                Ok(self.holds_projection(&current))
            }
        }
    }

    /// Whether the selected folder is in a signed Trash, if this device shows
    /// it in one. The deletion of a folder is signed for the place that it has,
    /// whatever that is, so it has to be known before.
    pub(super) fn root_is_in_signed_trash<S, H, K>(
        &self,
        exec: &mut DefaultSyncLaneExecutor,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        held: &mut HeldProjectionCitations,
        root_was_sent: Option<bool>,
        now_iso: &str,
    ) -> Result<bool, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let root_id = self.root.as_ref().map(|(root, _)| root.as_str());
        let root_is_trash = root_id.is_some() && root_id == self.trash_id.as_deref();
        let cached = if root_is_trash && let Some(root) = root_id {
            exec.cached_container_projection(storage, root)?
        } else {
            None
        };
        match decide_root_trash_check(
            root_id.is_some(),
            self.trash_id.is_some(),
            root_is_trash,
            cached.is_some(),
        ) {
            RootTrashCheckPlan::NoTrashConstraint => Ok(true),
            RootTrashCheckPlan::UseCachedTrashProjection => {
                Ok(cached.is_some_and(|known| self.holds_projection(known)))
            }
            RootTrashCheckPlan::FetchAndVerifyRoot => {
                let Some(root) = root_id else {
                    return Ok(false);
                };
                self.holds_folder(exec, storage, client, held, root, root_was_sent, now_iso)
            }
        }
    }

    fn holds_projection(&self, container_projection: &Value) -> bool {
        container_projection
            .get("path")
            .and_then(Value::as_array)
            .is_some_and(|path| self.holds(path))
    }
}

/// The stored slot comes from an unsigned listing, so it cannot say this.
fn is_signed_trash(state: &Value) -> bool {
    text(state, "systemSlot")
        .zip(text(state, "organizationId"))
        .is_some_and(|(slot, organization_id)| is_trash_slot(slot, organization_id))
}

fn text<'a>(state: &'a Value, field: &str) -> Option<&'a str> {
    state.get(field).and_then(Value::as_str)
}

fn signed_path<'a>(projection: &'a Value, folder: &str) -> Option<&'a [Value]> {
    projection
        .get("authorizingContainerPaths")?
        .as_array()?
        .iter()
        .filter_map(|entry| entry.get("path")?.as_array())
        .find(|path| {
            path.last()
                .and_then(|leaf| text(leaf.get("state")?, "containerId"))
                == Some(folder)
        })
        .map(Vec::as_slice)
}

pub(super) fn enclosing_trash<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder: &str,
) -> Result<Option<String>, RepoError> {
    let mut seen = StringSet::new();
    let mut next = Some(folder.to_owned());
    while let Some(id) = next {
        let Some(container) = get_container(storage, &id)? else {
            break;
        };
        if is_trash_container(&container) {
            return Ok(Some(id));
        }
        next = container.parent_id.filter(|_| seen.insert(id));
    }
    Ok(None)
}

/// Settles a document that the server says is gone. That answer is unsigned, so
/// only a verified purge proof counts: it removes the local copy, or moves one
/// with unsent changes to Recovery. Returns whether there was such a proof.
/// Without one, the copy stays, and a proof that was refused is recorded as the
/// document's own sync records it.
#[allow(clippy::too_many_arguments)]
pub(super) fn settle_document_reported_gone<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    local_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut step = RecoverDocumentPurgeStep::new(
        "documents".to_owned(),
        local_id.to_owned(),
        document_id.to_owned(),
    );
    let mut warmed_users = StringSet::new();
    match run_step_machine_blocking(
        exec,
        storage,
        client,
        crypto,
        rng,
        held,
        now_iso,
        |deps, incoming| step.step(deps, incoming, &mut warmed_users),
    ) {
        Ok(_) => Ok(true),
        Err(ref err)
            if err.is_http_status(404)
                || matches!(
                    err,
                    SyncError::MissingPurgeProof
                        | SyncError::Keying(_)
                        | SyncError::Crypto(_)
                        | SyncError::Protocol(_)
                        | SyncError::Repo(
                            RepoError::RollbackDetected(_) | RepoError::EquivocationDetected(_),
                        )
                ) =>
        {
            record_keying_security_incident(
                storage,
                Some(client.api_origin()),
                "document.sync",
                "document",
                Some(document_id),
                None,
                err,
                now_iso,
            );
            Ok(false)
        }
        Err(err) => Err(err),
    }
}
