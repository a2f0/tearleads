//! Savepoint-atomic page application helpers for container parent-lane and
//! document-lane discovery crawlers.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::containers::{
    TombstoneReason, clear_container_tombstone_if_generation, get_container,
    get_container_tombstone, quarantine_containers_discovery, upsert_container,
};
use tearleads_client::repos::documents::{
    find_document_by_server_id, get_document, replace_document_container_links,
    unlink_document_container, upsert_document,
};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, DocumentLaneRevalidation,
    delete_container_sync_watermark, get_container_sync_watermark,
    request_document_lane_revalidations, save_container_sync_watermark,
    settle_document_lane_revalidation,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use super::SyncError;
use super::containers_types::{
    DocumentLaneCrawlOutcome, ParentLaneCrawlOutcome, build_discovered_document_record,
    build_hydrated_container_record,
};
use super::containers_wire::{
    ContainerDocumentSummaryWire, ContainerDocumentTombstoneWire, ContainerSummaryWire,
    ContainerTombstoneWire, SyncWatermarkWire,
};

#[allow(clippy::too_many_arguments)]
pub(super) fn apply_parent_lane_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane_key: &ContainerSyncLane,
    expected_parent_id: Option<&str>,
    items: &[ContainerSummaryWire],
    tombstones: &[ContainerTombstoneWire],
    next_watermark: Option<&SyncWatermarkWire>,
    revalidation_revision: &str,
    now_iso: &str,
    outcome: &mut ParentLaneCrawlOutcome,
) -> Result<bool, SyncError> {
    let is_root_lane = expected_parent_id.is_none();
    for item in items {
        if item.parent_id.as_deref() != expected_parent_id {
            return Err(SyncError::Protocol(format!(
                "container {} parentId {:?} disagrees with requested parent lane {:?}",
                item.id, item.parent_id, expected_parent_id
            )));
        }
    }
    for tomb in tombstones {
        if tomb.parent_id.as_deref() != expected_parent_id {
            return Err(SyncError::Protocol(format!(
                "container tombstone {} parentId {:?} disagrees with requested parent lane {:?}",
                tomb.container_id, tomb.parent_id, expected_parent_id
            )));
        }
    }
    let mut page_hydrated = Vec::new();
    let mut page_fenced = Vec::new();
    let mut page_tombstoned = Vec::new();

    let applied = run_in_savepoint(storage, "apply_parent_lane", |tx| {
        if let Some(pid) = expected_parent_id
            && get_container_tombstone(tx, pid)?.is_some_and(|t| !t.cleared)
        {
            return Ok(false);
        }
        if !tombstones.is_empty() {
            let removals: Vec<(&str, &str)> = tombstones
                .iter()
                .map(|t| (t.container_id.as_str(), t.updated_at.as_str()))
                .collect();
            let quarantined = quarantine_containers_discovery(tx, &removals)?;
            page_tombstoned.extend(quarantined);
        }

        let mut owed = Vec::new();
        for item in items {
            if !allow_or_clear_container_fence(tx, item, expected_parent_id, now_iso)? {
                page_fenced.push(item.id.clone());
                continue;
            }
            let existing = get_container(tx, &item.id)?;
            upsert_container(
                tx,
                &build_hydrated_container_record(item, existing.as_ref(), is_root_lane, now_iso),
            )?;
            owed.push(DocumentLaneRevalidation {
                container_id: item.id.clone(),
                revision: revalidation_revision.to_owned(),
                requested_at: now_iso.to_owned(),
            });
            page_hydrated.push(item.id.clone());
        }
        // Record owed document-lane revalidations BEFORE advancing parent watermark
        // (`DiscoveryLaneResumption.tla`: `UnappliedLaneIsOwed`).
        request_document_lane_revalidations(tx, &owed)?;

        if let Some(wm) = next_watermark {
            let _ = save_container_sync_watermark(
                tx,
                lane_key,
                &ContainerSyncWatermark {
                    watermark_updated_at: wm.updated_at.clone(),
                    watermark_id: wm.id.clone(),
                    updated_at: now_iso.to_owned(),
                },
                Some(now_iso),
            )?;
        }
        Ok(true)
    })?;

    if applied {
        outcome.hydrated_container_ids.extend(page_hydrated);
        outcome.fenced_container_ids.extend(page_fenced);
        outcome.tombstoned_container_ids.extend(page_tombstoned);
    }
    Ok(applied)
}

/// Evaluates an active hydration tombstone fence for `item` and maintains its
/// own single-watermark `container_restoration` deduplication receipt (matching
/// TS `restorationReceipt.ts`; multi-generation cryptographic freshness requires
/// signed writer-projection destination verification in the coordinator).
///
/// An uncleared `AccessRevoked` fence clears ONLY if either:
/// 1. `item` carries its own fresh `restorationId` distinct from its last
///    applied `container_restoration` receipt, OR
/// 2. `item` was quarantined strictly as a cached descendant of `expected_parent_id`
///    (proven by a single-use generation-bound `QuarantineParent` marker binding
///    `<child_gen>:<parent_gen>`), and that exact parent quarantine generation is
///    now live and cleared.
///
/// Explicit `Deleted` tombstones never clear, and parent receipts are never
/// copied into a child's own `container_restoration` slot.
fn allow_or_clear_container_fence<S: StoragePort + ?Sized>(
    tx: &mut S,
    item: &ContainerSummaryWire,
    expected_parent_id: Option<&str>,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let rest_lane = ContainerSyncLane::Restoration(item.id.clone());
    let marker_lane = ContainerSyncLane::QuarantineParent(item.id.clone());
    let prev_receipt = get_container_sync_watermark(tx, &rest_lane)?;

    if let Some(tomb) = get_container_tombstone(tx, &item.id)?
        && !tomb.cleared
    {
        if tomb.reason != TombstoneReason::AccessRevoked {
            return Ok(false);
        }
        if let Some(rid) = item.restoration_id.as_deref() {
            if prev_receipt
                .as_ref()
                .is_some_and(|wm| wm.watermark_id == rid)
            {
                return Ok(false);
            }
            if !clear_container_tombstone_if_generation(tx, &item.id, tomb.generation)? {
                return Ok(false);
            }
            let _ = save_container_sync_watermark(
                tx,
                &rest_lane,
                &ContainerSyncWatermark {
                    watermark_updated_at: item.updated_at.clone(),
                    watermark_id: rid.to_owned(),
                    updated_at: now_iso.to_owned(),
                },
                Some(now_iso),
            )?;
            let _ = delete_container_sync_watermark(tx, &marker_lane)?;
            return Ok(true);
        }
        return try_clear_inherited_quarantine_fence(
            tx,
            &item.id,
            tomb.generation,
            expected_parent_id,
            &marker_lane,
        );
    }

    let _ = delete_container_sync_watermark(tx, &marker_lane)?;
    if let Some(own_rid) = item.restoration_id.as_deref()
        && prev_receipt
            .as_ref()
            .is_none_or(|wm| wm.watermark_id != own_rid)
    {
        let _ = save_container_sync_watermark(
            tx,
            &rest_lane,
            &ContainerSyncWatermark {
                watermark_updated_at: item.updated_at.clone(),
                watermark_id: own_rid.to_owned(),
                updated_at: now_iso.to_owned(),
            },
            Some(now_iso),
        )?;
    }
    Ok(true)
}

fn try_clear_inherited_quarantine_fence<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
    child_generation: i64,
    expected_parent_id: Option<&str>,
    marker_lane: &ContainerSyncLane,
) -> Result<bool, RepoError> {
    let Some(pid) = expected_parent_id else {
        return Ok(false);
    };
    let Some(marker) = get_container_sync_watermark(tx, marker_lane)? else {
        return Ok(false);
    };
    if marker.watermark_id != pid {
        return Ok(false);
    }
    let Some(parent_tomb) = get_container_tombstone(tx, pid)? else {
        return Ok(false);
    };
    if !parent_tomb.cleared || get_container(tx, pid)?.is_none() {
        return Ok(false);
    }
    let expected_gen_pair = format!("{child_generation}:{}", parent_tomb.generation);
    if marker.watermark_updated_at != expected_gen_pair {
        return Ok(false);
    }
    if !clear_container_tombstone_if_generation(tx, container_id, child_generation)? {
        return Ok(false);
    }
    let _ = delete_container_sync_watermark(tx, marker_lane)?;
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn apply_document_lane_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    lane_key: &ContainerSyncLane,
    app_kind: &str,
    items: &[ContainerDocumentSummaryWire],
    tombstones: &[ContainerDocumentTombstoneWire],
    next_watermark: Option<&SyncWatermarkWire>,
    settle_revision: Option<&str>,
    now_iso: &str,
    outcome: &mut DocumentLaneCrawlOutcome,
) -> Result<bool, SyncError> {
    for item in items {
        if !item.linked_container_ids.iter().any(|c| c == container_id) {
            return Err(SyncError::Protocol(format!(
                "document {} on container lane {container_id} omitted {container_id} from linkedContainerIds",
                item.id
            )));
        }
    }
    for tomb in tombstones {
        if tomb.container_id != container_id {
            return Err(SyncError::Protocol(format!(
                "document tombstone {} containerId {} disagrees with requested document lane {container_id}",
                tomb.document_id, tomb.container_id
            )));
        }
    }
    let mut page_discovered = Vec::new();
    let mut page_unlinked = Vec::new();
    let mut settled = false;

    let applied = run_in_savepoint(storage, "apply_doc_lane", |tx| {
        if get_container_tombstone(tx, container_id)?.is_some_and(|t| !t.cleared) {
            return Ok(false);
        }
        for item in items {
            if get_document_purge_checkpoint(tx, &item.id)?.is_some() {
                continue;
            }
            let existing = find_document_by_server_id(tx, app_kind, &item.id)?;
            let (local_id, record, update_links) = if let Some(mut doc) = existing {
                let is_fresh = item.current_access_epoch >= doc.access_epoch;
                if is_fresh {
                    doc.access_epoch = item.current_access_epoch;
                    doc.access_state_hash = Some(item.current_access_state_hash.clone());
                    doc.effective_access_level
                        .clone_from(&item.effective_access_level);
                }
                now_iso.clone_into(&mut doc.updated_at);
                (doc.local_id.clone(), doc, is_fresh)
            } else {
                if get_document(tx, app_kind, &item.id)?.is_some() {
                    return Err(RepoError::InvalidInput(format!(
                        "discovered document {} collides with existing local row ({app_kind}, {})",
                        item.id, item.id
                    )));
                }
                let doc =
                    build_discovered_document_record(app_kind, item.id.clone(), item, now_iso);
                (item.id.clone(), doc, true)
            };
            let _ = upsert_document(tx, &record)?;
            if update_links {
                let link_refs: Vec<&str> = item
                    .linked_container_ids
                    .iter()
                    .map(String::as_str)
                    .collect();
                replace_document_container_links(tx, &local_id, &link_refs, now_iso)?;
            }
            page_discovered.push(item.id.clone());
        }

        for tomb in tombstones {
            if let Some(existing) = find_document_by_server_id(tx, app_kind, &tomb.document_id)? {
                unlink_document_container(tx, &existing.local_id, &tomb.container_id)?;
            }
            page_unlinked.push(tomb.document_id.clone());
        }

        if let Some(wm) = next_watermark {
            let _ = save_container_sync_watermark(
                tx,
                lane_key,
                &ContainerSyncWatermark {
                    watermark_updated_at: wm.updated_at.clone(),
                    watermark_id: wm.id.clone(),
                    updated_at: now_iso.to_owned(),
                },
                Some(now_iso),
            )?;
        }
        if let Some(rev) = settle_revision {
            settled = settle_document_lane_revalidation(tx, container_id, rev)?;
        }
        Ok(true)
    })?;

    if applied {
        outcome.discovered_document_ids.extend(page_discovered);
        outcome.unlinked_document_ids.extend(page_unlinked);
        if settle_revision.is_some() {
            outcome.revalidation_settled = settled;
        }
    }
    Ok(applied)
}
