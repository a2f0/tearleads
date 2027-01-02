//! Shared durable `document.placement` local-intent writer reused by
//! [`super::document_relink`] and post-adoption create-retry move queueing.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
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
use tearleads_client::repos::tombstone_holds::{
    list_shown_document_container_links, list_tombstone_holds_of_document,
};
use tearleads_client::repos::typed_places::{choose_folders, choose_shown_folders};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, DocumentLaneRevalidation, FULL_RESCAN_REVALIDATION_PREFIX,
    delete_container_sync_watermark, request_document_lane_revalidations,
};
use tearleads_core::canonical::StringSet;

use super::{DOCUMENTS_APP_KIND, EditingError};
use crate::sync::held_placements::make_way_for_own_move;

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
    next_links: &StringSet,
) -> Result<String, EditingError> {
    let primary = fallback_primary_container(target, existing_primary, next_links);
    if primary.is_empty() {
        Err(EditingError::InvalidInput(
            "empty destination container set".to_owned(),
        ))
    } else {
        Ok(primary)
    }
}

/// Marks a parked `document.placement` intent reconciled to a full server head.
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

/// Marks any parked `document.placement` intent for `server_doc_id` reconciled.
pub(crate) fn mark_parked_placement_reconciled_for_doc<S: StoragePort + ?Sized>(
    tx: &mut S,
    server_doc_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    if let Some(prev) = get_local_intent(tx, LocalIntentLane::DocumentPlacement, server_doc_id)?
        && !is_replayable_placement_intent(&prev)
        && !super::cancelled_moves::is_cancelled(&prev)
    {
        mark_parked_placement_reconciled(tx, &prev.id, now_iso)?;
    }
    Ok(())
}

/// Deletes a parked `document.placement` intent when already `Reconciled`.
pub(crate) fn clear_parked_document_placement_intent<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    server_doc_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "clear_parked_relink_intent", |tx| {
        if let Some(prev) = get_local_intent(tx, LocalIntentLane::DocumentPlacement, server_doc_id)?
            && !is_replayable_placement_intent(&prev)
            && classify_parked_placement_state(&prev) == ParkedPlacementState::Reconciled
        {
            choose_shown_folders(tx, prev.local_id.as_deref().unwrap_or(local_id))?;
            return delete_local_intent_by_lane_subject(
                tx,
                LocalIntentLane::DocumentPlacement,
                server_doc_id,
            );
        }
        Ok(false)
    })
}

/// A document and the folders that it is in, as far as this device knows.
pub(crate) struct PlacedDocument {
    pub(crate) row: DocumentRecord,
    pub(crate) projection: Option<DocumentProjectionRecord>,
    /// The folders that show it.
    pub(crate) shown: StringSet,
    /// Those that it is linked to and that a listing hides it in. Its head may still
    /// name them, and the user may write in it because of them.
    pub(crate) hidden: StringSet,
}

impl PlacedDocument {
    /// The folder that shows it first.
    pub(crate) fn primary(&self) -> Option<&str> {
        self.projection.as_ref()?.container_id.as_deref()
    }

    pub(crate) fn organization_id(&self) -> Option<&str> {
        self.projection.as_ref()?.organization_id.as_deref()
    }

    /// Every folder that it is linked to.
    pub(crate) fn links(&self) -> StringSet {
        StringSet::from_iter(self.shown.iter().chain(&self.hidden).cloned())
    }
}

pub(crate) fn load_placed_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: Option<&str>,
    document_id: Option<&str>,
) -> Result<PlacedDocument, EditingError> {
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
    let mut placed = PlacedDocument {
        projection: get_document_projection(storage, &doc_row.local_id)?,
        row: doc_row,
        shown: StringSet::new(),
        hidden: StringSet::new(),
    };
    let link_key = placed
        .row
        .document_id
        .as_deref()
        .unwrap_or(&placed.row.local_id);
    placed.shown = StringSet::from_iter(list_shown_document_container_links(storage, link_key)?);
    if placed.row.document_id.is_some() {
        placed.hidden = StringSet::from_iter(list_document_container_links(storage, link_key)?);
    }
    if let Some(primary) = placed
        .primary()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
    {
        placed.shown.insert(primary);
    }
    for folder in &placed.shown {
        placed.hidden.remove(folder);
    }
    Ok(placed)
}

/// Where [`write_relink_projections`] shows a document.
pub(crate) struct ShownPlaces {
    /// The first folder, or empty if the document is in Recovery.
    pub(crate) primary: String,
    pub(crate) folders: Vec<String>,
}

/// Inputs for [`write_relink_projections`].
pub(crate) struct RelinkProjectionInput<'a> {
    pub(crate) local_id: &'a str,
    pub(crate) server_doc_id: Option<&'a str>,
    pub(crate) primary_container_id: &'a str,
    pub(crate) expected_org: Option<&'a str>,
    pub(crate) links: &'a StringSet,
    pub(crate) chosen: &'a StringSet,
}

/// Links a document to `input.links` until the server has taken the move over, first to
/// `input.primary_container_id` if that shows it.
///
/// What a listing said before does not hide it in the folders of `input.chosen`, which the user
/// has chosen now, but is still to be answered if the server refuses the move. In others
/// it stays hidden, and the user is not taken to agree with their readers.
pub(crate) fn write_relink_projections<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &RelinkProjectionInput<'_>,
    now_iso: &str,
) -> Result<ShownPlaces, RepoError> {
    let RelinkProjectionInput {
        local_id,
        server_doc_id,
        primary_container_id,
        expected_org,
        links,
        chosen,
    } = *input;
    let holds = match server_doc_id {
        Some(doc_id) => list_tombstone_holds_of_document(tx, doc_id)?,
        None => Vec::new(),
    };
    let mut shown = links.clone();
    for hold in holds {
        if hold.hides_link() && !chosen.contains(&hold.container_id) {
            shown.remove(&hold.container_id);
        }
    }
    let places = ShownPlaces {
        primary: first_known_folder(tx, Some(primary_container_id), None, &shown)?,
        folders: shown.into_iter().collect(),
    };
    let primary = Some(&places.primary).filter(|folder| !folder.is_empty());
    let primary = || primary.map_or(SqlValue::Null, |folder| SqlValue::Text(folder.clone()));
    choose_folders(tx, local_id, &refs(&places.folders))?;
    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "document_projection"
                SET container_id = ?2, organization_id = COALESCE(organization_id, ?3), updated_at = ?4
                WHERE local_id = ?1"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_id.to_owned()),
            primary(),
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
            primary(),
            SqlValue::Text(now_iso.to_owned()),
        ],
    })?;
    if let Some(doc_id) = server_doc_id {
        let links = Vec::from_iter(links.iter().map(String::as_str));
        replace_document_container_links(tx, doc_id, &links, now_iso)?;
        make_way_for_own_move(tx, doc_id, chosen, now_iso)?;
    } else if links.len() > 1 {
        let links = Vec::from_iter(links.iter().map(String::as_str));
        replace_document_container_links(tx, local_id, &links, now_iso)?;
    } else {
        // Clear any pre-sync local_id-keyed link row written by `saveDocument` so
        // the old container does not linger in `document_container_projection`.
        replace_document_container_links(tx, local_id, &[], now_iso)?;
    }
    Ok(places)
}

fn refs(ids: &[String]) -> Vec<&str> {
    ids.iter().map(String::as_str).collect()
}

pub(crate) fn fallback_primary_container(
    preferred: Option<&str>,
    existing_primary: Option<&str>,
    links: &StringSet,
) -> String {
    preferred
        .filter(|cid| links.contains(cid))
        .or_else(|| existing_primary.filter(|cid| links.contains(cid)))
        .or_else(|| links.iter().next().map(String::as_str))
        .unwrap_or_default()
        .to_owned()
}

/// Those of `links` that this device knows. A document can also be in folders that the user
/// cannot see.
fn known_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    links: &StringSet,
) -> Result<StringSet, RepoError> {
    let mut known = StringSet::new();
    for folder in links {
        if get_container(storage, folder)?.is_some() {
            known.insert(folder.clone());
        }
    }
    Ok(known)
}

/// The same, among the folders that this device knows. Another one shows the document first
/// only if the device knows none.
pub(crate) fn first_known_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    preferred: Option<&str>,
    existing_primary: Option<&str>,
    links: &StringSet,
) -> Result<String, RepoError> {
    let known = known_folders(storage, links)?;
    let among = if known.is_empty() { links } else { &known };
    Ok(fallback_primary_container(
        preferred,
        existing_primary,
        among,
    ))
}

/// Whether a document that is in `current` can go back to `restored`. If that takes it
/// anywhere else, the device has to know one of those folders.
pub(crate) fn can_go_back<S: StoragePort + ?Sized>(
    storage: &mut S,
    current: &StringSet,
    restored: &StringSet,
) -> Result<bool, RepoError> {
    let stays = restored.difference(current).next().is_none();
    Ok(stays || !known_folders(storage, restored)?.is_empty())
}

pub(crate) fn invert_placement_intent_links<S: StoragePort + ?Sized>(
    tx: &mut S,
    prev: &LocalIntentRecord,
    current_links: &StringSet,
) -> Result<StringSet, RepoError> {
    let targets = list_intent_link_targets(tx, std::slice::from_ref(&prev.id))?
        .remove(&prev.id)
        .unwrap_or_default();
    let mut restored = current_links.clone();
    for t in &targets {
        match t.operation {
            IntentLinkOperation::Link => {
                let _ = restored.remove(&t.container_id);
            }
            IntentLinkOperation::Unlink => {
                let _ = restored.insert(t.container_id.clone());
            }
            IntentLinkOperation::Keep | IntentLinkOperation::Undo => {}
        }
    }
    Ok(restored)
}
fn reset_lanes_for_full_rescan<S: StoragePort + ?Sized>(
    tx: &mut S,
    lanes: &StringSet,
    revision: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    let mut requests = Vec::with_capacity(lanes.len());
    for cid in lanes {
        let _ = delete_container_sync_watermark(tx, &ContainerSyncLane::Documents(cid.clone()))?;
        requests.push(DocumentLaneRevalidation {
            container_id: cid.clone(),
            revision: revision.to_owned(),
            requested_at: now_iso.to_owned(),
        });
    }
    if !requests.is_empty() {
        request_document_lane_revalidations(tx, &requests)?;
    }
    Ok(())
}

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
    let mut optimistic_links = StringSet::new();
    let mut lanes = StringSet::new();
    if let Some(src) = intent
        .source_container_id
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        let _ = lanes.insert(src.to_owned());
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
    let rev = format!("{FULL_RESCAN_REVALIDATION_PREFIX}{}:{now_iso}", intent.id);
    reset_lanes_for_full_rescan(tx, &lanes, &rev, now_iso)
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
