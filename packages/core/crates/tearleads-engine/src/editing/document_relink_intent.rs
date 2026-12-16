//! Shared durable `document.placement` local-intent writer reused by
//! [`super::document_relink`] and post-adoption create-retry move queueing.

use std::collections::BTreeSet;

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::container_access::recompute_documents_effective_access_for_server_ids;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::document_runtime::{
    IntentLinkOperation, list_intent_link_targets, replace_intent_link_targets,
};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentRecord, find_document_by_server_id, get_document,
    get_document_projection, list_document_container_links, replace_document_container_links,
};
use tearleads_client::repos::intent_ops::{delete_local_intent_by_lane_subject, get_local_intent};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    PLACEMENT_RECONCILED_HOLD_KIND, upsert_local_intent,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, DocumentLaneRevalidation, delete_container_sync_watermark,
    request_document_lane_revalidations,
};

use super::document_relink::RelinkDocumentResult;
use super::{DOCUMENTS_APP_KIND, EditingError};

pub(crate) struct DocumentPlacementIntentWrite<'a> {
    pub intent_id: &'a str,
    pub old_intent_id: &'a str,
    pub intent_type: &'a str,
    pub server_doc_id: &'a str,
    pub local_id: &'a str,
    pub target_container_id: &'a str,
    pub source_container_id: Option<String>,
    pub replace_linked_containers: bool,
    pub blocked_by_local_target: bool,
    pub created_at: String,
    pub now_iso: &'a str,
    pub targets: &'a [(IntentLinkOperation, String)],
}

/// Returns `true` when `intent` is still actively replayable (`Pending`, or
/// `Blocked` solely on an unsynced local target without a recorded failure).
#[must_use]
pub(crate) fn is_replayable_placement_intent(intent: &LocalIntentRecord) -> bool {
    matches!(intent.sync_status, LocalIntentSyncStatus::Pending)
        || (matches!(intent.sync_status, LocalIntentSyncStatus::Blocked)
            && intent.failure_code.is_none()
            && intent.last_error.is_none())
}

/// Whether a parked (non-replayable) `document.placement` intent has already
/// had its local links reconciled to a full server head.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ParkedPlacementState {
    /// Local links match a full server head (`hold_kind = 'placement_reconciled'`).
    Reconciled,
    /// Local links still diverge from the server (pending link/unlink targets kept).
    Unreconciled,
}

#[must_use]
pub(crate) fn classify_parked_placement_state(intent: &LocalIntentRecord) -> ParkedPlacementState {
    if matches!(
        &intent.hold,
        LocalIntentHold::Held { kind, .. } if kind == PLACEMENT_RECONCILED_HOLD_KIND
    ) {
        ParkedPlacementState::Reconciled
    } else {
        ParkedPlacementState::Unreconciled
    }
}

pub(crate) fn resolve_relink_primary(
    target: Option<&str>,
    existing_primary: Option<&str>,
    next_links: &BTreeSet<String>,
) -> Result<String, EditingError> {
    target
        .filter(|cid| next_links.contains(*cid))
        .or_else(|| existing_primary.filter(|cid| next_links.contains(*cid)))
        .or_else(|| next_links.iter().next().map(String::as_str))
        .map(str::to_owned)
        .ok_or_else(|| EditingError::InvalidInput("empty destination container set".to_owned()))
}

/// Marks a parked `document.placement` intent as reconciled to a full server
/// head: clears `document_intent_link_targets`, resets `replace_linked_containers = 0`,
/// and records `hold_kind = 'placement_reconciled'` so access recomputation and
/// cancellation treat local links as authoritative rather than a legacy live move.
pub(crate) fn mark_parked_placement_reconciled<S: StoragePort + ?Sized>(
    tx: &mut S,
    intent_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    replace_intent_link_targets(tx, intent_id, intent_id, &[])?;
    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "local_intents"
                SET replace_linked_containers = 0,
                    hold_kind = ?2,
                    hold_since = ?3
                WHERE id = ?1"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(intent_id.to_owned()),
            SqlValue::Text(PLACEMENT_RECONCILED_HOLD_KIND.to_owned()),
            SqlValue::Text(now_iso.to_owned()),
        ],
    })?;
    Ok(())
}

/// Marks any parked (non-replayable) `document.placement` intent for
/// `server_doc_id` as reconciled after a full server head replaces local links.
pub(crate) fn mark_parked_placement_reconciled_for_doc<S: StoragePort + ?Sized>(
    tx: &mut S,
    server_doc_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    if let Some(prev) = get_local_intent(tx, LocalIntentLane::DocumentPlacement, server_doc_id)?
        && !is_replayable_placement_intent(&prev)
    {
        mark_parked_placement_reconciled(tx, &prev.id, now_iso)?;
    }
    Ok(())
}

/// Deletes a parked (non-replayable) `document.placement` intent when it is in
/// [`ParkedPlacementState::Reconciled`]. Unreconciled parked moves keep their
/// failure visible until explicitly reverted.
pub(crate) fn clear_parked_document_placement_intent<S: StoragePort + ?Sized>(
    storage: &mut S,
    server_doc_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "clear_parked_relink_intent", |tx| {
        if let Some(prev) = get_local_intent(tx, LocalIntentLane::DocumentPlacement, server_doc_id)?
            && !is_replayable_placement_intent(&prev)
            && classify_parked_placement_state(&prev) == ParkedPlacementState::Reconciled
        {
            return delete_local_intent_by_lane_subject(
                tx,
                LocalIntentLane::DocumentPlacement,
                server_doc_id,
            );
        }
        Ok(false)
    })
}

pub(crate) fn load_relink_doc_and_links<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: Option<&str>,
    document_id: Option<&str>,
) -> Result<
    (
        DocumentRecord,
        Option<DocumentProjectionRecord>,
        BTreeSet<String>,
    ),
    EditingError,
> {
    let doc_row = match (local_id, document_id) {
        (Some(lid), _) if !lid.is_empty() => get_document(storage, DOCUMENTS_APP_KIND, lid)?,
        (_, Some(did)) if !did.is_empty() => {
            find_document_by_server_id(storage, DOCUMENTS_APP_KIND, did)?
        }
        _ => {
            return Err(EditingError::InvalidInput(
                "relinkDocument requires localId or documentId".to_owned(),
            ));
        }
    }
    .ok_or_else(|| {
        EditingError::DocumentNotFound(local_id.or(document_id).unwrap_or("<missing>").to_owned())
    })?;
    let proj = get_document_projection(storage, &doc_row.local_id)?;
    let existing_primary = proj.as_ref().and_then(|p| p.container_id.as_deref());
    let mut current_links: BTreeSet<String> = match doc_row.document_id.as_deref() {
        Some(doc_id) => tearleads_core::canonical::collect_btree_set(
            list_document_container_links(storage, doc_id)?,
        ),
        None => BTreeSet::new(),
    };
    if let Some(primary) = existing_primary.filter(|s| !s.is_empty()) {
        current_links.insert(primary.to_owned());
    }
    Ok((doc_row, proj, current_links))
}

pub(crate) fn write_relink_projections<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    server_doc_id: Option<&str>,
    primary_container_id: &str,
    expected_org: Option<&str>,
    next_link_refs: &[&str],
    now_iso: &str,
) -> Result<(), RepoError> {
    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "document_projection"
                SET container_id = ?2, organization_id = COALESCE(organization_id, ?3), updated_at = ?4
                WHERE local_id = ?1"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(primary_container_id.to_owned()),
            expected_org.map_or(SqlValue::Null, |s| SqlValue::Text(s.to_owned())),
            SqlValue::Text(now_iso.to_owned()),
        ],
    })?;
    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "contact_projection"
                SET container_id = ?2, updated_at = ?3
                WHERE local_id = ?1"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(primary_container_id.to_owned()),
            SqlValue::Text(now_iso.to_owned()),
        ],
    })?;
    if let Some(doc_id) = server_doc_id {
        replace_document_container_links(tx, doc_id, next_link_refs, now_iso)?;
    } else {
        // Clear any legacy local_id-keyed link row written by `saveDocument` so
        // the old container does not linger in `document_container_projection`.
        replace_document_container_links(tx, local_id, &[], now_iso)?;
    }
    Ok(())
}

fn fallback_primary_container(
    preferred: Option<&str>,
    existing_primary: Option<&str>,
    links: &BTreeSet<String>,
) -> String {
    preferred
        .filter(|cid| links.contains(*cid))
        .or_else(|| existing_primary.filter(|cid| links.contains(*cid)))
        .or_else(|| links.iter().next().map(String::as_str))
        .unwrap_or_default()
        .to_owned()
}

fn invert_placement_intent_links<S: StoragePort + ?Sized>(
    tx: &mut S,
    prev: &LocalIntentRecord,
    current_links: &BTreeSet<String>,
) -> Result<BTreeSet<String>, RepoError> {
    let targets = list_intent_link_targets(tx, std::slice::from_ref(&prev.id))?
        .remove(&prev.id)
        .unwrap_or_default();
    let mut restored = current_links.clone();
    if targets.is_empty() {
        if let Some(ref src) = prev.source_container_id
            && src != &prev.target_container_id
        {
            let _ = restored.remove(&prev.target_container_id);
            let _ = restored.insert(src.clone());
        }
        return Ok(restored);
    }
    for t in &targets {
        match t.operation {
            IntentLinkOperation::Link => {
                let _ = restored.remove(&t.container_id);
            }
            IntentLinkOperation::Unlink => {
                let _ = restored.insert(t.container_id.clone());
            }
            IntentLinkOperation::Keep => {}
        }
    }
    Ok(restored)
}

/// Revision prefix for durable document-lane revalidations that must scan from
/// `watermark: null` (even if an older in-flight crawl wrote a newer watermark).
pub const FULL_RESCAN_REVALIDATION_PREFIX: &str = "parked-move:";

/// Resets document-lane watermarks and requests durable revalidations for
/// non-optimistic lanes when a refused placement move parks unreconciled.
pub(crate) fn request_revalidation_for_unreconciled_parked_move<S: StoragePort + ?Sized>(
    tx: &mut S,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<(), RepoError> {
    let targets = list_intent_link_targets(tx, std::slice::from_ref(&intent.id))?
        .remove(&intent.id)
        .unwrap_or_default();
    let mut optimistic_links = BTreeSet::new();
    let mut lanes = BTreeSet::new();
    if let Some(src) = intent
        .source_container_id
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        let _ = lanes.insert(src.to_owned());
    }
    if targets.is_empty()
        && !intent.target_container_id.is_empty()
        && intent.source_container_id.as_deref() != Some(intent.target_container_id.as_str())
    {
        let _ = optimistic_links.insert(intent.target_container_id.clone());
    }
    for t in targets.into_iter().filter(|t| !t.container_id.is_empty()) {
        if t.operation == IntentLinkOperation::Link {
            let _ = optimistic_links.insert(t.container_id);
        } else {
            let _ = lanes.insert(t.container_id);
        }
    }
    for cid in list_document_container_links(tx, &intent.subject_id)? {
        if !cid.is_empty() && !optimistic_links.contains(&cid) {
            let _ = lanes.insert(cid);
        }
    }
    let mut requests = Vec::with_capacity(lanes.len());
    for cid in lanes {
        let _ = delete_container_sync_watermark(tx, &ContainerSyncLane::Documents(cid.clone()))?;
        requests.push(DocumentLaneRevalidation {
            container_id: cid,
            revision: format!("{FULL_RESCAN_REVALIDATION_PREFIX}{}:{now_iso}", intent.id),
            requested_at: now_iso.to_owned(),
        });
    }
    if !requests.is_empty() {
        request_document_lane_revalidations(tx, &requests)?;
    }
    Ok(())
}

fn validate_cancel_restored_state<S: StoragePort + ?Sized>(
    tx: &mut S,
    server_doc_id: &str,
    restored: &BTreeSet<String>,
    expected_org: Option<&str>,
) -> Result<(), EditingError> {
    if get_document_purge_checkpoint(tx, server_doc_id)?.is_some() {
        return Err(EditingError::RemotelyPurged(server_doc_id.to_owned()));
    }
    for cid in restored {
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

/// Handles a pure cancel call to `relink_document` (no target/source/add/remove/replace):
/// - If the placement intent is already `ParkedPlacementState::Reconciled`, deletes it
///   directly without altering local links or requiring purge/container/write checks.
/// - Otherwise verifies the document is not remotely purged and restored containers still
///   exist, inverts the intent's persisted `document_intent_link_targets` (`Link` ->
///   remove, `Unlink` -> restore, `Keep` -> leave untouched; legacy fallback when empty),
///   restores projections, deletes the intent, and recomputes effective access atomically.
pub(crate) fn try_cancel_document_placement_intent<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: Option<&str>,
    document_id: Option<&str>,
    now_iso: &str,
) -> Result<RelinkDocumentResult, EditingError> {
    let (doc_row, proj, current_links) = load_relink_doc_and_links(storage, local_id, document_id)?;
    let existing_primary = proj.as_ref().and_then(|p| p.container_id.as_deref());
    let fallback_primary = fallback_primary_container(None, existing_primary, &current_links);
    let Some(server_doc_id) = doc_row.document_id.as_deref() else {
        return Ok(RelinkDocumentResult {
            local_id: doc_row.local_id,
            document_id: None,
            primary_container_id: fallback_primary,
            linked_container_ids: current_links.into_iter().collect(),
            changed: false,
            intent_enqueued: false,
        });
    };

    let expected_org = proj.as_ref().and_then(|p| p.organization_id.as_deref());
    let mut inner_err: Option<EditingError> = None;
    let sp = run_in_savepoint(storage, "cancel_document_placement", |tx| {
        let Some(prev) = get_local_intent(tx, LocalIntentLane::DocumentPlacement, server_doc_id)?
        else {
            return Ok((
                false,
                fallback_primary.clone(),
                current_links.iter().cloned().collect(),
            ));
        };
        if !is_replayable_placement_intent(&prev)
            && classify_parked_placement_state(&prev) == ParkedPlacementState::Reconciled
        {
            let deleted = delete_local_intent_by_lane_subject(
                tx,
                LocalIntentLane::DocumentPlacement,
                server_doc_id,
            )?;
            return Ok((
                deleted,
                fallback_primary.clone(),
                current_links.iter().cloned().collect(),
            ));
        }
        let restored = invert_placement_intent_links(tx, &prev, &current_links)?;
        if restored.is_empty() {
            return Ok((
                false,
                fallback_primary.clone(),
                current_links.iter().cloned().collect(),
            ));
        }
        if let Err(err) = validate_cancel_restored_state(tx, server_doc_id, &restored, expected_org)
        {
            let msg = err.to_string();
            inner_err = Some(err);
            return Err(RepoError::InvalidInput(msg));
        }
        let next_primary = fallback_primary_container(
            prev.source_container_id.as_deref(),
            existing_primary,
            &restored,
        );
        let next_links_vec: Vec<String> = restored.into_iter().collect();
        let next_refs: Vec<&str> = next_links_vec.iter().map(String::as_str).collect();
        write_relink_projections(
            tx,
            &doc_row.local_id,
            Some(server_doc_id),
            &next_primary,
            expected_org,
            &next_refs,
            now_iso,
        )?;
        let _ = delete_local_intent_by_lane_subject(
            tx,
            LocalIntentLane::DocumentPlacement,
            server_doc_id,
        )?;
        let _ = recompute_documents_effective_access_for_server_ids(tx, &[server_doc_id])?;
        Ok((true, next_primary, next_links_vec))
    });
    let (changed, next_primary, next_links) = match sp {
        Ok(res) => res,
        Err(repo_err) => return Err(inner_err.unwrap_or_else(|| EditingError::from(repo_err))),
    };

    Ok(RelinkDocumentResult {
        local_id: doc_row.local_id,
        document_id: doc_row.document_id,
        primary_container_id: next_primary,
        linked_container_ids: next_links,
        changed,
        intent_enqueued: false,
    })
}

pub(crate) fn write_document_placement_intent<S: StoragePort + ?Sized>(
    tx: &mut S,
    write: DocumentPlacementIntentWrite<'_>,
) -> Result<(), RepoError> {
    let intent = LocalIntentRecord {
        id: write.intent_id.to_owned(),
        lane: LocalIntentLane::DocumentPlacement,
        intent_type: write.intent_type.to_owned(),
        subject_id: write.server_doc_id.to_owned(),
        local_id: Some(write.local_id.to_owned()),
        target_container_id: write.target_container_id.to_owned(),
        source_container_id: write.source_container_id,
        replace_linked_containers: write.replace_linked_containers,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: if write.blocked_by_local_target {
            LocalIntentSyncStatus::Blocked
        } else {
            LocalIntentSyncStatus::Pending
        },
        hold: LocalIntentHold::None,
        failure_code: None,
        last_error: None,
        last_attempted_at: None,
        created_at: write.created_at,
        updated_at: write.now_iso.to_owned(),
    };
    upsert_local_intent(tx, &intent)?;
    replace_intent_link_targets(tx, write.old_intent_id, write.intent_id, write.targets)
}
