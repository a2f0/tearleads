//! Device-first durable document relink (`relinkDocument`): validates access and
//! organization scope, updates local `document_container_projection` and
//! `document_projection.container_id` (plus `contact_projection.container_id`),
//! and enqueues/coalesces a `document.placement` local intent with
//! `document_intent_link_targets`.

use std::collections::BTreeSet;

use tearleads_client::ports::{RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::containers::{ContainerRecord, get_container};
use tearleads_client::repos::document_runtime::{
    IntentLinkOperation, list_intent_link_targets, replace_intent_link_targets,
};
use tearleads_client::repos::documents::{
    find_document_by_server_id, get_document, get_document_projection,
    list_document_container_links, replace_document_container_links,
};
use tearleads_client::repos::intent_ops::{delete_local_intent_by_lane_subject, get_local_intent};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_client::repos::run_in_savepoint;

use crate::sync::document_write::random_uuid_v4;
use tearleads_core::canonical::{StringMap, collect_btree_set};

use super::error::EditingError;
use super::session_types::{DOCUMENTS_APP_KIND, can_write_effective_access_level};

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

fn resolve_target_sets(
    current: &BTreeSet<String>,
    input: &RelinkDocumentInput<'_>,
) -> (BTreeSet<String>, BTreeSet<String>, BTreeSet<String>) {
    let mut adds = BTreeSet::new();
    if let Some(target) = input.target_container_id.filter(|s| !s.is_empty()) {
        adds.insert(target.to_owned());
    }
    for cid in input.add_container_ids {
        if !cid.is_empty() {
            adds.insert(cid.clone());
        }
    }
    let mut removes = BTreeSet::new();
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

    let next: BTreeSet<String> = if input.replace_linked_containers {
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
    let to_link = collect_btree_set(next.difference(current).cloned());
    let to_unlink = collect_btree_set(current.difference(&next).cloned());
    (next, to_link, to_unlink)
}

fn coalesce_placement_targets(
    existing_targets: &StringMap<IntentLinkOperation>,
    to_link: &BTreeSet<String>,
    to_unlink: &BTreeSet<String>,
    next_links: &BTreeSet<String>,
    effective_replace: bool,
) -> Vec<(IntentLinkOperation, String)> {
    let mut merged = StringMap::from_pairs(
        existing_targets
            .iter()
            .filter(|(_, op)| **op != IntentLinkOperation::Keep)
            .map(|(cid, op)| (cid.clone(), *op)),
    );
    for cid in to_link {
        if merged.get(cid) == Some(&IntentLinkOperation::Unlink) {
            merged.remove(cid);
        } else {
            merged.insert(cid.clone(), IntentLinkOperation::Link);
        }
    }
    for cid in to_unlink {
        if merged.get(cid) == Some(&IntentLinkOperation::Link) {
            merged.remove(cid);
        } else {
            merged.insert(cid.clone(), IntentLinkOperation::Unlink);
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

fn load_writable_relink_doc<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &RelinkDocumentInput<'_>,
) -> Result<tearleads_client::repos::documents::DocumentRecord, EditingError> {
    let doc_row = match (input.local_id, input.document_id) {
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
        EditingError::DocumentNotFound(
            input
                .local_id
                .or(input.document_id)
                .unwrap_or("<missing>")
                .to_owned(),
        )
    })?;

    if let Some(ref sid) = doc_row.document_id
        && get_document_purge_checkpoint(storage, sid)?.is_some()
    {
        return Err(EditingError::RemotelyPurged(sid.clone()));
    }
    if !can_write_effective_access_level(&doc_row.effective_access_level) {
        return Err(EditingError::ReadOnlyAccess(doc_row.local_id.clone()));
    }
    Ok(doc_row)
}

fn validate_relink_targets<S: StoragePort + ?Sized>(
    storage: &mut S,
    current_links: &BTreeSet<String>,
    next_links: &BTreeSet<String>,
    to_link: &BTreeSet<String>,
    proj_org: Option<String>,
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
        if let Some(ref org) = expected_org {
            if ctr.organization_id != *org {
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
    to_link: &'a BTreeSet<String>,
    to_unlink: &'a BTreeSet<String>,
    next_links: &'a BTreeSet<String>,
    target_records: &'a StringMap<ContainerRecord>,
}

fn persist_relink_intent<S: StoragePort + ?Sized>(
    tx: &mut S,
    spec: &RelinkIntentWrite<'_>,
) -> Result<bool, tearleads_client::repos::RepoError> {
    let existing_intent =
        get_local_intent(tx, LocalIntentLane::DocumentPlacement, spec.server_doc_id)?;
    let existing_targets = if let Some(ref prev) = existing_intent {
        StringMap::from_pairs(
            list_intent_link_targets(tx, std::slice::from_ref(&prev.id))?
                .remove(&prev.id)
                .unwrap_or_default()
                .into_iter()
                .map(|t| (t.container_id, t.operation)),
        )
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

    let has_unlink = coalesced
        .iter()
        .any(|(op, _)| *op == IntentLinkOperation::Unlink);
    let blocked_by_local_target = coalesced.iter().any(|(op, cid)| {
        matches!(*op, IntentLinkOperation::Link | IntentLinkOperation::Keep)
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
                .and_then(|p| p.source_container_id.clone())
        });
    let old_intent_id = existing_intent
        .as_ref()
        .map_or_else(|| spec.next_intent_id.to_owned(), |p| p.id.clone());
    let intent = LocalIntentRecord {
        id: spec.next_intent_id.to_owned(),
        lane: LocalIntentLane::DocumentPlacement,
        intent_type: if has_unlink || effective_replace {
            "document.move".to_owned()
        } else {
            "document.link".to_owned()
        },
        subject_id: spec.server_doc_id.to_owned(),
        local_id: Some(spec.local_id.to_owned()),
        target_container_id: spec.primary_container_id.to_owned(),
        source_container_id: source_cid,
        replace_linked_containers: effective_replace,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: if blocked_by_local_target {
            LocalIntentSyncStatus::Blocked
        } else {
            LocalIntentSyncStatus::Pending
        },
        hold: LocalIntentHold::None,
        failure_code: None,
        last_error: None,
        last_attempted_at: None,
        created_at: existing_intent.map_or_else(|| spec.now_iso.to_owned(), |p| p.created_at),
        updated_at: spec.now_iso.to_owned(),
    };
    upsert_local_intent(tx, &intent)?;
    replace_intent_link_targets(tx, &old_intent_id, spec.next_intent_id, &coalesced)?;
    Ok(true)
}

fn write_relink_projections<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    server_doc_id: Option<&str>,
    primary_container_id: &str,
    expected_org: Option<&str>,
    next_link_refs: &[&str],
    now_iso: &str,
) -> Result<(), tearleads_client::repos::RepoError> {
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

fn resolve_relink_primary(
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

/// Applies a durable device-first document relink locally and queues/coalesces
/// a `document.placement` intent when the document is synced.
///
/// # Errors
/// Returns [`EditingError`] if the document or containers are missing, purged,
/// read-only, cross-organization, or if relinking would leave zero containers.
pub fn relink_document<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    input: &RelinkDocumentInput<'_>,
) -> Result<RelinkDocumentResult, EditingError> {
    let doc_row = load_writable_relink_doc(storage, input)?;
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

    let (next_links, to_link, to_unlink) = resolve_target_sets(&current_links, input);
    if next_links.is_empty() {
        return Err(EditingError::InvalidInput(
            "document must remain linked to at least one container".to_owned(),
        ));
    }
    if doc_row.document_id.is_none() && next_links.len() > 1 {
        return Err(EditingError::InvalidInput(
            "cannot link an unsynced local-only document to multiple containers; sync the document first"
                .to_owned(),
        ));
    }

    let (expected_org, target_records) = validate_relink_targets(
        storage,
        &current_links,
        &next_links,
        &to_link,
        proj.as_ref().and_then(|p| p.organization_id.clone()),
    )?;
    let primary_container_id =
        resolve_relink_primary(input.target_container_id, existing_primary, &next_links)?;

    let links_changed = !to_link.is_empty() || !to_unlink.is_empty();
    let primary_changed = existing_primary != Some(primary_container_id.as_str());
    if !links_changed && !primary_changed && !input.replace_linked_containers {
        return Ok(RelinkDocumentResult {
            local_id: doc_row.local_id,
            document_id: doc_row.document_id,
            primary_container_id,
            linked_container_ids: next_links.into_iter().collect(),
            changed: false,
            intent_enqueued: false,
        });
    }

    let next_intent_id = random_uuid_v4(rng)?;
    let next_links_vec: Vec<String> = next_links.iter().cloned().collect();
    let next_link_refs: Vec<&str> = next_links_vec.iter().map(String::as_str).collect();
    let intent_enqueued = run_in_savepoint(storage, "relink_document", |tx| {
        write_relink_projections(
            tx,
            &doc_row.local_id,
            doc_row.document_id.as_deref(),
            &primary_container_id,
            expected_org.as_deref(),
            &next_link_refs,
            input.now_iso,
        )?;
        let Some(ref server_doc_id) = doc_row.document_id else {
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
        local_id: doc_row.local_id,
        document_id: doc_row.document_id,
        primary_container_id,
        linked_container_ids: next_links_vec,
        changed: true,
        intent_enqueued,
    })
}
