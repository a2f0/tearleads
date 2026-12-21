//! Cancelled moves: nothing more is sent for them, and the server says where the
//! item is.
//!
//! A request whose answer was lost may have been accepted. So a move that the
//! user cancels stays queued until a fresh read has shown where the item is.

use std::collections::BTreeSet;

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::container_access::recompute_documents_effective_access_for_server_ids;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::document_runtime::{
    IntentLinkOperation, list_intent_link_targets, rekey_intent_link_targets,
    replace_intent_link_targets,
};
use tearleads_client::repos::intent_ops::{delete_local_intent_by_lane_subject, get_local_intent};
use tearleads_client::repos::intents::{
    CANCELLED_HOLD_KIND, LocalIntentHold, LocalIntentLane, LocalIntentRecord,
    LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::typed_places::choose_shown_folders;
use tearleads_core::canonical::collect_btree_set;

use crate::sync::document_write::random_uuid_v4;

use super::EditingError;
use super::document_relink::RelinkDocumentResult;
use super::document_relink_intent::{
    ParkedPlacementState, classify_parked_placement_state, fallback_primary_container,
    is_replayable_placement_intent, load_relink_doc_and_links, write_relink_projections,
};

/// Whether the user has cancelled this move, so that only a read is left to do.
#[must_use]
pub fn is_cancelled(intent: &LocalIntentRecord) -> bool {
    matches!(&intent.hold, LocalIntentHold::Held { kind, .. } if kind == CANCELLED_HOLD_KIND)
}

/// Queues `intent` as cancelled under a fresh revision `next_id`, or once more
/// if the server could not be asked.
pub(crate) fn queue_as_cancelled<S: StoragePort + ?Sized>(
    tx: &mut S,
    next_id: String,
    intent: LocalIntentRecord,
    now_iso: &str,
) -> Result<(), RepoError> {
    upsert_local_intent(
        tx,
        &LocalIntentRecord {
            id: next_id,
            replace_linked_containers: false,
            sync_status: LocalIntentSyncStatus::Pending,
            hold: LocalIntentHold::Held {
                kind: CANCELLED_HOLD_KIND.to_owned(),
                since: now_iso.to_owned(),
            },
            failure_code: None,
            last_error: None,
            updated_at: now_iso.to_owned(),
            ..intent
        },
    )
}

/// What a cancelled placement leaves of each folder: nothing is wanted that the
/// server is not known to have, and everything that it is known to have.
fn take_back_targets<S: StoragePort + ?Sized>(
    tx: &mut S,
    prev: &LocalIntentRecord,
) -> Result<Vec<(IntentLinkOperation, String)>, RepoError> {
    let targets = list_intent_link_targets(tx, std::slice::from_ref(&prev.id))?
        .remove(&prev.id)
        .unwrap_or_default();
    if targets.is_empty() {
        let mut fallback = Vec::new();
        if let Some(ref source) = prev.source_container_id
            && !source.is_empty()
            && *source != prev.target_container_id
        {
            fallback.push((IntentLinkOperation::Keep, source.clone()));
        }
        if !prev.target_container_id.is_empty()
            && prev.source_container_id.as_deref() != Some(prev.target_container_id.as_str())
        {
            fallback.push((IntentLinkOperation::Undo, prev.target_container_id.clone()));
        }
        return Ok(fallback);
    }
    let take_back = |op| match op {
        IntentLinkOperation::Link | IntentLinkOperation::Undo => IntentLinkOperation::Undo,
        IntentLinkOperation::Unlink | IntentLinkOperation::Keep => IntentLinkOperation::Keep,
    };
    Ok(targets
        .into_iter()
        .map(|target| (take_back(target.operation), target.container_id))
        .collect())
}

fn validate_cancel_restored_state<S: StoragePort + ?Sized>(
    tx: &mut S,
    server_doc_id: &str,
    newly_restored: &BTreeSet<String>,
    expected_org: Option<&str>,
) -> Result<(), EditingError> {
    if get_document_purge_checkpoint(tx, server_doc_id)?.is_some() {
        return Err(EditingError::RemotelyPurged(server_doc_id.to_owned()));
    }
    for cid in newly_restored {
        let ctr =
            get_container(tx, cid)?.ok_or_else(|| EditingError::ContainerNotFound(cid.clone()))?;
        if let Some(org) = expected_org
            && ctr.organization_id != org
        {
            return Err(EditingError::InvalidInput(format!(
                "cannot restore document across organizations ('{org}' vs '{}')",
                ctr.organization_id
            )));
        }
    }
    Ok(())
}

/// Pure cancel for `relink_document`. Dismisses a `Reconciled` parked intent.
/// Any other is queued as cancelled, with the document back in the folders where
/// the server is known to have had it, until a read shows where it is.
pub(crate) fn try_cancel_document_placement_intent<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    local_id: Option<&str>,
    document_id: Option<&str>,
    now_iso: &str,
) -> Result<RelinkDocumentResult, EditingError> {
    let (doc_row, proj, current_links) = load_relink_doc_and_links(storage, local_id, document_id)?;
    let existing_primary = proj.as_ref().and_then(|p| p.container_id.as_deref());
    let mut result = RelinkDocumentResult {
        local_id: doc_row.local_id,
        document_id: doc_row.document_id,
        primary_container_id: fallback_primary_container(None, existing_primary, &current_links),
        linked_container_ids: current_links.iter().cloned().collect(),
        changed: false,
        intent_enqueued: false,
    };
    let Some(server_doc_id) = result.document_id.clone() else {
        return Ok(result);
    };

    let next_id = random_uuid_v4(rng)?;
    let expected_org = proj.as_ref().and_then(|p| p.organization_id.as_deref());
    let mut inner_err: Option<EditingError> = None;
    let sp = run_in_savepoint(storage, "cancel_document_placement", |tx| {
        let Some(prev) = get_local_intent(tx, LocalIntentLane::DocumentPlacement, &server_doc_id)?
        else {
            return Ok(());
        };
        let is_parked = !is_replayable_placement_intent(&prev);
        if is_parked && classify_parked_placement_state(&prev) == ParkedPlacementState::Reconciled {
            choose_shown_folders(tx, &result.local_id)?;
            result.changed = delete_local_intent_by_lane_subject(
                tx,
                LocalIntentLane::DocumentPlacement,
                &server_doc_id,
            )?;
            return Ok(());
        }
        if is_cancelled(&prev) {
            // If the server could not be asked, it is asked again under a fresh revision id.
            if is_parked || prev.failure_code.is_some() {
                rekey_intent_link_targets(tx, &prev.id, &next_id)?;
                queue_as_cancelled(tx, next_id.clone(), prev, now_iso)?;
                (result.changed, result.intent_enqueued) = (true, true);
            }
            return Ok(());
        }
        let targets = take_back_targets(tx, &prev)?;
        let mut restored = current_links.clone();
        for (op, folder) in &targets {
            let _ = if op.is_wanted() {
                restored.insert(folder.clone())
            } else {
                restored.remove(folder)
            };
        }
        if restored.is_empty() {
            return Ok(());
        }
        let newly_restored = collect_btree_set(restored.difference(&current_links).cloned());
        if let Err(err) =
            validate_cancel_restored_state(tx, &server_doc_id, &newly_restored, expected_org)
        {
            let msg = err.to_string();
            inner_err = Some(err);
            return Err(RepoError::InvalidInput(msg));
        }
        let primary = fallback_primary_container(
            prev.source_container_id.as_deref(),
            existing_primary,
            &restored,
        );
        let links: Vec<String> = restored.into_iter().collect();
        let link_refs: Vec<&str> = links.iter().map(String::as_str).collect();
        write_relink_projections(
            tx,
            &result.local_id,
            Some(&server_doc_id),
            &primary,
            expected_org,
            &link_refs,
            now_iso,
        )?;
        replace_intent_link_targets(tx, &prev.id, &next_id, &targets)?;
        let intent_type = if targets.iter().any(|(op, _)| !op.is_wanted()) {
            "document.move".to_owned()
        } else {
            prev.intent_type.clone()
        };
        let cancelled = LocalIntentRecord {
            intent_type,
            target_container_id: primary.clone(),
            source_container_id: None,
            ..prev
        };
        queue_as_cancelled(tx, next_id.clone(), cancelled, now_iso)?;
        let _ = recompute_documents_effective_access_for_server_ids(tx, &[&server_doc_id])?;
        (result.primary_container_id, result.linked_container_ids) = (primary, links);
        (result.changed, result.intent_enqueued) = (true, true);
        Ok(())
    });
    match sp {
        Ok(()) => Ok(result),
        Err(repo_err) => Err(inner_err.unwrap_or_else(|| EditingError::from(repo_err))),
    }
}
