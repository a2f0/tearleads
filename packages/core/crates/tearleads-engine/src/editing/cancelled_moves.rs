//! Cancelled moves: nothing more is sent for them, and the server says where the
//! item is.
//!
//! A request whose answer was lost may have been accepted. So a move that the
//! user cancels stays queued until a fresh read has shown where the item is.

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::container_access::recompute_documents_effective_access_for_server_ids;
use tearleads_client::repos::containers::{ContainerRecord, get_container};
use tearleads_client::repos::document_runtime::{
    IntentLinkOperation, list_intent_link_targets, rekey_intent_link_targets,
    replace_intent_link_targets,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE,
    REFUTED_FOLDER_ROLE_REFUSAL_CODE, replace_document_container_links, set_document_sync_failure,
};
use tearleads_client::repos::intent_ops::{delete_local_intent_by_lane_subject, get_local_intent};
use tearleads_client::repos::intents::{
    CANCELLED_HOLD_KIND, LocalIntentHold, LocalIntentLane, LocalIntentRecord,
    LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::typed_places::{choose_folders, choose_shown_folders};
use tearleads_core::canonical::{StringMap, StringSet, compare_canonical_strings};

use crate::auth::derive_stable_document_id;
use crate::sync::document_write::random_uuid_v4;

use super::EditingError;
use super::document_relink::RelinkDocumentResult;
use super::document_relink_intent::{
    DocumentPlacementIntentWrite, ParkedPlacementState, RelinkProjectionInput,
    classify_parked_placement_state, fallback_primary_container, is_replayable_placement_intent,
    load_placed_document, write_document_placement_intent, write_relink_projections,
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
    newly_restored: &StringSet,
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
/// the server is known to have had it, until a read shows where it is. One that the
/// user has moved out of Recovery is back there, as nothing else shows it.
pub(crate) fn try_cancel_document_placement_intent<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    local_id: Option<&str>,
    document_id: Option<&str>,
    now_iso: &str,
) -> Result<RelinkDocumentResult, EditingError> {
    let placed = load_placed_document(storage, local_id, document_id)?;
    let existing_primary = placed.primary();
    let current_links = placed.links();
    let mut result = RelinkDocumentResult {
        local_id: placed.row.local_id.clone(),
        document_id: placed.row.document_id.clone(),
        primary_container_id: fallback_primary_container(None, existing_primary, &placed.shown),
        linked_container_ids: placed.shown.iter().cloned().collect(),
        changed: false,
        intent_enqueued: false,
    };
    let Some(server_doc_id) = result.document_id.clone() else {
        cancel_unsynced_placement_intent(storage, &mut result, now_iso)?;
        return Ok(result);
    };

    let next_id = random_uuid_v4(rng)?;
    let expected_org = placed.organization_id();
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
        let newly_restored = StringSet::from_iter(restored.difference(&current_links).cloned());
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
        let relink = RelinkProjectionInput {
            local_id: &result.local_id,
            server_doc_id: Some(&server_doc_id),
            primary_container_id: &primary,
            expected_org,
            links: &restored,
            chosen: &StringSet::new(),
        };
        let shown = write_relink_projections(tx, &relink, now_iso)?;
        replace_intent_link_targets(tx, &prev.id, &next_id, &targets)?;
        let intent_type = if targets.iter().any(|(op, _)| !op.is_wanted()) {
            "document.move".to_owned()
        } else {
            prev.intent_type.clone()
        };
        let cancelled = LocalIntentRecord {
            intent_type,
            target_container_id: primary,
            source_container_id: None,
            ..prev
        };
        queue_as_cancelled(tx, next_id.clone(), cancelled, now_iso)?;
        let _ = recompute_documents_effective_access_for_server_ids(tx, &[&server_doc_id])?;
        (result.primary_container_id, result.linked_container_ids) = (shown.primary, shown.folders);
        (result.changed, result.intent_enqueued) = (true, true);
        Ok(())
    });
    match sp {
        Ok(()) => Ok(result),
        Err(repo_err) => Err(inner_err.unwrap_or_else(|| EditingError::from(repo_err))),
    }
}

fn cancel_unsynced_placement_intent<S: StoragePort + ?Sized>(
    storage: &mut S,
    result: &mut RelinkDocumentResult,
    now_iso: &str,
) -> Result<(), RepoError> {
    let planned_doc_id = derive_stable_document_id(&result.local_id);
    let primary = result.primary_container_id.clone();
    let removed = run_in_savepoint(storage, "cancel_unsynced_placement", |tx| {
        let Some(prev) = get_local_intent(tx, LocalIntentLane::DocumentPlacement, &planned_doc_id)?
        else {
            return Ok(false);
        };
        if prev.local_id.as_deref() != Some(result.local_id.as_str()) {
            return Ok(false);
        }
        let _ = delete_local_intent_by_lane_subject(
            tx,
            LocalIntentLane::DocumentPlacement,
            &planned_doc_id,
        )?;
        let remaining: Vec<&str> = if primary.is_empty() {
            Vec::new()
        } else {
            vec![primary.as_str()]
        };
        choose_folders(tx, &result.local_id, &remaining)?;
        replace_document_container_links(tx, &result.local_id, &remaining, now_iso)?;
        Ok(true)
    })?;
    if removed {
        result.changed = true;
        result.linked_container_ids = if result.primary_container_id.is_empty() {
            Vec::new()
        } else {
            vec![result.primary_container_id.clone()]
        };
    }
    Ok(())
}

pub(crate) struct UnsyncedRelinkFinish<'a> {
    pub(crate) doc_row: &'a DocumentRecord,
    pub(crate) moved: bool,
    pub(crate) primary_container_id: &'a str,
    pub(crate) next_links: &'a StringSet,
    pub(crate) target_records: &'a StringMap<ContainerRecord>,
    pub(crate) next_intent_id: &'a str,
    pub(crate) now_iso: &'a str,
}

pub(crate) fn finish_unsynced_document_relink<S: StoragePort + ?Sized>(
    tx: &mut S,
    spec: &UnsyncedRelinkFinish<'_>,
) -> Result<bool, RepoError> {
    clear_foreign_create_failure_on_move(tx, spec.doc_row, spec.moved, spec.now_iso)?;
    reconcile_unsynced_placement_intent(tx, spec)
}

fn clear_foreign_create_failure_on_move<S: StoragePort + ?Sized>(
    tx: &mut S,
    doc_row: &DocumentRecord,
    moved: bool,
    now_iso: &str,
) -> Result<(), RepoError> {
    if moved
        && matches!(
            doc_row.sync_failure,
            DocumentSyncFailure::Failed { code: Some(ref c), .. }
                if c == FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE || c == REFUTED_FOLDER_ROLE_REFUSAL_CODE
        )
    {
        let _ = set_document_sync_failure(
            tx,
            &doc_row.app_kind,
            &doc_row.local_id,
            &DocumentSyncFailure::None,
            now_iso,
        )?;
    }
    Ok(())
}

/// Reconciles or deletes any pre-promotion `document.placement` intent queued
/// under `derive_stable_document_id(local_id)` (e.g., from device-first
/// Continuity seeding) when an unsynced document is moved or unlinked before
/// its first upload.
fn reconcile_unsynced_placement_intent<S: StoragePort + ?Sized>(
    tx: &mut S,
    spec: &UnsyncedRelinkFinish<'_>,
) -> Result<bool, RepoError> {
    let local_id = spec.doc_row.local_id.as_str();
    let planned_doc_id = derive_stable_document_id(local_id);
    let Some(prev) = get_local_intent(tx, LocalIntentLane::DocumentPlacement, &planned_doc_id)?
    else {
        return Ok(false);
    };
    if prev.local_id.as_deref() != Some(local_id) {
        return Ok(false);
    }
    let mut extra_targets: Vec<(IntentLinkOperation, String)> = spec
        .next_links
        .iter()
        .filter(|cid| cid.as_str() != spec.primary_container_id)
        .map(|cid| (IntentLinkOperation::Link, cid.clone()))
        .collect();
    tearleads_core::canonical::sort_stable_by(&mut extra_targets, |a, b| {
        compare_canonical_strings(&a.1, &b.1)
    });
    let Some((_, first_target)) = extra_targets.first() else {
        let _ = delete_local_intent_by_lane_subject(
            tx,
            LocalIntentLane::DocumentPlacement,
            &planned_doc_id,
        )?;
        return Ok(false);
    };
    let mut blocked_by_local_target = false;
    for (_, cid) in &extra_targets {
        let is_local = match spec.target_records.get(cid) {
            Some(ctr) => ctr.server_created_at.is_none(),
            None => get_container(tx, cid)?.is_some_and(|c| c.server_created_at.is_none()),
        };
        if is_local {
            blocked_by_local_target = true;
            break;
        }
    }
    write_document_placement_intent(
        tx,
        DocumentPlacementIntentWrite {
            intent_id: spec.next_intent_id,
            old_intent_id: &prev.id,
            intent_type: "document.link",
            server_doc_id: &planned_doc_id,
            local_id,
            target_container_id: first_target,
            source_container_id: None,
            replace_linked_containers: false,
            blocked_by_local_target,
            created_at: prev.created_at,
            now_iso: spec.now_iso,
            targets: &extra_targets,
        },
    )?;
    Ok(true)
}
