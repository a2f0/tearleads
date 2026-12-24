//! Device-first durable document relink (`relinkDocument`): validates access and
//! organization scope, updates local `document_container_projection` and
//! `document_projection.container_id` (plus `contact_projection.container_id`),
//! and enqueues/coalesces a `document.placement` local intent with
//! `document_intent_link_targets`.

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::containers::{ContainerRecord, get_container};
use tearleads_client::repos::document_runtime::{IntentLinkOperation, list_intent_link_targets};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE, REFUTED_FOLDER_ROLE_REFUSAL_CODE,
    set_document_sync_failure,
};
use tearleads_client::repos::intent_ops::{delete_local_intent_by_lane_subject, get_local_intent};
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::run_in_savepoint;

use crate::sync::document_write::random_uuid_v4;
use tearleads_core::canonical::{StringMap, StringSet};

use super::cancelled_moves::try_cancel_document_placement_intent;
use super::document_relink_intent::{
    DocumentPlacementIntentWrite, ParkedPlacementState, classify_parked_placement_state,
    clear_parked_document_placement_intent, load_placed_document, resolve_relink_primary,
    write_document_placement_intent, write_relink_projections,
};

use super::error::EditingError;
use super::session_types::can_write_effective_access_level;

/// Input for [`relink_document`].
#[derive(Debug, Clone)]
pub struct RelinkDocumentInput<'a> {
    /// Local document id (`local_id`), if known.
    pub local_id: Option<&'a str>,
    /// Server document id (`document_id`), if known.
    pub document_id: Option<&'a str>,
    /// Optional explicit primary target container id (move/copy shorthand).
    pub target_container_id: Option<&'a str>,
    /// Optional explicit source container id to unlink (move shorthand).
    pub source_container_id: Option<&'a str>,
    /// Additional container ids to link into.
    pub add_container_ids: &'a [String],
    /// Container ids to unlink from.
    pub remove_container_ids: &'a [String],
    /// When `true`, replaces all existing container links with `target_container_id` + `add_container_ids`.
    pub replace_linked_containers: bool,
    /// ISO-8601 timestamp.
    pub now_iso: &'a str,
}

/// Output of [`relink_document`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelinkDocumentResult {
    /// Stable local document identifier.
    pub local_id: String,
    /// Server document identifier, if synced.
    pub document_id: Option<String>,
    /// Updated primary `document_projection.container_id`.
    pub primary_container_id: String,
    /// Complete ordered list of locally linked container ids after the relink.
    pub linked_container_ids: Vec<String>,
    /// Whether local projections or intents changed.
    pub changed: bool,
    /// Whether a durable `document.placement` local intent is queued for sync.
    pub intent_enqueued: bool,
}

/// Which folders the document is in after `input`, which are new, and which it leaves.
///
/// It is shown in `current`. The user does not see it in the `hidden` ones, so they
/// matter only to a move that leaves nothing else: a replacement, or one out of
/// Recovery, after which the user expects it in the target alone. A page that still
/// shows one of them can name it as well.
fn resolve_target_sets(
    current: &StringSet,
    hidden: &StringSet,
    input: &RelinkDocumentInput<'_>,
) -> (StringSet, StringSet, StringSet) {
    let mut adds = StringSet::new();
    if let Some(target) = input.target_container_id.filter(|s| !s.is_empty()) {
        adds.insert(target.to_owned());
    }
    for cid in input.add_container_ids {
        if !cid.is_empty() {
            adds.insert(cid.clone());
        }
    }
    let mut removes = StringSet::new();
    if let Some(source) = input.source_container_id.filter(|s| !s.is_empty()) {
        removes.insert(source.to_owned());
    }
    for cid in input.remove_container_ids {
        if !cid.is_empty() {
            removes.insert(cid.clone());
        }
    }
    // Adds take precedence if the caller passed the same id in both target & source.
    for added in &adds {
        removes.remove(added);
    }

    let next: StringSet = if input.replace_linked_containers {
        adds.clone()
    } else {
        let mut set = current.clone();
        for cid in &removes {
            set.remove(cid);
        }
        for cid in &adds {
            set.insert(cid.clone());
        }
        set
    };
    let leaves_all = input.replace_linked_containers
        || (current.is_empty() && input.target_container_id.is_some());
    let left_hidden = hidden
        .iter()
        .filter(|folder| leaves_all || removes.contains(folder));
    let to_link = StringSet::from_iter(next.difference(current).cloned());
    let mut to_unlink = StringSet::from_iter(current.iter().chain(left_hidden).cloned());
    for folder in &next {
        to_unlink.remove(folder);
    }
    (next, to_link, to_unlink)
}

fn coalesce_placement_targets(
    existing_targets: &StringMap<IntentLinkOperation>,
    to_link: &StringSet,
    to_unlink: &StringSet,
    next_links: &StringSet,
    effective_replace: bool,
) -> Vec<(IntentLinkOperation, String)> {
    let mut merged = existing_targets.clone();
    for (folders, is_wanted) in [(to_link, true), (to_unlink, false)] {
        for cid in folders {
            let next = IntentLinkOperation::after(merged.get(cid).copied(), is_wanted);
            merged.insert(cid.clone(), next);
        }
    }
    if effective_replace {
        for cid in next_links {
            if !merged.contains_key(cid) {
                merged.insert(cid.clone(), IntentLinkOperation::Keep);
            }
        }
    }
    merged
        .into_sorted_vec()
        .into_iter()
        .map(|(cid, op)| (op, cid))
        .collect()
}

fn ensure_writable_relink_doc<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc_row: &tearleads_client::repos::documents::DocumentRecord,
) -> Result<(), EditingError> {
    if let Some(ref sid) = doc_row.document_id
        && get_document_purge_checkpoint(storage, sid)?.is_some()
    {
        return Err(EditingError::RemotelyPurged(sid.clone()));
    }
    if !can_write_effective_access_level(&doc_row.effective_access_level) {
        return Err(EditingError::ReadOnlyAccess(doc_row.local_id.clone()));
    }
    Ok(())
}

fn validate_relink_targets<S: StoragePort + ?Sized>(
    storage: &mut S,
    current_links: &StringSet,
    next_links: &StringSet,
    to_link: &StringSet,
    proj_org: Option<String>,
    is_uploaded: bool,
) -> Result<(Option<String>, StringMap<ContainerRecord>), EditingError> {
    let mut expected_org = proj_org;
    if expected_org.is_none() {
        for cid in current_links {
            if let Some(c) = get_container(storage, cid)? {
                expected_org = Some(c.organization_id);
                break;
            }
        }
    }

    let mut target_records = StringMap::new();
    for cid in next_links {
        let ctr = get_container(storage, cid)?
            .ok_or_else(|| EditingError::ContainerNotFound(cid.clone()))?;
        // A root made on this device has no organization until it is folded into
        // the account's one. A document that had no folder yet may go there.
        let is_local_birth_folder = !is_uploaded
            && current_links.is_empty()
            && ctr.organization_id.is_empty()
            && ctr.server_created_at.is_none();
        if let Some(ref org) = expected_org {
            if ctr.organization_id != *org && !is_local_birth_folder {
                return Err(EditingError::InvalidInput(format!(
                    "cannot relink document across organizations ('{org}' vs '{}')",
                    ctr.organization_id
                )));
            }
        } else {
            expected_org = Some(ctr.organization_id.clone());
        }
        if to_link.contains(cid) && !can_write_effective_access_level(&ctr.effective_access_level) {
            return Err(EditingError::ReadOnlyAccess(cid.clone()));
        }
        target_records.insert(cid.clone(), ctr);
    }
    Ok((expected_org, target_records))
}

struct RelinkIntentWrite<'a> {
    local_id: &'a str,
    server_doc_id: &'a str,
    primary_container_id: &'a str,
    source_container_id: Option<&'a str>,
    replace_linked_containers: bool,
    next_intent_id: &'a str,
    now_iso: &'a str,
    to_link: &'a StringSet,
    to_unlink: &'a StringSet,
    next_links: &'a StringSet,
    target_records: &'a StringMap<ContainerRecord>,
}

fn persist_relink_intent<S: StoragePort + ?Sized>(
    tx: &mut S,
    spec: &RelinkIntentWrite<'_>,
) -> Result<bool, tearleads_client::repos::RepoError> {
    let existing_intent =
        get_local_intent(tx, LocalIntentLane::DocumentPlacement, spec.server_doc_id)?;
    let existing_targets = if let Some(ref prev) = existing_intent {
        let mut map = StringMap::from_pairs(
            list_intent_link_targets(tx, std::slice::from_ref(&prev.id))?
                .remove(&prev.id)
                .unwrap_or_default()
                .into_iter()
                .map(|t| (t.container_id, t.operation)),
        );
        // Legacy target-less `document.placement` rows encode a single move via
        // `target_container_id` / `source_container_id`; reconstruct them unless
        // the parked row was already reconciled to a server head.
        if map.is_empty()
            && classify_parked_placement_state(prev) != ParkedPlacementState::Reconciled
            && !super::cancelled_moves::is_cancelled(prev)
        {
            if !prev.target_container_id.is_empty() {
                map.insert(prev.target_container_id.clone(), IntentLinkOperation::Link);
            }
            if let Some(ref src) = prev.source_container_id
                && !src.is_empty()
                && *src != prev.target_container_id
            {
                map.insert(src.clone(), IntentLinkOperation::Unlink);
            }
        }
        map
    } else {
        StringMap::new()
    };
    let effective_replace = spec.replace_linked_containers
        || existing_intent
            .as_ref()
            .is_some_and(|prev| prev.replace_linked_containers);
    let coalesced = coalesce_placement_targets(
        &existing_targets,
        spec.to_link,
        spec.to_unlink,
        spec.next_links,
        effective_replace,
    );
    if coalesced.is_empty() && !effective_replace {
        let _ = delete_local_intent_by_lane_subject(
            tx,
            LocalIntentLane::DocumentPlacement,
            spec.server_doc_id,
        )?;
        return Ok(false);
    }

    let has_unlink = coalesced.iter().any(|(op, _)| !op.is_wanted());
    let blocked_by_local_target = coalesced.iter().any(|(op, cid)| {
        op.is_wanted()
            && spec
                .target_records
                .get(cid)
                .is_some_and(|c| c.server_created_at.is_none())
    });
    let source_cid = spec
        .source_container_id
        .map(str::to_owned)
        .or_else(|| {
            coalesced
                .iter()
                .find(|(op, _)| *op == IntentLinkOperation::Unlink)
                .map(|(_, cid)| cid.clone())
        })
        .or_else(|| {
            existing_intent
                .as_ref()
                .filter(|p| classify_parked_placement_state(p) != ParkedPlacementState::Reconciled)
                .and_then(|p| p.source_container_id.clone())
        });
    let old_intent_id = existing_intent
        .as_ref()
        .map_or_else(|| spec.next_intent_id.to_owned(), |p| p.id.clone());
    write_document_placement_intent(
        tx,
        DocumentPlacementIntentWrite {
            intent_id: spec.next_intent_id,
            old_intent_id: &old_intent_id,
            intent_type: if has_unlink || effective_replace {
                "document.move"
            } else {
                "document.link"
            },
            server_doc_id: spec.server_doc_id,
            local_id: spec.local_id,
            target_container_id: spec.primary_container_id,
            source_container_id: source_cid,
            replace_linked_containers: effective_replace,
            blocked_by_local_target,
            created_at: existing_intent.map_or_else(|| spec.now_iso.to_owned(), |p| p.created_at),
            now_iso: spec.now_iso,
            targets: &coalesced,
        },
    )?;
    Ok(true)
}

fn is_pure_cancel_relink(input: &RelinkDocumentInput<'_>) -> bool {
    input.target_container_id.is_none()
        && input.source_container_id.is_none()
        && input.add_container_ids.is_empty()
        && input.remove_container_ids.is_empty()
        && !input.replace_linked_containers
}

fn clear_foreign_create_failure_on_move<S: StoragePort + ?Sized>(
    tx: &mut S,
    doc_row: &tearleads_client::repos::documents::DocumentRecord,
    moved: bool,
    now_iso: &str,
) -> Result<(), tearleads_client::repos::RepoError> {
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

fn validate_next_links(is_synced: bool, next_links: &StringSet) -> Result<(), EditingError> {
    if next_links.is_empty() {
        return Err(EditingError::InvalidInput(
            "document must remain linked to at least one container".to_owned(),
        ));
    }
    if !is_synced && next_links.len() > 1 {
        return Err(EditingError::InvalidInput(
            "cannot link an unsynced local-only document to multiple containers; sync the document first"
                .to_owned(),
        ));
    }
    Ok(())
}

/// Applies a durable device-first document relink locally and queues/coalesces
/// a `document.placement` intent when the document is synced.
///
/// An all-empty input (no `target_container_id`, `source_container_id`,
/// `add_container_ids`, or `remove_container_ids`, and `replace_linked_containers
/// == false`) acts as a pure cancel of any pending or parked `document.placement`
/// intent for the document.
///
/// # Errors
/// Returns [`EditingError`] if the document or containers are missing, purged,
/// read-only, cross-organization, or if relinking would leave zero containers.
pub fn relink_document<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    input: &RelinkDocumentInput<'_>,
) -> Result<RelinkDocumentResult, EditingError> {
    if is_pure_cancel_relink(input) {
        return try_cancel_document_placement_intent(
            storage,
            rng,
            input.local_id,
            input.document_id,
            input.now_iso,
        );
    }
    let placed = load_placed_document(storage, input.local_id, input.document_id)?;
    let doc_row = &placed.row;
    ensure_writable_relink_doc(storage, doc_row)?;
    let existing_primary = placed.primary();

    let (next_links, to_link, to_unlink) =
        resolve_target_sets(&placed.shown, &placed.hidden, input);
    validate_next_links(doc_row.document_id.is_some(), &next_links)?;

    let (expected_org, target_records) = validate_relink_targets(
        storage,
        &placed.shown,
        &next_links,
        &to_link,
        placed.organization_id().map(str::to_owned),
        doc_row.document_id.is_some(),
    )?;
    let primary_container_id =
        resolve_relink_primary(input.target_container_id, existing_primary, &next_links)?;

    let links_changed = !to_link.is_empty() || !to_unlink.is_empty();
    let primary_changed = existing_primary != Some(primary_container_id.as_str());
    if !links_changed && !primary_changed && !input.replace_linked_containers {
        let cleared_parked = match doc_row.document_id.as_deref() {
            Some(server_doc_id) => {
                clear_parked_document_placement_intent(storage, &doc_row.local_id, server_doc_id)?
            }
            None => false,
        };
        return Ok(RelinkDocumentResult {
            local_id: placed.row.local_id,
            document_id: placed.row.document_id,
            primary_container_id,
            linked_container_ids: next_links.into_iter().collect(),
            changed: cleared_parked,
            intent_enqueued: false,
        });
    }

    let next_intent_id = random_uuid_v4(rng)?;
    let stays_hidden = placed.hidden.difference(&to_unlink);
    let all_links = StringSet::from_iter(next_links.iter().chain(stays_hidden).cloned());
    let intent_enqueued = run_in_savepoint(storage, "relink_document", |tx| {
        let _ = write_relink_projections(
            tx,
            &doc_row.local_id,
            doc_row.document_id.as_deref(),
            &primary_container_id,
            expected_org.as_deref(),
            &all_links,
            &next_links,
            input.now_iso,
        )?;
        let Some(ref server_doc_id) = doc_row.document_id else {
            clear_foreign_create_failure_on_move(
                tx,
                doc_row,
                links_changed || primary_changed,
                input.now_iso,
            )?;
            return Ok(false);
        };
        if !links_changed && !input.replace_linked_containers {
            return Ok(false);
        }
        persist_relink_intent(
            tx,
            &RelinkIntentWrite {
                local_id: &doc_row.local_id,
                server_doc_id,
                primary_container_id: &primary_container_id,
                source_container_id: input.source_container_id,
                replace_linked_containers: input.replace_linked_containers,
                next_intent_id: &next_intent_id,
                now_iso: input.now_iso,
                to_link: &to_link,
                to_unlink: &to_unlink,
                next_links: &next_links,
                target_records: &target_records,
            },
        )
    })?;

    Ok(RelinkDocumentResult {
        local_id: placed.row.local_id,
        document_id: placed.row.document_id,
        primary_container_id,
        linked_container_ids: next_links.into_iter().collect(),
        changed: true,
        intent_enqueued,
    })
}
