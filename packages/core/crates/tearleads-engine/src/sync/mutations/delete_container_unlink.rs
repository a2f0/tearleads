//! Taking a document of a confirmed deletion out of one of the selected folders.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::container_hierarchy::repoint_unlinked_doc_primary;
use tearleads_client::repos::documents::{
    list_document_container_links, replace_document_container_links,
};
use tearleads_core::canonical::StringSet;

use super::super::SyncError;
use super::super::document_link_set::{
    DocumentLinkSetOp, DocumentLinkSetOutcome, mutate_document_link_set,
};
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::http::SyncHttpClient;
use super::super::purge_placement::PlacementLinks;
use super::super::purge_run::{PurgeRun, ShownDocument};
use crate::editing::DOCUMENTS_APP_KIND;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor_doc_adopt_move::has_replayable_placement_intent;
use crate::sync::runner::executor_doc_purge::show_where_head_names;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;

/// The folder that `head` allows a document to be taken out of next, if any.
/// Its last folder is left for a purge. None is taken if this device showed the
/// document elsewhere and the head says that it would not survive.
pub(super) fn next_unlink(
    shown: &ShownDocument,
    head: &Value,
) -> Result<Option<String>, SyncError> {
    let links = shown
        .expected
        .split_links(&crate::sync::deletions::purge_parse::parse_doc_placement_view(head)?);
    let survives = !links.outside.is_empty();
    Ok(if survives || !shown.is_elsewhere {
        links.inside.into_iter().nth(usize::from(!survives))
    } else {
        None
    })
}

/// Like [`next_unlink`], with what this device showed once `requests` requests
/// were sent. None is taken if the document was taken out here by then.
fn next_unlink_at<S: StoragePort + ?Sized>(
    storage: &mut S,
    run: &PurgeRun,
    requests: usize,
    local_id: &str,
    head: &Value,
) -> Result<Option<String>, SyncError> {
    match run.document_at(storage, requests, local_id)? {
        Some(shown) if !shown.is_taken_out => next_unlink(&shown, head),
        _ => Ok(None),
    }
}

/// Unlinks a document from one of the selected folders, if that is still the next
/// step for the head it is signed for.
///
/// The answer brings the signed links. A move that the user has made meanwhile and
/// that is not sent yet is in none of them, so this device's own links stay then,
/// without the folder that the document has left.
#[allow(clippy::too_many_arguments)]
pub(super) fn take_out_of<S, H, K, C, R>(
    run: &PurgeRun,
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    local_id: &str,
    document_id: &str,
    folder: &str,
    now_iso: &str,
) -> Result<DocumentLinkSetOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut unsent = None;
    if has_replayable_placement_intent(storage, document_id)? {
        let mut shown = list_document_container_links(storage, document_id)?;
        shown.retain(|linked| linked != folder);
        unsent = Some(shown);
    }
    let mut ports = MutationPorts::new(exec, storage, client, crypto, rng, held);
    let outcome = mutate_document_link_set(
        &mut ports,
        document_id,
        folder,
        DocumentLinkSetOp::Unlink.only_if(&|storage: &mut S, requests, head| {
            let next = next_unlink_at(storage, run, requests, local_id, head.as_raw())?;
            Ok(next.as_deref() == Some(folder))
        }),
        now_iso,
    )?;
    let has_left = !outcome.linked_container_ids.iter().any(|id| id == folder);
    if has_left && let Some(mut links) = unsent {
        // The user left it only where it no longer is: the signed links stay.
        if links.is_empty() {
            links.clone_from(&outcome.linked_container_ids);
        }
        let refs: Vec<&str> = links.iter().map(String::as_str).collect();
        replace_document_container_links(storage, document_id, &refs, now_iso)?;
        if let Some(shown) = links.first() {
            let left = StringSet::from([folder.to_owned()]);
            repoint_unlinked_doc_primary(storage, local_id, &left, shown, now_iso)?;
        }
    }
    Ok(outcome)
}

/// Shows a document that was just taken out of a folder where its verified head
/// still names it, so that it holds back no folder that it has left. A move that
/// the user has made and that is not sent yet decides instead.
pub(super) fn show_where_still_linked<S: StoragePort + ?Sized>(
    storage: &mut S,
    run: &PurgeRun,
    local_id: &str,
    document_id: &str,
    links: &PlacementLinks,
    head: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    if has_replayable_placement_intent(storage, document_id)? {
        return Ok(());
    }
    if let Some(next) = links.shown_first(storage)? {
        let mut left = run.selection().expected.folders().clone();
        for linked in links.all() {
            let _ = left.remove(linked);
        }
        repoint_unlinked_doc_primary(storage, local_id, &left, next, now_iso)?;
    }
    // Another device can have taken it out of the next folder as well.
    show_where_head_names(
        storage,
        DOCUMENTS_APP_KIND,
        local_id,
        document_id,
        crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(head),
        now_iso,
    )?;
    Ok(())
}
