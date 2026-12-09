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
    get_container_sync_watermark, request_document_lane_revalidations,
    save_container_sync_watermark, settle_document_lane_revalidation,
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
        let parent_restoration_receipt =
            match resolve_parent_restoration_receipt(tx, expected_parent_id)? {
                ParentLaneStatus::Fenced => return Ok(false),
                ParentLaneStatus::Live(receipt) => receipt,
            };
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
            if !allow_or_clear_container_fence(
                tx,
                item,
                parent_restoration_receipt.as_deref(),
                now_iso,
            )? {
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

enum ParentLaneStatus {
    Fenced,
    Live(Option<String>),
}

fn resolve_parent_restoration_receipt<S: StoragePort + ?Sized>(
    tx: &mut S,
    expected_parent_id: Option<&str>,
) -> Result<ParentLaneStatus, RepoError> {
    let Some(pid) = expected_parent_id else {
        return Ok(ParentLaneStatus::Live(None));
    };
    if get_container_tombstone(tx, pid)?.is_some_and(|t| !t.cleared) {
        return Ok(ParentLaneStatus::Fenced);
    }
    if get_container(tx, pid)?.is_none() {
        return Ok(ParentLaneStatus::Live(None));
    }
    let receipt =
        get_container_sync_watermark(tx, &ContainerSyncLane::Restoration(pid.to_owned()))?
            .map(|wm| wm.watermark_id);
    Ok(ParentLaneStatus::Live(receipt))
}

/// Evaluates an active hydration tombstone fence for `item` and maintains its
/// single-watermark `container_restoration` deduplication receipt (matching TS
/// `restorationReceipt.ts`; multi-generation cryptographic freshness requires
/// signed writer-projection destination verification in the coordinator).
///
/// When `item` has an uncleared `AccessRevoked` fence, it may clear using either
/// its own `item.restoration_id` or, on a live child lane whose parent carries a
/// `Restoration(parent_id)` receipt, that inherited ancestor receipt — provided
/// the effective receipt has not already been applied for `item.id`. Explicit
/// `Deleted` tombstones never clear.
fn allow_or_clear_container_fence<S: StoragePort + ?Sized>(
    tx: &mut S,
    item: &ContainerSummaryWire,
    parent_restoration_receipt: Option<&str>,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let rest_lane = ContainerSyncLane::Restoration(item.id.clone());
    let prev_receipt = get_container_sync_watermark(tx, &rest_lane)?;
    let effective_rid = item
        .restoration_id
        .as_deref()
        .or(parent_restoration_receipt);

    if let Some(tomb) = get_container_tombstone(tx, &item.id)?
        && !tomb.cleared
    {
        if tomb.reason != TombstoneReason::AccessRevoked {
            return Ok(false);
        }
        let Some(rid) = effective_rid else {
            return Ok(false);
        };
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
        return Ok(true);
    }

    // Record a receipt observed on live hydration so a subsequent revocation of
    // this container cannot be cleared by replaying the same receipt (and a
    // newly created child under a previously restored parent cannot later clear
    // its own revocation using the parent's already-consumed receipt).
    let receipt_to_record = if let Some(own_rid) = item.restoration_id.as_deref() {
        if prev_receipt
            .as_ref()
            .is_none_or(|wm| wm.watermark_id != own_rid)
        {
            Some(own_rid)
        } else {
            None
        }
    } else if prev_receipt.is_none() {
        parent_restoration_receipt
    } else {
        None
    };
    if let Some(rid) = receipt_to_record {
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
    }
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
